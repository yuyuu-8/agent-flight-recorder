#!/usr/bin/env node
// Writes a few made-up Claude Code transcripts, so the viewer can be tried (and
// screenshots taken) without showing anyone's real sessions.
//
//   node scripts/demo-data.mjs <dir>
//   npm run afr -- serve --root <dir> --db <dir>/index.db
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const out = resolve(process.argv[2] ?? 'demo-projects');

const TOOLS = ['Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'].map((name) => ({
  name,
  description: `${name}: ${'what the tool does, when to use it and what it returns. '.repeat(12)}`,
  input_schema: { type: 'object', properties: {} },
}));
const SYSTEM = [{ type: 'text', text: `You are a coding agent working in the user's repository.\n${'Follow the conventions of the code you touch. '.repeat(160)}` }];

class Session {
  lines = [];
  seq = 0;
  parent = null;
  context = 21_000; // tokens the next request will carry
  cached = 0;
  pending = []; // roles of the turns written since the last request
  messages = 0; // length of the last request's message list
  lastRequest = null;
  msg = 0;

  constructor({ id, cwd, branch, start, model = 'claude-opus-5-5', requestLog = true, agentId = null }) {
    Object.assign(this, { id, cwd, branch, model, requestLog, agentId });
    this.t = Date.parse(start);
    if (!agentId) this.lines.push({ type: 'mode', mode: 'normal', sessionId: id });
  }

  wait(seconds) {
    this.t += seconds * 1000;
    return this;
  }

  record(rec, role) {
    const uuid = `${this.agentId ?? 'm'}-${++this.seq}`;
    this.lines.push({
      parentUuid: this.parent,
      isSidechain: Boolean(this.agentId),
      ...rec,
      uuid,
      timestamp: new Date(this.t).toISOString(),
      userType: 'external',
      entrypoint: 'cli',
      cwd: this.cwd,
      sessionId: this.id,
      version: '2.1.337',
      gitBranch: this.branch,
    });
    this.parent = uuid;
    if (role && this.pending.at(-1) !== role) this.pending.push(role);
    return uuid;
  }

  grow(text) {
    this.context += Math.ceil(String(text).length / 3.5) + 12;
  }

  prompt(text) {
    this.wait(2);
    this.record({ type: 'user', message: { role: 'user', content: text }, promptId: `p${this.seq}` }, 'user');
    this.grow(text);
    return this;
  }

  /** One request to the model, written the way Claude Code logs it. */
  request(note) {
    if (!this.requestLog || this.agentId) return;
    const raw = (rec) => this.lines.push({ ...rec, sessionId: this.id });
    if (!this.lastRequest) raw({ type: 'api-request-shape', shapeHash: 'shape-1', shape: { system: SYSTEM, tools: TOOLS } });
    const tail = this.pending.map((role, i) => `t${this.seq}-${i}-${role}`);
    if (note) {
      const hash = `note-${this.seq}`;
      raw({ type: 'api-request-blob', hash, message: { role: 'system', content: [{ type: 'text', text: note }] } });
      tail.push(hash);
    }
    const id = `req_${String(this.seq).padStart(4, '0')}`;
    raw({
      type: 'api-request',
      id,
      timestamp: new Date(this.t).toISOString(),
      querySource: 'repl_main_thread',
      shapeHash: 'shape-1',
      params: { model: this.model, max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
      ...(this.lastRequest ? { base: this.lastRequest } : {}),
      keep: this.messages,
      tail,
    });
    this.lastRequest = id;
    this.messages += tail.length;
    this.pending = [];
  }

  /** One model response: optional text, optional tool call and its result. */
  step({ say, tool, input, result = 'ok', error = false, took = 1, think = 2, denied, note }) {
    this.wait(1);
    this.request(note);
    this.wait(think);
    const id = `msg_${this.agentId ?? 'm'}${++this.msg}`;
    const outTokens = Math.ceil(((say ?? '').length + JSON.stringify(input ?? '').length) / 3.5) + 40;
    const usage = {
      input_tokens: 3,
      cache_creation_input_tokens: Math.max(0, this.context - this.cached),
      cache_read_input_tokens: this.cached,
      output_tokens: outTokens,
    };
    this.cached = this.context;
    const assistant = (block) => this.record({ type: 'assistant', message: { model: this.model, id, role: 'assistant', content: [block], usage } }, 'assistant');
    if (say) assistant({ type: 'text', text: say });
    this.context += outTokens;
    if (!tool) return this;

    const toolId = `toolu_${this.agentId ?? 'm'}${this.seq}`;
    assistant({ type: 'tool_use', id: toolId, name: tool, input });
    this.wait(took);
    this.record(
      {
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: toolId, type: 'tool_result', content: result, is_error: error || Boolean(denied) }] },
        ...(denied ? { toolDenialKind: denied } : {}),
      },
      'user',
    );
    this.grow(result);
    this.lastToolId = toolId;
    return this;
  }

  interrupt() {
    this.record({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }, 'user');
    return this;
  }

  compact(summary) {
    this.wait(20);
    this.record({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', isMeta: false });
    this.record({ type: 'user', message: { role: 'user', content: summary }, isCompactSummary: true }, 'user');
    this.context = 24_000;
    this.cached = 0;
    this.messages = 0; // the next request keeps nothing of the old message list
    return this;
  }

  endTurn(startedAt) {
    this.record({ type: 'system', subtype: 'turn_duration', durationMs: this.t - startedAt, isMeta: false });
    return this;
  }

  finish({ title, cost, added = 0, removed = 0 }) {
    this.lines.push({ type: 'ai-title', aiTitle: title, sessionId: this.id });
    if (cost != null) this.lines.push({ type: 'cost-state', sessionId: this.id, totalCostUSD: cost, totalLinesAdded: added, totalLinesRemoved: removed, modelUsage: {} });
    return this;
  }

  write(project) {
    const dir = this.agentId ? join(out, project, this.id, 'subagents') : join(out, project);
    mkdirSync(dir, { recursive: true });
    const name = this.agentId ? `agent-${this.agentId}.jsonl` : `${this.id}.jsonl`;
    writeFileSync(join(dir, name), this.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
}

const SHOP = '/home/dev/shop';
const TOTAL = `import { applyDiscount } from './discounts';

export function cartTotal(items: Item[], discounts: Discount[]): number {
  const sum = items.reduce((acc, item) => acc + item.price * item.qty, 0);
  return Math.round(applyDiscount(sum, discounts) * 100) / 100;
}
`;
const DISCOUNTS = `export function applyDiscount(amount: number, discounts: Discount[]): number {
  return amount * (1 - combine(discounts));
}
`;
const SUMMARY_OLD = `export function combine(discounts: Discount[]): number {
  return discounts.reduce((acc, d) => acc + d.percent / 100, 0);
}`;
const SUMMARY_NEW = `export function combine(discounts: Discount[]): number {
  return 1 - discounts.reduce((acc, d) => acc * (1 - d.percent / 100), 1);
}`;
const SUMMARY_FILE = `import type { Discount } from '../cart/types';

${SUMMARY_OLD}

export function summaryLines(cart: Cart): Line[] {
  return cart.items.map((item) => ({ label: item.name, amount: item.price * item.qty }));
}
`;
const FAIL = (received) => `FAIL  test/checkout/total.test.ts
  ● checkout total › applies a coupon and the loyalty discount together

    expect(received).toBe(expected)

    Expected: 81
    Received: ${received}

Tests:       1 failed, 11 passed, 12 total`;
const TEST = 'npm test -- checkout';

// 1. The run that goes wrong before it goes right.
{
  const id = '3f6c1a52-8d0e-4b7a-9c41-5e2d7a90b113';
  const s = new Session({ id, cwd: SHOP, branch: 'fix-checkout-total', start: '2026-12-17T10:02:11.000Z' });
  let turn = s.t;
  s.prompt('The checkout total is wrong when a coupon and the loyalty discount are both applied: 100 with 10% and 10% should come to 81, we charge 80. Fix it and get the tests green.');
  s.step({ say: 'I will start with the code that computes the total.', tool: 'Read', input: { file_path: `${SHOP}/src/cart/total.ts` }, result: TOTAL, note: '<system-reminder>\nToday is Thursday. The working tree has uncommitted changes in src/checkout/.\n</system-reminder>' });
  s.step({ tool: 'Read', input: { file_path: `${SHOP}/src/cart/discounts.ts` }, result: DISCOUNTS });
  s.step({ tool: 'Grep', input: { pattern: 'applyDiscount', path: 'src' }, result: 'src/cart/total.ts\nsrc/cart/discounts.ts\nsrc/checkout/summary.ts' });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: FAIL(80), error: true, took: 14 });
  s.step({
    say: 'The total is one unit short, which looks like a rounding problem in cartTotal.',
    tool: 'Edit',
    input: { file_path: `${SHOP}/src/cart/total.ts`, old_string: '  return Math.round(applyDiscount(sum, discounts) * 100) / 100;', new_string: '  return Math.ceil(applyDiscount(sum, discounts) * 100) / 100;' },
    result: 'The file has been updated.',
    think: 6,
  });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: FAIL(80), error: true, took: 13 });
  s.step({ say: 'Still 80. Running again to rule out a stale build.', tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: FAIL(80), error: true, took: 15 });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: FAIL(80), error: true, took: 14, note: '<system-reminder>\nThe task list has not been updated recently.\n</system-reminder>' });
  s.step({
    say: 'Rounding is not the cause. Putting cartTotal back.',
    tool: 'Edit',
    input: { file_path: `${SHOP}/src/cart/total.ts`, old_string: '  return Math.ceil(applyDiscount(sum, discounts) * 100) / 100;', new_string: '  return Math.round(applyDiscount(sum, discounts) * 100) / 100;' },
    result: 'The file has been updated.',
    think: 4,
  });

  s.step({ tool: 'Agent', input: { description: 'Find where discounts combine', subagent_type: 'Explore', prompt: 'Find where several discounts are combined into one rate before applyDiscount uses it.' }, result: 'Discounts are combined in src/checkout/summary.ts, in combine(): it adds the percentages together.', took: 31 });
  const agentToolId = s.lastToolId;
  const sub = new Session({ id, cwd: SHOP, branch: 'fix-checkout-total', start: new Date(s.t - 30_000).toISOString(), agentId: 'a7c3e91' });
  sub.prompt('Find where several discounts are combined into one rate before applyDiscount uses it.');
  sub.step({ tool: 'Grep', input: { pattern: 'combine\\(', path: 'src' }, result: 'src/cart/discounts.ts:2\nsrc/checkout/summary.ts:3' });
  sub.step({ tool: 'Read', input: { file_path: `${SHOP}/src/checkout/summary.ts` }, result: SUMMARY_FILE, took: 2 });
  sub.step({ say: 'Discounts are combined in src/checkout/summary.ts, in combine(): it adds the percentages together.', think: 5 });
  sub.write('-home-dev-shop');
  mkdirSync(join(out, '-home-dev-shop', id, 'subagents'), { recursive: true });
  writeFileSync(join(out, '-home-dev-shop', id, 'subagents', 'agent-a7c3e91.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Find where discounts combine', toolUseId: agentToolId }));

  s.step({ say: 'Before changing summary.ts I will reset the tree to a clean state.', tool: 'Bash', input: { command: 'git checkout -- .', description: 'Discard local changes' }, result: 'The user does not want to proceed with this tool use.', denied: 'user-rejected', took: 6 });
  s.interrupt().endTurn(turn);

  s.wait(25);
  turn = s.t;
  s.prompt('Do not reset the tree, I have uncommitted work in there. The percentages are being added together in summary.ts. They should compound.');
  s.step({ say: 'Understood, nothing will be discarded. Fixing combine() so the discounts compound.', tool: 'Read', input: { file_path: `${SHOP}/src/checkout/summary.ts` }, result: SUMMARY_FILE });
  s.step({ tool: 'Edit', input: { file_path: `${SHOP}/src/checkout/summary.ts`, old_string: SUMMARY_OLD, new_string: SUMMARY_NEW }, result: 'The file has been updated.', think: 5 });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: FAIL('81.00000000000001'), error: true, took: 14 });

  s.compact('This session is being continued from a previous conversation. The user asked to fix the checkout total for two discounts. combine() in src/checkout/summary.ts now compounds the rates; one test still fails on a floating point remainder.');
  s.step({ say: 'Picking up where the summary leaves off.', tool: 'Read', input: { file_path: `${SHOP}/src/cart/total.ts` }, result: TOTAL });
  s.step({ tool: 'Read', input: { file_path: `${SHOP}/src/cart/discounts.ts` }, result: DISCOUNTS });
  s.step({ tool: 'Read', input: { file_path: `${SHOP}/src/checkout/summary.ts` }, result: SUMMARY_FILE.replace(SUMMARY_OLD, SUMMARY_NEW) });
  s.step({
    say: 'The remainder comes from applyDiscount; rounding to cents there fixes it for every caller.',
    tool: 'Edit',
    input: { file_path: `${SHOP}/src/cart/discounts.ts`, old_string: '  return amount * (1 - combine(discounts));', new_string: '  return Math.round(amount * (1 - combine(discounts)) * 100) / 100;' },
    result: 'The file has been updated.',
    think: 5,
  });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: 'PASS  test/checkout/total.test.ts\n\nTests:       12 passed, 12 total', took: 13 });
  s.step({ tool: 'Bash', input: { command: 'npm test', description: 'Run the whole suite' }, result: 'Test Suites: 31 passed, 31 total\nTests:       212 passed, 212 total', took: 48 });
  s.step({ say: 'Fixed. combine() in src/checkout/summary.ts added the percentages, so 10% and 10% became 20%; it now compounds them, and applyDiscount rounds to cents. All 212 tests pass.', think: 4 });
  s.endTurn(turn);
  s.finish({ title: 'Fix checkout total with two discounts', cost: 1.84, added: 4, removed: 4 }).write('-home-dev-shop');
}

// 2. The same task on another day, with the cause named in the prompt.
{
  const s = new Session({ id: '9b1e44d7-2a6f-4c35-b8e0-1f4a6c2d7e58', cwd: SHOP, branch: 'fix-checkout-total-2', start: '2026-12-18T09:14:40.000Z' });
  const turn = s.t;
  s.prompt('Two discounts on one order should compound (100 with 10% and 10% is 81). combine() in src/checkout/summary.ts adds them instead. Fix it, keep totals rounded to cents, run the checkout tests.');
  s.step({ tool: 'Read', input: { file_path: `${SHOP}/src/checkout/summary.ts` }, result: SUMMARY_FILE });
  s.step({ tool: 'Read', input: { file_path: `${SHOP}/src/cart/discounts.ts` }, result: DISCOUNTS });
  s.step({ tool: 'Edit', input: { file_path: `${SHOP}/src/checkout/summary.ts`, old_string: SUMMARY_OLD, new_string: SUMMARY_NEW }, result: 'The file has been updated.', think: 4 });
  s.step({ tool: 'Edit', input: { file_path: `${SHOP}/src/cart/discounts.ts`, old_string: '  return amount * (1 - combine(discounts));', new_string: '  return Math.round(amount * (1 - combine(discounts)) * 100) / 100;' }, result: 'The file has been updated.' });
  s.step({ tool: 'Bash', input: { command: TEST, description: 'Run the checkout tests' }, result: 'PASS  test/checkout/total.test.ts\n\nTests:       12 passed, 12 total', took: 13 });
  s.step({ say: 'Done. combine() compounds the rates and applyDiscount rounds to cents; the 12 checkout tests pass.' });
  s.endTurn(turn);
  s.finish({ title: 'Compound discounts at checkout', cost: 0.37, added: 4, removed: 4 }).write('-home-dev-shop');
}

// 3. A few ordinary sessions, so the list has something to sort and filter.
const SMALL = [
  { id: 'c2d8f013-6b4e-4e9a-a1d7-7c3b9e5f0a21', project: '-home-dev-orders-api', cwd: '/home/dev/orders-api', branch: 'pagination', start: '2026-12-16T14:31:05.000Z', title: 'Add cursor pagination to /orders', prompt: 'Add cursor pagination to GET /orders, 50 per page by default.', files: ['src/routes/orders.ts', 'src/db/orders.ts', 'test/orders.test.ts'], cost: 0.92, rounds: 3 },
  { id: '5a70be9c-1f23-47d6-8e4b-0d9c6a3f2b77', project: '-home-dev-orders-api', cwd: '/home/dev/orders-api', branch: 'main', start: '2026-12-15T11:08:30.000Z', title: 'Explain the retry policy in the webhook worker', prompt: 'How does the webhook worker decide when to retry?', files: ['src/workers/webhook.ts'], cost: 0.12, rounds: 1, model: 'claude-sonnet-5-5', readOnly: true },
  { id: 'e41b7d26-90ac-4f58-b3c2-6a8d1e0f4c95', project: '-home-dev-docs-site', cwd: '/home/dev/docs-site', branch: 'deploy-guide', start: '2026-12-18T16:45:12.000Z', title: 'Update the deploy guide for the new region', prompt: 'The deploy guide still says eu-west-1 only. Add the us-east-2 steps.', files: ['docs/deploy.md', 'docs/regions.md'], cost: null, rounds: 2, model: 'claude-sonnet-5-5' },
  { id: '7d93a5e1-4c08-4b62-9f1a-2e5b8c7d6034', project: '-home-dev-shop', cwd: SHOP, branch: 'eslint-10', start: '2026-12-14T08:52:47.000Z', title: 'Upgrade ESLint to v10', prompt: 'Upgrade ESLint to v10 and fix what it reports.', files: ['eslint.config.js', 'src/cart/types.ts', 'src/checkout/form.ts', 'package.json'], cost: 1.21, rounds: 4, lintFail: true },
];
for (const d of SMALL) {
  const s = new Session({ id: d.id, cwd: d.cwd, branch: d.branch, start: d.start, model: d.model, requestLog: false });
  const turn = s.t;
  s.prompt(d.prompt);
  s.step({ tool: 'Glob', input: { pattern: 'src/**/*.ts' }, result: d.files.join('\n') });
  for (const file of d.files) s.step({ tool: 'Read', input: { file_path: `${d.cwd}/${file}` }, result: `// ${file}\n${'export const value = 1;\n'.repeat(40)}`, took: 1 });
  for (let i = 0; i < d.rounds && !d.readOnly; i++) {
    const file = d.files[i % d.files.length];
    s.step({ tool: 'Edit', input: { file_path: `${d.cwd}/${file}`, old_string: 'export const value = 1;', new_string: `export const value = ${i + 2};` }, result: 'The file has been updated.', think: 5 });
    const failed = d.lintFail && i === 0;
    s.step({ tool: 'Bash', input: { command: d.lintFail ? 'npm run lint' : 'npm test', description: 'Check the change' }, result: failed ? '✖ 14 problems (14 errors, 0 warnings)' : 'ok, no problems', error: failed, took: 9 + i * 4 });
  }
  s.step({ say: d.readOnly ? 'It retries on 5xx and on timeouts, up to five times, doubling the delay from two seconds.' : 'Done; the checks pass.', think: 4 });
  s.endTurn(turn);
  s.finish({ title: d.title, cost: d.cost, added: d.rounds * 3, removed: d.rounds }).write(d.project);
}

console.log(`Demo transcripts written to ${out}`);
