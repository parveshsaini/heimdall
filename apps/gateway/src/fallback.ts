import { setTimeout as sleep } from "node:timers/promises";
import type { Attempt } from "@tomato/shared/trace-queue";
import type { FastifyBaseLogger } from "fastify";
import type { Breakers } from "./breaker.ts";
import type { ChatRequest } from "./chat-request.ts";
import type { Meter } from "./cost.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { type Chunk, saysSomething, stream } from "./provider.ts";
import type { RankedProvider } from "./providers.ts";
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
  breakers: Pick<Breakers, "choose" | "report">;
  teamId: string;
  /** Aborts when the caller leaves. */
  caller: AbortSignal;
  timeLimits: TimeLimits;
  /** What the calls are for, if not for the answer. */
  purpose?: Attempt["purpose"];
  /** Its attempts are added to those it already has. */
  trace: Notes;
  /** Starts the meter for an attempt, because a failed one can cost money too. */
  measure: (attempt: Attempt, provider: RankedProvider, request: ChatRequest) => Meter;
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
  options: Options,
) {
  const { chaos, speeds, breakers, teamId, caller, timeLimits } = options;
  const { purpose, trace, measure, log } = options;

  const deadline = performance.now() + timeLimits.total;
  const waiting = [...line];
  /** Their breakers are open. They are asked when nobody else is left. */
  const skipped: Choice[] = [];
  trace.attempts ??= [];
  const { attempts } = trace;

  /** `halfOpen` means that a good answer closes the provider's breaker. */
  async function nextInLine(): Promise<(Choice & { halfOpen: boolean }) | undefined> {
    if (waiting.length === 0) waiting.push(...skipped.splice(0));
    if (!waiting[0] || waiting[0].reason === lastResort) {
      const next = waiting.shift();
      return next && { ...next, halfOpen: true };
    }
    const names = waiting.map(({ provider }) => provider.name);
    const { place, halfOpen } = await breakers.choose(teamId, names);
    for (const { provider, reason } of waiting.splice(0, place)) {
      const { name, model } = provider;
      const error = "its circuit breaker is open";
      attempts.push({ provider: name, model, reason, purpose, error, durationMs: 0 });
      skipped.push({ provider, reason: lastResort });
    }
    const next = waiting.shift();
    if (!next) return nextInLine();
    return { ...next, reason: halfOpen ? "half-open" : next.reason, halfOpen };
  }

  let failure: unknown;
  // Either may be right, or a quirk of one provider. A 400 costs nothing, so we ask everyone before
  // we believe it. An empty answer costs money, so we ask one other.
  let refusal: ApiError | undefined;
  let emptyAnswer: { provider: string; model: string; answer: T } | undefined;

  while (true) {
    const next = await nextInLine();
    const startedAt = performance.now();
    const timeLeft = deadline - startedAt;
    // Nobody answers faster than that.
    if (!next || timeLeft < 100) break;

    const { reason, provider, halfOpen } = next;
    const { name, model } = provider;
    const attempt: Attempt = { provider: name, model, reason, purpose, durationMs: 0 };
    attempts.push(attempt);
    Object.assign(trace, { provider: name, model });
    try {
      if (chaos.has(name)) {
        breakers.report(teamId, name, { ok: false, chaos: true });
        throw new ProviderError(`${name} fails because of the chaos header`);
      }
      const limits = {
        caller,
        toBegin: waiting.length > 0 ? Math.min(timeLimits.attempt, timeLeft) : timeLeft,
        toContinue: timeLimits.total,
      };
      const answered = stream(provider, request, limits, measure(attempt, provider, request));
      const { chunks, empty } = await begin(
        watch(answered, (ok) => breakers.report(teamId, name, { ok, halfOpen })),
      );
      attempt.durationMs = Math.round(performance.now() - startedAt);
      speeds.record(model, attempt.durationMs);
      const answer = await finish(chunks);
      if (!empty) return { model, answer };

      attempt.error = `${name} gave an empty answer`;
      if (emptyAnswer) break;
      emptyAnswer = { provider: name, model, answer };
    } catch (error) {
      attempt.durationMs = Math.round(performance.now() - startedAt);
      attempt.error = caller.aborted
        ? "the caller left"
        : (reasonFor(error) ?? "refused the request");
      if (caller.aborted) throw error;
      if (error instanceof ApiError) {
        refusal ??= error;
        continue;
      }
      failure = error;
      if (chaos.has(name)) continue;
      log.warn(error);
      speeds.record(model, timeLimits.attempt);
      const mayPass = error instanceof ProviderError && error.mayPass;
      if (mayPass && reason !== "retry" && !halfOpen) {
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

const lastResort = "last resort";

/**
 * Tells the provider's breaker how the answer goes: once when it begins, and once more if it then
 * breaks off. A 400 is the caller's mistake, so it shows that the provider works.
 */
async function* watch(chunks: AsyncIterable<Chunk>, tell: (ok: boolean) => void) {
  let begun = false;
  try {
    for await (const chunk of chunks) {
      if (!begun && saysSomething(chunk)) {
        begun = true;
        tell(true);
      }
      yield chunk;
    }
    if (!begun) tell(true);
  } catch (error) {
    if (error instanceof ProviderError) tell(false);
    else if (error instanceof ApiError && error.status === 400) tell(true);
    throw error;
  }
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
