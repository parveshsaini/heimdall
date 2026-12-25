import { setTimeout as sleep } from "node:timers/promises";
import type { Attempt } from "@tomato/shared/trace-queue";
import type { FastifyBaseLogger } from "fastify";
import type { ChatRequest } from "./chat-request.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { type Chunk, saysSomething, stream } from "./provider.ts";
import type { Choice, Speeds } from "./routing.ts";
import { type Notes, reasonFor } from "./trace.ts";

export type TimeLimits = {
  /** Milliseconds a provider gets to begin its answer, while another could still take over. */
  attempt: number;
  /** Milliseconds until an answer must have begun, whoever gives it, and then between its pieces. */
  total: number;
};

type Options = {
  /** Providers to treat as failing. */
  chaos: Set<string>;
  speeds: Speeds;
  /** Aborts when the caller leaves. */
  caller: AbortSignal;
  timeLimits: TimeLimits;
  trace: Notes;
  log: FastifyBaseLogger;
};

/**
 * Asks the providers in line until one answers. `finish` gets the answer once it has begun, which
 * is the last moment to change provider if it is passed on piece by piece. If `finish` waits for
 * the end instead, an answer that breaks off is still replaced.
 */
export async function askInLine<T>(
  line: Choice[],
  request: ChatRequest,
  finish: (chunks: AsyncIterable<Chunk>) => T | Promise<T>,
  { chaos, speeds, caller, timeLimits, trace, log }: Options,
) {
  const deadline = performance.now() + timeLimits.total;
  const waiting = [...line];
  const attempts: Attempt[] = [];
  trace.attempts = attempts;

  let failure: unknown;
  // An empty answer or a 400 may be right, or a quirk of one provider. So we ask one other, and
  // then believe them.
  let opinions = 0;
  let refusal: ApiError | undefined;
  let emptyAnswer: { provider: string; model: string; answer: T } | undefined;

  while (opinions < 2) {
    const next = waiting.shift();
    const startedAt = performance.now();
    const timeLeft = deadline - startedAt;
    // Nobody answers faster than that.
    if (!next || timeLeft < 100) break;

    const { reason, provider } = next;
    const { name, model } = provider;
    const attempt: Attempt = { provider: name, model, reason, durationMs: 0 };
    attempts.push(attempt);
    Object.assign(trace, { provider: name, model });
    try {
      if (chaos.has(name)) throw new ProviderError(`${name} fails because of the chaos header`);
      const { chunks, empty } = await begin(
        stream(provider, request, {
          caller,
          toBegin: waiting.length > 0 ? Math.min(timeLimits.attempt, timeLeft) : timeLeft,
          toContinue: timeLimits.total,
        }),
      );
      attempt.durationMs = Math.round(performance.now() - startedAt);
      speeds.record(model, attempt.durationMs);
      const answer = await finish(chunks);
      if (!empty) return { model, answer };

      attempt.error = `${name} gave an empty answer`;
      emptyAnswer ??= { provider: name, model, answer };
      opinions++;
    } catch (error) {
      attempt.durationMs = Math.round(performance.now() - startedAt);
      attempt.error = caller.aborted
        ? "the caller left"
        : (reasonFor(error) ?? "refused the request");
      if (caller.aborted) throw error;
      if (error instanceof ApiError) {
        refusal ??= error;
        opinions++;
        continue;
      }
      failure = error;
      if (chaos.has(name)) continue;
      log.warn(error);
      speeds.record(model, timeLimits.attempt);
      if (error instanceof ProviderError && error.mayPass && reason !== "retry") {
        // A bit of chance, so that requests that failed together don't all come back together.
        await sleep(200 + Math.random() * 100);
        waiting.unshift({ provider, reason: "retry" });
      }
    }
  }
  if (!emptyAnswer) throw refusal ?? failure;
  // Someone else may have failed after this one.
  const { provider, model, answer } = emptyAnswer;
  Object.assign(trace, { provider, model });
  return { model, answer };
}

/** Waits until the answer has begun. Some providers send an empty piece first, and then fail. */
async function begin(chunks: AsyncGenerator<Chunk>) {
  const opening: Chunk[] = [];
  let next = await chunks.next();
  while (!next.done) {
    opening.push(next.value);
    if (saysSomething(next.value)) break;
    next = await chunks.next();
  }
  const stopped = opening.some(({ choices: [choice] }) => choice?.finish_reason === "stop");
  return { chunks: joinBack(opening, chunks), empty: Boolean(next.done) && stopped };
}

async function* joinBack(opening: Chunk[], rest: AsyncIterable<Chunk>) {
  yield* opening;
  yield* rest;
}
