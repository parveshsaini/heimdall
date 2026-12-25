import type { ChatRequest } from "./chat-request.ts";
import type { Chunk } from "./provider.ts";
import type { RankedProvider } from "./providers.ts";

/** What one attempt has used so far. It is kept up to date, because an answer can end at any moment. */
export type Meter = {
  /** The provider took the request. An attempt that never got that far costs nothing. */
  accepted: boolean;
  /** The provider's own counts. Some give them along the way, and others only at the end. */
  counts?: Chunk["usage"];
  /** The answer came to its end, so the counts are final. */
  complete: boolean;
  /** The bytes in the answer so far. */
  received: number;
};

export const newMeter = (): Meter => ({ accepted: false, complete: false, received: 0 });

/** What an attempt cost. Without the provider's final counts, it is an estimate. */
export function costOf(
  { counts, complete, received }: Meter,
  provider: RankedProvider,
  request: ChatRequest,
  usdToInr: number,
) {
  const estimated = !counts || !complete;
  const { cached_tokens, cache_write_tokens } = counts?.prompt_tokens_details ?? {};
  const written = counts?.completion_tokens ?? 0;
  const tokens = {
    inputTokens: counts?.prompt_tokens ?? estimateInput(request),
    cachedTokens: cached_tokens ?? 0,
    cacheWriteTokens: cache_write_tokens ?? 0,
    outputTokens: estimated ? Math.max(written, toTokens(received)) : written,
  };
  return { ...tokens, estimated, costMicroInr: price(provider, tokens, usdToInr) };
}

/** The most that a request can use, if no answer is longer than `longest`. */
export function mostItCanUse(
  request: ChatRequest,
  provider: RankedProvider,
  usdToInr: number,
  longest: number,
) {
  const inputTokens = estimateInput(request);
  const outputTokens = Math.min(request.max_completion_tokens ?? longest, longest);
  const tokens = { inputTokens, cachedTokens: 0, cacheWriteTokens: 0, outputTokens };
  return { microInr: price(provider, tokens, usdToInr), tokens: inputTokens + outputTokens };
}

type Tokens = Record<"inputTokens" | "cachedTokens" | "cacheWriteTokens" | "outputTokens", number>;

// Compared with other input. The same at all our providers, or never reported.
const cached = 0.1;
const cacheWrite = 1.25;

function price({ price, longPrompts }: RankedProvider, tokens: Tokens, usdToInr: number) {
  const { inputTokens, cachedTokens, cacheWriteTokens, outputTokens } = tokens;
  const long = longPrompts && inputTokens > longPrompts.over;
  const { input, output } = long ? longPrompts.price : price;
  const fresh = inputTokens - cachedTokens - cacheWriteTokens;
  const weighted = fresh + cachedTokens * cached + cacheWriteTokens * cacheWrite;
  // Dollars per million tokens are millionths of a dollar per token.
  return Math.round((weighted * input + outputTokens * output) * usdToInr);
}

function estimateInput({ messages, tools, response_format }: ChatRequest) {
  return toTokens(Buffer.byteLength(JSON.stringify([messages, tools, response_format])));
}

/**
 * Measured with all three providers, it is within 20% for English. Hindi can come out twice too
 * high, and text full of numbers 40% too low.
 */
const toTokens = (bytes: number) => Math.ceil(bytes / 4);
