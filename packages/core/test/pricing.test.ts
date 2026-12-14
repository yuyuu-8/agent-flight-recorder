import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { estimateCost, getSession, Indexer, openDb, priceFor } from '../src/index.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'projects');
const SESSION = '11111111-1111-4111-8111-111111111111';
const usage = (model: string, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheCreationTokens = 0) => ({
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
});

describe('pricing', () => {
  it('matches a model id by its most specific prefix', () => {
    assert.equal(priceFor('claude-opus-5-5')!.input, 4);
    assert.equal(priceFor('claude-opus-5')!.input, 5);
    assert.equal(priceFor('claude-opus-5-20260101')!.input, 5);
    assert.equal(priceFor('claude-fable-5-2')!.input, 8);
    assert.equal(priceFor('some-other-model'), null);
  });

  it('prices each kind of token', () => {
    const cost = estimateCost([usage('claude-opus-5-5', 1_000_000, 100_000, 10_000_000, 200_000)])!;
    assert.equal(Number(cost.toFixed(4)), 4 + 2 + 2 + 1.6);
  });

  it('gives no estimate when a model that used tokens has no price', () => {
    assert.equal(estimateCost([usage('claude-opus-5-5', 10), usage('mystery', 10)]), null);
    assert.equal(estimateCost([]), null);
    assert.ok(estimateCost([usage('claude-opus-5-5', 10), usage('<synthetic>')])! > 0);
  });

  it('estimates the cost of a session whose transcript has no cost record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afr-pricing-'));
    try {
      await cp(FIXTURES, dir, { recursive: true });
      const file = join(dir, '-home-dev-shop', `${SESSION}.jsonl`);
      const lines = (await readFile(file, 'utf8')).split('\n');

      const withRecord = openDb(':memory:');
      await new Indexer(withRecord).indexAll(dir);
      assert.equal(getSession(withRecord, SESSION)!.costEstimated, 0);
      withRecord.close();

      await writeFile(file, lines.filter((line) => !line.includes('"type":"cost-state"')).join('\n'));
      const without = openDb(':memory:');
      await new Indexer(without).indexAll(dir);
      const estimated = getSession(without, SESSION)!;
      assert.equal(estimated.costEstimated, 1);
      assert.ok(estimated.costUsd! > 0);
      without.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
