import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { Indexer, openDb } from '@afr/core';
import type { FastifyInstance } from 'fastify';
import { createReviewService, ReviewError, type Reviewer } from '../src/review.ts';
import { buildServer } from '../src/server.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', 'core', 'test', 'fixtures', 'projects');
const SESSION = '11111111-1111-4111-8111-111111111111';
const HEADERS = { host: 'localhost' };

describe('model review', () => {
  let db: DatabaseSync;
  let dir: string;
  let app: FastifyInstance;
  let calls: { digest: string; model: string }[] = [];
  let reviewer: Reviewer;

  before(async () => {
    db = openDb(':memory:');
    const indexer = new Indexer(db);
    await indexer.indexAll(FIXTURES);
    dir = await mkdtemp(join(tmpdir(), 'afr-reviews-'));
    const reviews = createReviewService({ db, dir, model: 'test-model', reviewer: (digest, model) => reviewer(digest, model) });
    app = await buildServer({ db, indexer, transcriptRoot: FIXTURES, reviews });
  });
  after(async () => {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reports the request size before anything is sent', async () => {
    const res = await app.inject({ url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    const body = res.json();
    assert.equal(res.statusCode, 200);
    assert.equal(body.model, 'test-model');
    assert.equal(body.review, null);
    assert.ok(body.chars > 100 && body.events > 0);
    assert.equal(calls.length, 0);
  });

  it('stores the review and keeps only event ids the digest showed', async () => {
    reviewer = async (digest, model) => {
      calls.push({ digest, model });
      const shown = /\[e(\d+)\] USER/.exec(digest)![1];
      return {
        model: 'test-model-1',
        inputTokens: 1200,
        outputTokens: 300,
        output: {
          verdict: 'went_wrong',
          summary: 'The agent fixed the wrong function.',
          turning_points: [
            { event: `e${shown}`, title: 'Misread the request', detail: 'It assumed the bug was in the tax code.' },
            { event: 'e99999999', title: 'Made up', detail: 'This id is not in the digest.' },
          ],
          missing_context: ['Discounts are applied in cart.ts, not checkout.ts.'],
          advice: ['Name the file in the prompt.'],
        },
      };
    };
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    const review = res.json();
    assert.equal(res.statusCode, 200);
    assert.equal(review.verdict, 'went_wrong');
    assert.equal(review.model, 'test-model-1');
    assert.equal(typeof review.turningPoints[0].eventId, 'number');
    assert.equal(review.turningPoints[1].eventId, null);
    assert.deepEqual(review.usage, { inputTokens: 1200, outputTokens: 300 });
    assert.equal(calls[0]!.model, 'test-model');
    assert.match(calls[0]!.digest, /## What happened, in order/);
    assert.deepEqual(await readdir(dir), [`${SESSION}.json`]);

    const again = await app.inject({ url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    assert.equal(again.json().review.summary, 'The agent fixed the wrong function.');
  });

  it('joins a second request for the same session to the one in flight', async () => {
    calls = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const previous = reviewer;
    reviewer = async (digest, model) => {
      await gate;
      return previous(digest, model);
    };
    const first = app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    const second = app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    release();
    assert.deepEqual((await first).json().summary, (await second).json().summary);
    assert.equal(calls.length, 1);
  });

  it('passes a failure on with its status and message', async () => {
    reviewer = async () => {
      throw new ReviewError(401, 'No Claude API credentials found.');
    };
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${SESSION}/ai-review`, headers: HEADERS });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'No Claude API credentials found.');
  });

  it('answers 404 for an unknown session and refuses other origins', async () => {
    const missing = await app.inject({ method: 'POST', url: '/api/sessions/nope/ai-review', headers: HEADERS });
    assert.equal(missing.statusCode, 404);
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/sessions/${SESSION}/ai-review`,
      headers: { ...HEADERS, origin: 'https://example.com' },
    });
    assert.equal(foreign.statusCode, 403);
  });
});
