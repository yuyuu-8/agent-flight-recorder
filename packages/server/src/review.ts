import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { buildDigest, REVIEW_SYSTEM, reviewUserMessage, type AiReview, type AiReviewEstimate, type SessionDigest } from '@afr/core';
import { z } from 'zod';

export const DEFAULT_REVIEW_MODEL = 'claude-opus-5-5';

const ReviewSchema = z.object({
  verdict: z
    .enum(['went_well', 'recovered', 'went_wrong', 'unclear'])
    .describe('went_well: no real trouble. recovered: trouble the agent got out of. went_wrong: the request was not met, or only after the user stepped in. unclear: the digest does not show enough.'),
  summary: z.string().describe('Two to four sentences: what the user wanted, what happened, and the main reason for the outcome.'),
  turning_points: z
    .array(
      z.object({
        event: z.string().describe('Event id from the digest, such as e1234.'),
        title: z.string().describe('What went wrong at this step, in under ten words.'),
        detail: z.string().describe('What the agent did, why it was a mistake, and what it led to.'),
      }),
    )
    .describe('In session order, the cause first. Empty when the run went well. At most five.'),
  missing_context: z.array(z.string()).describe('What the agent did not know and needed, one item each. Empty when nothing was missing.'),
  advice: z.array(z.string()).describe('What the developer could change next time: prompt, project instructions, tooling. At most four items.'),
});

type ReviewOutput = z.infer<typeof ReviewSchema>;

/** What the model answered, with the token counts of the request. */
export interface ReviewerResult {
  output: ReviewOutput;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Sends a digest to a model. Swapped for a fake in tests. */
export type Reviewer = (digest: string, model: string) => Promise<ReviewerResult>;

/** A failure with the HTTP status the API route should answer with. */
export class ReviewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const NO_CREDENTIALS =
  'No Claude API credentials found. Set ANTHROPIC_API_KEY before starting the viewer, or sign in with `ant auth login`.';

export const claudeReviewer: Reviewer = async (digest, model) => {
  try {
    // Credentials come from the environment or an `ant auth login` profile.
    const client = new Anthropic();
    const message = await client.messages.parse({
      model,
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: zodOutputFormat(ReviewSchema) },
      system: REVIEW_SYSTEM,
      messages: [{ role: 'user', content: reviewUserMessage(digest) }],
    });
    if (message.stop_reason === 'refusal') throw new ReviewError(422, 'The model declined to review this session.');
    if (message.stop_reason === 'max_tokens' || !message.parsed_output) {
      throw new ReviewError(502, 'The review came back incomplete. Try again.');
    }
    return {
      output: message.parsed_output,
      model: message.model,
      inputTokens: message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0),
      outputTokens: message.usage.output_tokens,
    };
  } catch (err) {
    if (err instanceof ReviewError) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new ReviewError(401, `The Claude API rejected the credentials. ${NO_CREDENTIALS}`);
    if (err instanceof Anthropic.PermissionDeniedError) throw new ReviewError(403, `This API key cannot use ${model}: ${err.message}`);
    if (err instanceof Anthropic.NotFoundError) throw new ReviewError(400, `Unknown model "${model}". Set AFR_REVIEW_MODEL to a model your key can use.`);
    if (err instanceof Anthropic.RateLimitError) throw new ReviewError(429, 'The Claude API rate limit was hit. Wait a minute and try again.');
    if (err instanceof Anthropic.APIConnectionError) throw new ReviewError(502, 'Could not reach the Claude API. Check the network connection.');
    if (err instanceof Anthropic.APIError) throw new ReviewError(502, `The Claude API returned an error: ${err.message}`);
    // The SDK throws a plain error before any request when it finds no credentials.
    if (err instanceof Error && /api[_ ]?key|auth/i.test(err.message)) throw new ReviewError(401, NO_CREDENTIALS);
    throw err;
  }
};

export interface ReviewService {
  /** Size of the request a review would send, and the stored review if there is one. */
  estimate(sessionId: string): Promise<AiReviewEstimate | null>;
  /** Asks the model, stores the answer and returns it. */
  run(sessionId: string): Promise<AiReview | null>;
}

export interface ReviewServiceOptions {
  db: DatabaseSync;
  /** Where reviews are kept. They outlive the index, which is rebuilt on upgrades. */
  dir: string;
  model?: string;
  reviewer?: Reviewer;
}

const SAFE_ID = /^[A-Za-z0-9-]{1,80}$/;

export function createReviewService(opts: ReviewServiceOptions): ReviewService {
  const model = opts.model ?? process.env['AFR_REVIEW_MODEL'] ?? DEFAULT_REVIEW_MODEL;
  const reviewer = opts.reviewer ?? claudeReviewer;
  const running = new Map<string, Promise<AiReview | null>>();
  const fileOf = (sessionId: string) => join(opts.dir, `${sessionId}.json`);
  const digestOf = (sessionId: string): SessionDigest | null =>
    SAFE_ID.test(sessionId) ? buildDigest(opts.db, sessionId, { home: homedir() }) : null;

  async function stored(sessionId: string): Promise<AiReview | null> {
    try {
      return JSON.parse(await readFile(fileOf(sessionId), 'utf8')) as AiReview;
    } catch {
      return null;
    }
  }

  async function run(sessionId: string): Promise<AiReview | null> {
    const digest = digestOf(sessionId);
    if (!digest) return null;
    const { output, ...meta } = await reviewer(digest.text, model);

    // Only ids the digest shows can be opened in the log; anything else is dropped rather than trusted.
    const known = (event: string) => {
      const id = /\d+/.exec(event)?.[0];
      return id && digest.text.includes(`[e${id}]`) ? Number(id) : null;
    };
    const { n: eventCount } = opts.db.prepare('SELECT event_count AS n FROM sessions WHERE id = ?').get(sessionId) as { n: number };
    const review: AiReview = {
      sessionId,
      createdAt: Date.now(),
      model: meta.model,
      eventCount,
      verdict: output.verdict,
      summary: output.summary,
      turningPoints: output.turning_points.slice(0, 5).map((p) => ({ eventId: known(p.event), title: p.title, detail: p.detail })),
      missingContext: output.missing_context,
      advice: output.advice.slice(0, 4),
      digest: { events: digest.events, folded: digest.folded, truncated: digest.truncated, chars: digest.text.length },
      usage: { inputTokens: meta.inputTokens, outputTokens: meta.outputTokens },
    };

    await mkdir(opts.dir, { recursive: true });
    const tmp = `${fileOf(sessionId)}.tmp`;
    await writeFile(tmp, JSON.stringify(review, null, 2));
    await rename(tmp, fileOf(sessionId));
    return review;
  }

  return {
    async estimate(sessionId) {
      const digest = digestOf(sessionId);
      if (!digest) return null;
      return {
        model,
        chars: digest.text.length,
        events: digest.events,
        folded: digest.folded,
        truncated: digest.truncated,
        review: await stored(sessionId),
      };
    },
    // One request per session at a time: a second click joins the first instead of paying twice.
    run(sessionId) {
      let job = running.get(sessionId);
      if (!job) {
        job = run(sessionId).finally(() => running.delete(sessionId));
        running.set(sessionId, job);
      }
      return job;
    },
  };
}
