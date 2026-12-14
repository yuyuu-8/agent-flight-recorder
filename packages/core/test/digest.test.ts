import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { buildDigest, foldQuiet, Indexer, openDb } from '../src/index.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'projects');
const SESSION = '11111111-1111-4111-8111-111111111111';

describe('buildDigest', () => {
  let db: DatabaseSync;
  before(async () => {
    db = openDb(':memory:');
    await new Indexer(db).indexAll(FIXTURES);
  });
  after(() => db.close());

  it('writes the session as prompts and steps that carry event ids', () => {
    const digest = buildDigest(db, SESSION)!;
    assert.match(digest.text, /^Session: /);
    assert.match(digest.text, /## Signals found by heuristics/);
    assert.match(digest.text, /\[e\d+\] USER: Fix the cart total: discounts are applied twice/);
    assert.match(digest.text, /\[e\d+\] \w+ .* → ok/);
    assert.equal(digest.folded, 0);
    assert.equal(digest.truncated, false);
    assert.ok(digest.events > 3);
  });

  it('shows why a failed call failed, and leaves harness records out', () => {
    const digest = buildDigest(db, SESSION)!;
    const failed = db
      .prepare(`SELECT count(*) AS n FROM tool_calls WHERE session_id = ? AND agent_id IS NULL AND is_error = 1 AND denied IS NULL`)
      .get(SESSION) as { n: number };
    assert.equal((digest.text.match(/→ FAILED/g) ?? []).length, failed.n);
    assert.doesNotMatch(digest.text, /system-reminder|SHOULD_NOT_BE_INDEXED/);
  });

  it('covers only the main agent', () => {
    const digest = buildDigest(db, SESSION)!;
    const sub = db.prepare(`SELECT id FROM events WHERE session_id = ? AND agent_id IS NOT NULL LIMIT 1`).get(SESSION) as { id: number };
    assert.ok(!digest.text.includes(`[e${sub.id}]`));
  });

  it('masks secrets unless told not to', () => {
    const home = '/home/dev';
    assert.ok(!buildDigest(db, SESSION, { home })!.text.includes('/home/dev/shop'));
    assert.ok(buildDigest(db, SESSION, { home, redact: false })!.text.includes('/home/dev/shop'));
  });

  it('cuts the middle, and says so, when nothing else fits', () => {
    const digest = buildDigest(db, SESSION, { maxChars: 600 })!;
    assert.equal(digest.truncated, true);
    assert.match(digest.text, /characters from the middle of the session were left out/);
    assert.ok(digest.text.length < 800);
  });

  it('returns null for an unknown session', () => {
    assert.equal(buildDigest(db, 'nope'), null);
  });
});

describe('foldQuiet', () => {
  const quiet = (eventId: number, tool: string) => ({ eventId, text: `[e${eventId}] ${tool} → ok`, keep: false, tool });
  const loud = (eventId: number) => ({ eventId, text: `[e${eventId}] USER: now do the other thing`, keep: true, tool: null });

  it('folds a long quiet run into one line and keeps the neighbours of what matters', () => {
    const lines = [loud(1), ...[2, 3, 4, 5, 6, 7, 8, 9].map((id) => quiet(id, id % 2 ? 'Read' : 'Bash')), loud(10)];
    const { lines: out, folded } = foldQuiet(lines, new Set(), 1);
    assert.equal(folded, 6);
    assert.deepEqual(out, [
      '[e1] USER: now do the other thing',
      '[e2] Bash → ok',
      '[e3–e8] … 6 quiet steps folded: Read×3, Bash×3',
      '[e9] Read → ok',
      '[e10] USER: now do the other thing',
    ]);
  });

  it('leaves short runs and focused events alone', () => {
    const lines = [loud(1), quiet(2, 'Read'), quiet(3, 'Read'), quiet(4, 'Read'), quiet(5, 'Read'), quiet(6, 'Read'), quiet(7, 'Read')];
    assert.equal(foldQuiet(lines.slice(0, 4), new Set(), 0).folded, 0);
    const { lines: out, folded } = foldQuiet(lines, new Set([4]), 0);
    assert.equal(folded, 0);
    assert.equal(out.length, 7);
  });
});
