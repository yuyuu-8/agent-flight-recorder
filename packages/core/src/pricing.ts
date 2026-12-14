/**
 * List prices in USD per million tokens, used only when a transcript carries no
 * cost record of its own. Matched by model id prefix, most specific first.
 * An estimate, not a bill: requests the transcript does not record are missing.
 */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const PRICES: [prefix: string, price: Price][] = [
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-mythos-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-fable-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-mythos-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-opus-4-8', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-opus-4-7', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-opus-4-6', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5', { input: 2, output: 10, cacheRead: 0.2 }],
  ['claude-sonnet-4-6', { input: 3, output: 15, cacheRead: 0.3 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ['claude-haiku-4-5', { input: 1, output: 5, cacheRead: 0.1 }],
];

/** Claude Code writes its prompt cache with the one-hour lifetime, billed at twice the input price. */
const CACHE_WRITE_FACTOR = 2;

export interface TokenUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export function priceFor(model: string): Price | null {
  return PRICES.find(([prefix]) => model.startsWith(prefix))?.[1] ?? null;
}

/** Cost of the given usage at list prices, or null when any of the models is unknown. */
export function estimateCost(usage: TokenUsage[]): number | null {
  let total = 0;
  for (const u of usage) {
    const price = priceFor(u.model);
    if (!price) {
      // Synthetic entries (harness messages) carry no tokens and cost nothing.
      if (u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens === 0) continue;
      return null;
    }
    total +=
      (u.inputTokens * price.input +
        u.outputTokens * price.output +
        u.cacheReadTokens * price.cacheRead +
        u.cacheCreationTokens * price.input * CACHE_WRITE_FACTOR) /
      1e6;
  }
  return usage.length ? total : null;
}
