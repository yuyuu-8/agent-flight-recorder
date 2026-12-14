import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { getContextAt, getContextBlob, Indexer, openDb, previewFromHead } from '../src/index.ts';

const SESSION = '22222222-2222-4222-8222-222222222222';
let t = Date.parse('2026-11-13T09:00:00.000Z');
const stamp = () => new Date((t += 1000)).toISOString();

const user = (uuid: string, content: unknown) => ({ type: 'user', uuid, timestamp: stamp(), sessionId: SESSION, message: { role: 'user', content } });
const assistant = (uuid: string, id: string, block: unknown) => ({
  type: 'assistant',
  uuid,
  timestamp: stamp(),
  sessionId: SESSION,
  message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [block], usage: { input_tokens: 1, output_tokens: 1 } },
});
const blob = (hash: string, role: string, text: string) => ({
  type: 'api-request-blob',
  sessionId: SESSION,
  hash,
  message: { role, content: [{ type: 'text', text }] },
});
const request = (id: string, base: string | null, keep: number, tail: string[]) => ({
  type: 'api-request',
  sessionId: SESSION,
  id,
  timestamp: stamp(),
  querySource: 'repl_main_thread',
  shapeHash: 'shape1',
  params: { model: 'claude-opus-5-5', max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
  ...(base ? { base } : {}),
  keep,
  tail,
});

const LINES = [
  user('u1', 'Fix the cart total'),
  { type: 'api-request-shape', sessionId: SESSION, shapeHash: 'shape1', shape: { system: [{ type: 'text', text: 'You are a coding agent.' }], tools: [{ name: 'Bash', description: 'Runs a command' }, { name: 'Read', description: 'Reads a file' }] } },
  blob('b-first', 'user', 'Fix the cart total'),
  blob('b-note1', 'system', 'Reminder: “today” is Friday'),
  request('r1', null, 0, ['b-first', 'b-note1']),
  assistant('a1', 'msg_1', { type: 'text', text: 'Let me look.' }),
  assistant('a2', 'msg_1', { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }),
  user('u2', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
  blob('b-note2', 'system', 'Reminder: tasks'),
  request('r2', 'r1', 2, ['m-a1', 'm-u2', 'b-note2']),
  // The assistant turn of the next request is stored as a blob, the tool result is not.
  assistant('a3', 'msg_2', { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/home/dev/shop/cart.ts' } }),
  user('u3', [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'export const total = 1;' }]),
  blob('b-a3', 'assistant', 'stored assistant turn'),
  request('r3', 'r2', 5, ['b-a3', 'm-u3']),
  assistant('a4', 'msg_3', { type: 'text', text: 'Done.' }),
  // Compaction: only the first message survives, a summary is appended.
  blob('b-summary', 'user', 'Summary of the work so far'),
  request('r4', 'r3', 1, ['b-summary']),
  assistant('a5', 'msg_4', { type: 'text', text: 'Continuing.' }),
];

describe('request context', () => {
  let dir: string;
  let db: DatabaseSync;
  const eventId = (uuid: string) => Number((db.prepare('SELECT id FROM events WHERE uuid = ? ORDER BY id LIMIT 1').get(uuid) as { id: number }).id);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'afr-context-'));
    await mkdir(join(dir, '-home-dev-shop'));
    await writeFile(join(dir, '-home-dev-shop', `${SESSION}.jsonl`), LINES.map((l) => JSON.stringify(l)).join('\n') + '\n');
    db = openDb(':memory:');
    await new Indexer(db).indexAll(dir);
  });
  after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('indexes requests and their stored parts', () => {
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    assert.equal(count('SELECT count(*) n FROM api_requests'), 4);
    assert.equal(count(`SELECT count(*) n FROM api_blobs WHERE kind = 'message'`), 5);
    assert.equal(count(`SELECT count(*) n FROM api_blobs WHERE kind = 'shape'`), 1);
    assert.equal(count(`SELECT count(*) n FROM events WHERE text LIKE '%Reminder%'`), 0);
  });

  it('rebuilds the message list of the request behind an assistant event', () => {
    const ctx = getContextAt(db, eventId('a4'))!;
    assert.equal(ctx.requestId, 'r3');
    assert.deepEqual([ctx.requestIndex, ctx.requestCount], [2, 4]);
    assert.deepEqual([ctx.model, ctx.effort, ctx.maxTokens, ctx.thinking], ['claude-opus-5-5', 'high', 64000, 'adaptive']);
    assert.deepEqual(
      ctx.messages.map((m) => [m.hash, m.role, m.source, m.isNew]),
      [
        ['b-first', 'user', 'blob', false],
        ['b-note1', 'system', 'blob', false],
        ['m-a1', 'assistant', 'transcript', false],
        ['m-u2', 'user', 'transcript', false],
        ['b-note2', 'system', 'blob', false],
        ['b-a3', 'assistant', 'blob', true],
        ['m-u3', 'user', 'transcript', true],
      ],
    );
    assert.equal(ctx.dropped, 0);
  });

  it('links transcript turns, and blobs that stand in for a turn, to their events', () => {
    const ctx = getContextAt(db, eventId('a4'))!;
    const byHash = new Map(ctx.messages.map((m) => [m.hash, m]));
    assert.equal(byHash.get('m-a1')!.eventId, eventId('a1'));
    assert.equal(byHash.get('m-u2')!.eventId, eventId('u2'));
    assert.equal(byHash.get('b-a3')!.eventId, eventId('a3'));
    assert.equal(byHash.get('b-note1')!.eventId, null);
    assert.equal(byHash.get('b-note1')!.preview, 'Reminder: “today” is Friday');
    assert.ok(byHash.get('m-a1')!.bytes > 0);
  });

  it('describes the system prompt and tools', () => {
    const ctx = getContextAt(db, eventId('a1'))!;
    assert.equal(ctx.requestId, 'r1');
    assert.equal(ctx.systemParts, 1);
    assert.equal(ctx.systemBytes, 'You are a coding agent.'.length);
    assert.deepEqual(ctx.tools.map((tool) => tool.name), ['Bash', 'Read']);
  });

  it('picks the next request for a user event and reports dropped messages', () => {
    assert.equal(getContextAt(db, eventId('u2'))!.requestId, 'r2');
    const compacted = getContextAt(db, eventId('a5'))!;
    assert.equal(compacted.requestId, 'r4');
    assert.deepEqual(compacted.messages.map((m) => m.hash), ['b-first', 'b-summary']);
    assert.equal(compacted.dropped, 6);
  });

  it('returns the full text of a stored message', () => {
    const ctx = getContextAt(db, eventId('a1'))!;
    assert.equal(getContextBlob(db, ctx.fileId, 'b-note1')!.text, 'Reminder: “today” is Friday');
    assert.equal(getContextBlob(db, ctx.fileId, 'shape1'), null);
    assert.equal(getContextBlob(db, ctx.fileId, 'missing'), null);
  });

  it('returns null for a transcript without a request log', async () => {
    assert.equal(getContextAt(db, 999_999), null);
  });
});

describe('previewFromHead', () => {
  it('decodes escapes and survives a cut inside one', () => {
    assert.equal(previewFromHead('{"message":{"content":[{"type":"text","text":"a\\nb \\"c\\" \\u00e9'), 'a b "c" é');
    assert.equal(previewFromHead('{"message":{"content":"plain \\u00'), 'plain');
    assert.equal(previewFromHead('{"message":{"content":[{"type":"tool_use"'), '');
  });
});
