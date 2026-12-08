import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  eventIndex,
  getEventBody,
  getSession,
  getSteps,
  getTimeline,
  Indexer,
  listEvents,
  listProjects,
  listSessions,
  normalizeRecord,
  openDb,
  packRows,
  readLines,
  search,
  toFtsQuery,
  transcriptFromPath,
} from '../src/index.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'projects');
const SESSION = '11111111-1111-4111-8111-111111111111';

describe('normalizeRecord', () => {
  it('ignores unknown record types and non-objects', () => {
    assert.deepEqual(normalizeRecord({ type: 'some-future-type', x: 1 }).events, []);
    assert.deepEqual(normalizeRecord(null).events, []);
    assert.deepEqual(normalizeRecord('text').events, []);
    assert.deepEqual(normalizeRecord({ type: 'user' }).events, []);
  });

  it('splits a user record into one event per content block', () => {
    const { events } = normalizeRecord({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-11-13T09:00:00.000Z',
      message: {
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', source: { media_type: 'image/png', data: 'A'.repeat(4000) } },
        ],
      },
    });
    assert.deepEqual(
      events.map((e) => [e.kind, e.blockIndex]),
      [
        ['user_text', 0],
        ['image', 1],
      ],
    );
    assert.equal(events[0]?.ts, Date.UTC(2026, 10, 13, 9));
    assert.equal(events[1]?.preview, '[image/png, 3 KB]');
  });

  it('marks denials, interrupts and errors on tool results', () => {
    const { events } = normalizeRecord({
      type: 'user',
      toolDenialKind: 'user-rejected',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'no', is_error: true }] },
    });
    assert.equal(events[0]?.isError, true);
    assert.deepEqual(events[0]?.flags, ['denied']);
    assert.equal(events[0]?.subtype, 'user-rejected');

    const interrupt = normalizeRecord({ type: 'user', message: { content: '[Request interrupted by user]' } });
    assert.deepEqual(interrupt.events[0]?.flags, ['interrupted']);
  });

  it('extracts tool target, file operation and usage from an assistant record', () => {
    const out = normalizeRecord({
      type: 'assistant',
      timestamp: '2026-11-13T09:00:00.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/a/b.ts', old_string: 'x', new_string: 'y' } }],
        usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 },
      },
    });
    assert.equal(out.events[0]?.toolName, 'Edit');
    assert.equal(out.events[0]?.toolTarget, '/a/b.ts');
    assert.deepEqual(out.fileOps, [{ path: '/a/b.ts', op: 'edit', toolUseId: 't1', ts: Date.UTC(2026, 10, 13, 9) }]);
    assert.deepEqual(out.usage, {
      messageId: 'msg_1',
      model: 'claude-opus-5-5',
      ts: Date.UTC(2026, 10, 13, 9),
      inputTokens: 3,
      outputTokens: 7,
      cacheReadTokens: 11,
      cacheCreationTokens: 13,
    });
  });

  it('caps stored text but reports the full length', () => {
    const { events } = normalizeRecord({ type: 'user', message: { content: 'x'.repeat(50_000) } });
    assert.equal(events[0]?.text.length, 16_000);
    assert.equal(events[0]?.textLen, 50_000);
    assert.ok((events[0]?.preview.length ?? 0) <= 240);
  });
});

describe('readLines', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'afr-reader-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it('reports byte offsets and withholds an unfinished last line', async () => {
    const file = join(dir, 'a.jsonl');
    await writeFile(file, 'первая\n\nthird\npartial');
    const lines = [];
    for await (const line of readLines(file)) lines.push([line.bytes.toString(), line.offset]);
    assert.deepEqual(lines, [
      ['первая', 0],
      ['', 13],
      ['third', 14],
    ]);
  });

  it('joins lines that span read chunks', async () => {
    const file = join(dir, 'b.jsonl');
    const big = 'y'.repeat(3 * (1 << 20) + 17);
    await writeFile(file, `a\n${big}\nz\n`);
    const lengths = [];
    for await (const line of readLines(file)) lengths.push(line.bytes.length);
    assert.deepEqual(lengths, [1, big.length, 1]);
  });
});

describe('indexer and queries', () => {
  let root: string;
  let mainFile: string;
  const db = openDb(':memory:');
  const indexer = new Indexer(db);

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'afr-index-'));
    await cp(FIXTURES, root, { recursive: true });
    mainFile = join(root, '-home-dev-shop', `${SESSION}.jsonl`);
  });
  after(() => rm(root, { recursive: true, force: true }));

  it('indexes the fixture session', async () => {
    const stats = await indexer.indexAll(root);
    assert.equal(stats.files, 2);
    assert.equal(stats.indexedFiles, 2);

    const { total, items } = listSessions(db);
    assert.equal(total, 1);
    const s = items[0]!;
    assert.equal(s.title, 'Fix double discount in cart total');
    assert.equal(s.cwd, '/home/dev/shop');
    assert.equal(s.gitBranch, 'fix-cart');
    assert.equal(s.promptCount, 2);
    assert.equal(s.toolCount, 6);
    assert.equal(s.errorCount, 2);
    assert.equal(s.agentCount, 1);
    assert.equal(s.costUsd, 0.42, 'the last cost record of a process wins');
    assert.equal(s.linesAdded, 3);
    assert.equal(s.endedAt! - s.startedAt!, 53_000);
  });

  it('counts usage once per API message, not once per content block', () => {
    const s = getSession(db, SESSION)!;
    // msg_1..msg_6 in the main transcript plus msg_s1 in the subagent
    assert.equal(s.models[0]?.messages, 7);
    assert.equal(s.outputTokens, 120 + 210 + 90 + 70 + 30 + 25 + 15);
    assert.equal(s.inputTokens, 7 * 2);
  });

  it('pairs tool calls with results and measures duration', () => {
    const s = getSession(db, SESSION)!;
    const bash = s.tools.find((t) => t.name === 'Bash')!;
    assert.deepEqual([bash.calls, bash.errors, bash.totalMs], [2, 2, 12_000 + 2_000]);
    assert.deepEqual(s.files.map((f) => ({ ...f })), [{ path: '/home/dev/shop/src/cart.ts', reads: 1, edits: 1, writes: 0 }]);
    assert.deepEqual(s.agents.map((a) => ({ ...a })), [
      { agentId: 'a1b2c3', agentType: 'Explore', description: 'Find discount callers', toolUseId: 'toolu_agent', eventCount: 3 },
    ]);
  });

  it('lists events in order with tool outcome on the call row', () => {
    const { total, items } = listEvents(db, SESSION, { hideNoise: true });
    assert.equal(total, items.length);
    assert.equal(items[0]?.kind, 'user_text');
    assert.ok(items.every((e) => e.agentId === null && e.kind !== 'attachment'));

    const test = items.find((e) => e.kind === 'tool_use' && e.preview === 'npm test -- cart')!;
    assert.deepEqual([test.durationMs, test.resultError], [12_000, true]);

    const denied = items.find((e) => e.flags.includes('denied'))!;
    assert.deepEqual([denied.kind, denied.toolName, denied.subtype], ['tool_result', 'Bash', 'user-rejected']);
    assert.ok(items.some((e) => e.flags.includes('compaction')));
    assert.ok(items.some((e) => e.flags.includes('compact_summary')));

    assert.equal(listEvents(db, SESSION, { agent: 'a1b2c3' }).total, 3);
    assert.equal(listEvents(db, SESSION, { agent: 'all' }).total, listEvents(db, SESSION).total + 3);
    assert.equal(eventIndex(db, SESSION, test.id, { hideNoise: true }), items.indexOf(test));
  });

  it('builds a timeline with lanes, calls, marks and context size', () => {
    const t = getTimeline(db, SESSION)!;
    assert.deepEqual(
      t.lanes.map((l) => [l.agentId, l.label, l.row]),
      [
        [null, 'Main agent', 0],
        ['a1b2c3', 'Find discount callers', 1],
      ],
    );
    assert.equal(t.calls.length, 6);
    const grep = t.calls.find((c) => t.toolNames[c.tool] === 'Grep')!;
    assert.deepEqual([grep.lane, grep.endTs - grep.startTs, grep.failed], [1, 1000, false]);
    assert.equal(t.calls.filter((c) => c.failed).length, 2);
    assert.deepEqual(
      t.marks.map((m) => m.kind),
      ['prompt', 'denied', 'interrupt', 'prompt', 'compaction'],
    );
    assert.equal(t.context.length, 6);
    assert.equal(t.context[0]?.tokens, 2 + 1000 + 5000);
    assert.equal(getTimeline(db, 'nope'), null);
  });

  it('packs subagents into rows by overlap', () => {
    const span = (startTs: number, endTs: number) => ({ startTs, endTs });
    assert.deepEqual(packRows([span(0, 10), span(5, 15), span(11, 20), span(16, 30), span(17, 18)]), [1, 2, 1, 2, 3]);
  });

  it('lists main-agent steps with paths relative to the working directory', () => {
    assert.deepEqual(
      getSteps(db, SESSION)!.map((s) => [s.name, s.target, s.failed]),
      [
        ['Read', 'src/cart.ts', false],
        ['Edit', 'src/cart.ts', false],
        ['Bash', 'npm test -- cart', true],
        ['Agent', 'Find discount callers', false],
        ['Bash', 'git checkout -- .', true],
      ],
    );
    assert.equal(getSteps(db, 'nope'), null);
  });

  it('pages without gaps or repeats', () => {
    const all = listEvents(db, SESSION, { agent: 'all' }).items.map((e) => e.id);
    const paged: number[] = [];
    for (let offset = 0; offset < all.length; offset += 4) {
      paged.push(...listEvents(db, SESSION, { agent: 'all', limit: 4, offset }).items.map((e) => e.id));
    }
    assert.deepEqual(paged, all);
  });

  it('loads event bodies from the transcript by byte offset', async () => {
    const { items } = listEvents(db, SESSION);
    const edit = items.find((e) => e.toolName === 'Edit' && e.kind === 'tool_use')!;
    const body = (await getEventBody(db, edit.id))!;
    assert.equal(body.format, 'json');
    assert.equal(JSON.parse(body.text).new_string, 'applyDiscount(sum(items))');

    const failure = items.find((e) => e.kind === 'tool_result' && e.isError && e.toolName === 'Bash')!;
    assert.equal((await getEventBody(db, failure.id))!.text, 'FAIL cart.test.ts\nexpected 90 received 81');
    assert.equal(await getEventBody(db, 999_999), null);
  });

  it('searches text across sessions and skips request payload records', () => {
    const hits = search(db, 'checkout second');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.sessionId, SESSION);
    assert.match(hits[0]!.snippet, /\u0001second\u0002/);
    assert.equal(search(db, 'applyDisc').length > 0, true, 'last word matches as a prefix');
    assert.deepEqual(search(db, 'SHOULD_NOT_BE_INDEXED'), []);
    assert.deepEqual(search(db, '   '), []);
    assert.equal(toFtsQuery('a "b'), '"a" """b"*');
  });

  it('filters and groups sessions', () => {
    assert.equal(listSessions(db, { q: 'double discount' }).total, 1);
    assert.equal(listSessions(db, { q: 'fix-cart' }).total, 1);
    assert.equal(listSessions(db, { q: '100%' }).total, 0);
    assert.equal(listSessions(db, { project: 'nope' }).total, 0);
    assert.deepEqual(
      listProjects(db).map((p) => [p.projectDir, p.sessionCount]),
      [['-home-dev-shop', 1]],
    );
  });

  it('recognizes transcript paths', async () => {
    const main = await transcriptFromPath(root, mainFile);
    assert.deepEqual([main?.projectDir, main?.sessionId, main?.agentId], ['-home-dev-shop', SESSION, null]);
    const sub = await transcriptFromPath(root, join(root, '-home-dev-shop', SESSION, 'subagents', 'agent-a1b2c3.jsonl'));
    assert.deepEqual([sub?.sessionId, sub?.agentId], [SESSION, 'a1b2c3']);
    assert.equal(await transcriptFromPath(root, join(root, '-home-dev-shop', SESSION, 'subagents', 'agent-a1b2c3.meta.json')), null);
    assert.equal(await transcriptFromPath(root, join(root, '-home-dev-shop', 'missing.jsonl')), null);
    assert.equal(await transcriptFromPath(root, join(root, '..', 'elsewhere', 'x.jsonl')), null);
  });

  it('skips unchanged files and reads only the appended tail', async () => {
    assert.equal((await indexer.indexAll(root)).indexedFiles, 0);

    const before = listEvents(db, SESSION).total;
    const record = {
      type: 'user',
      uuid: 'tail-1',
      timestamp: '2026-11-13T09:02:00.000Z',
      message: { role: 'user', content: 'now run the whole suite' },
    };
    await appendFile(mainFile, JSON.stringify(record) + '\n{"type":"user","uuid":"half');

    const stats = await indexer.indexAll(root);
    assert.deepEqual([stats.indexedFiles, stats.newEvents], [1, 1]);
    assert.equal(listEvents(db, SESSION).total, before + 1);
    assert.equal(getSession(db, SESSION)!.promptCount, 3);

    // The unfinished line is picked up once it is completed.
    await appendFile(mainFile, '-written","timestamp":"2026-11-13T09:03:00.000Z","message":{"content":"and lint"}}\n');
    assert.equal((await indexer.indexAll(root)).newEvents, 1);
    assert.equal(search(db, 'lint').length, 1);
    assert.equal(listEvents(db, SESSION).total, before + 2);
  });

  it('reindexes a rewritten file and forgets a deleted one', async () => {
    const { size } = await stat(mainFile);
    await truncate(mainFile, Math.floor(size / 3));
    await indexer.indexAll(root);
    assert.deepEqual(search(db, 'lint'), []);
    assert.ok(listEvents(db, SESSION).total > 0);

    await rm(join(root, '-home-dev-shop'), { recursive: true });
    assert.equal((await indexer.indexAll(root)).removedFiles, 2);
    assert.equal(listSessions(db).total, 0);
    assert.deepEqual(search(db, 'discount'), []);
  });
});
