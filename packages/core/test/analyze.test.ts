import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { analyze, getAnalysis, Indexer, openDb, type AnalysisCall, type AnalysisMoment } from '../src/index.ts';

let nextId = 1;
function call(ts: number, name: string, extra: Partial<AnalysisCall> = {}): AnalysisCall {
  return { eventId: nextId++, agentId: null, name, target: null, input: '{}', ts, failed: false, denied: null, path: null, op: null, ...extra };
}
function edit(ts: number, path: string, before: string, after: string): AnalysisCall {
  return call(ts, 'Edit', { path, op: 'edit', input: JSON.stringify({ file_path: path, old_string: before, new_string: after }) });
}
function read(ts: number, path: string): AnalysisCall {
  return call(ts, 'Read', { path, op: 'read', input: JSON.stringify({ file_path: path }) });
}
function moment(ts: number, kind: AnalysisMoment['kind'], text = ''): AnalysisMoment {
  return { kind, eventId: nextId++, ts, text };
}
const kinds = (calls: AnalysisCall[], moments: AnalysisMoment[] = []) => analyze({ calls, moments }).findings.map((f) => f.kind);

describe('analyze', () => {
  it('finds nothing in a clean run', () => {
    const result = analyze({
      calls: [read(1, '/a.ts'), edit(2, '/a.ts', 'x', 'y'), call(3, 'Bash', { input: '{"command":"npm test"}' })],
      moments: [moment(0, 'prompt', 'fix it')],
    });
    assert.deepEqual(result, { findings: [], hotspot: null, corrections: [] });
  });

  it('reports a call repeated with the same input, once per burst', () => {
    const same = (ts: number) => call(ts, 'Bash', { input: '{"command":"npm test"}', target: 'npm test' });
    const result = analyze({ calls: [same(1), call(2, 'Read'), same(3), same(4), same(5)], moments: [] });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.title, 'Bash repeated 4 times with the same input and no file change in between');
    assert.equal(result.findings[0]?.ts, 1);
  });

  it('does not join repeats that are far apart or by different agents', () => {
    const same = (ts: number, agentId: string | null = null) => call(ts, 'Bash', { input: '{"command":"ls"}', agentId });
    const filler = Array.from({ length: 20 }, (_, i) => call(10 + i, 'Read', { input: `{"n":${i}}` }));
    assert.deepEqual(kinds([same(1), same(2), ...filler, same(40)]), []);
    assert.deepEqual(kinds([same(1), same(2, 'sub'), same(3)]), []);
  });

  it('reports failures in a row, leaving denials out', () => {
    const fail = (ts: number) => call(ts, 'Bash', { failed: true, input: `{"n":${ts}}` });
    assert.deepEqual(kinds([fail(1), fail(2), fail(3), call(4, 'Read')]), ['error_streak']);
    assert.deepEqual(kinds([fail(1), fail(2), call(3, 'Read'), fail(4)]), []);
    const denied = call(2, 'Bash', { failed: true, denied: 'permission-rule', input: '{"n":2}' });
    assert.deepEqual(kinds([fail(1), denied, fail(3)]), ['denied']);
  });

  it('does not count reruns after a file change, or repeated looks at outside state', () => {
    const test = (ts: number) => call(ts, 'Bash', { input: '{"command":"npm test"}' });
    assert.deepEqual(kinds([test(1), edit(2, '/a.ts', 'a', 'b'), test(3), edit(4, '/a.ts', 'b', 'c'), test(5)]), []);
    const shot = (ts: number, failed = false) => call(ts, 'mcp__browser__screenshot', { failed });
    assert.deepEqual(kinds([shot(1), shot(2), shot(3), shot(4)]), []);
    assert.deepEqual(kinds([shot(1, true), shot(2, true), call(3, 'Read'), shot(4, true)]), ['repeat']);
  });

  it('reports an edit that undoes an earlier one', () => {
    const result = kinds([read(1, '/a.ts'), edit(2, '/a.ts', 'old', 'new'), edit(3, '/a.ts', 'new', 'old')]);
    assert.deepEqual(result, ['revert']);
    assert.deepEqual(kinds([read(1, '/a.ts'), edit(2, '/a.ts', 'old', 'new'), edit(3, '/b.ts', 'new', 'old')]), []);
  });

  it('reports many edits to one file within a turn, not across turns', () => {
    const edits = (from: number) => Array.from({ length: 5 }, (_, i) => edit(from + i, '/a.ts', `a${from + i}`, `b${from + i}`));
    const oneTurn = [read(1, '/a.ts'), ...edits(10), ...edits(20)];
    assert.deepEqual(kinds(oneTurn, [moment(0, 'prompt')]), ['thrash']);
    assert.deepEqual(kinds(oneTurn, [moment(0, 'prompt'), moment(15, 'prompt')]), []);
  });

  it('reports files reread after a compaction', () => {
    const files = ['/a.ts', '/b.ts', '/c.ts'];
    const calls = [...files.map((f, i) => read(i + 1, f)), ...files.map((f, i) => read(i + 20, f)), read(30, '/new.ts')];
    const result = analyze({ calls, moments: [moment(10, 'compaction')] });
    assert.deepEqual(result.findings.map((f) => [f.kind, f.title]), [['reread', 'Reread 3 files after a compaction']]);
    assert.deepEqual(kinds(calls.slice(0, 5), [moment(10, 'compaction')]), []);
  });

  it('treats a prompt right after an interrupt as a correction', () => {
    const result = analyze({
      calls: [call(1, 'Bash', { input: '{"a":1}' }), call(20, 'Bash', { input: '{"a":2}' })],
      moments: [moment(0, 'prompt', 'do the thing'), moment(5, 'interrupt'), moment(6, 'prompt', 'no, use the staging database')],
    });
    assert.deepEqual(result.corrections.map((c) => c.text), ['no, use the staging database']);
    assert.equal(result.findings[0]?.kind, 'correction');
  });

  it('does not treat a bare "continue" after an interrupt as a correction', () => {
    const result = analyze({ calls: [], moments: [moment(5, 'interrupt'), moment(6, 'prompt', 'continue please')] });
    assert.deepEqual(result.findings, []);
  });

  it('does not call a later prompt a correction when the agent kept working in between', () => {
    const result = analyze({
      calls: [call(7, 'Bash')],
      moments: [moment(5, 'interrupt'), moment(9, 'prompt', 'next task')],
    });
    assert.deepEqual(result.corrections, []);
  });

  it('points the hotspot at the first signal of the densest stretch', () => {
    const fail = (ts: number) => call(ts, 'Bash', { failed: true, input: `{"n":${ts}}` });
    const quiet = Array.from({ length: 100 }, (_, i) => call(100 + i, 'Read', { input: `{"q":${i}}` }));
    const early = call(1, 'Bash', { failed: true, denied: 'permission-rule', input: '{"early":1}' });
    const calls = [early, ...quiet, fail(300), fail(301), fail(302), fail(303), fail(304)];
    const result = analyze({ calls, moments: [moment(305, 'interrupt'), moment(306, 'prompt', 'stop, wrong directory')] });
    assert.equal(result.hotspot?.ts, 300);
    assert.equal(result.hotspot?.signals, 2);
  });
});

describe('getAnalysis', () => {
  it('reads the fixture session from the index', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afr-analyze-'));
    try {
      await cp(join(import.meta.dirname, 'fixtures', 'projects'), root, { recursive: true });
      const db = openDb(':memory:');
      await new Indexer(db).indexAll(root);
      const result = getAnalysis(db, '11111111-1111-4111-8111-111111111111')!;
      assert.deepEqual(
        result.findings.map((f) => [f.kind, f.title]),
        [
          ['denied', 'The user rejected Bash'],
          ['correction', 'The user stopped the agent and redirected it'],
        ],
      );
      assert.deepEqual(result.corrections.map((c) => c.text), ['Do not revert. The second discount is in checkout.ts']);
      assert.equal(result.hotspot?.signals, 2);
      assert.equal(getAnalysis(db, 'nope'), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
