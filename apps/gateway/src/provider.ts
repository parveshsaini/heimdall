import { z } from "zod";
import type { ChatRequest } from "./chat-request.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { readEvents } from "./events.ts";

export type Provider = {
  name: string;
  /** Up to and including the version, such as `https://api.openai.com/v1`. */
  url: string;
  apiKey: string;
  model: string;
};

// Loose, because the details inside decide the price.
const usage = z.looseObject({
  prompt_tokens: z.int(),
  completion_tokens: z.int(),
  total_tokens: z.int(),
});

const completion = z.object({
  choices: z
    .array(
      z.object({
        index: z.int().default(0),
        message: z.object({
          role: z.literal("assistant"),
          content: z.string().nullable().default(null),
          refusal: z.string().nullable().default(null),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                type: z.literal("function"),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .optional(),
        }),
        finish_reason: z.string(),
      }),
    )
    .length(1),
  usage,
});

const chunk = z.object({
  choices: z.array(
    z.object({
      index: z.int(),
      delta: z.object({
        role: z.literal("assistant").optional(),
        content: z.string().nullish(),
        refusal: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              index: z.int(),
              id: z.string().optional(),
              type: z.literal("function").optional(),
              function: z
                .object({ name: z.string().optional(), arguments: z.string().optional() })
                .optional(),
            }),
          )
          .optional(),
      }),
      finish_reason: z.string().nullable().default(null),
    }),
  ),
  usage: usage.nullish(),
});

export type Completion = z.output<typeof completion>;
export type Chunk = z.output<typeof chunk>;

type Limits = {
  /** Aborts when the caller leaves. */
  caller: AbortSignal;
  /** Milliseconds to wait for an answer, or for the next piece of a stream. */
  timeLimit: number;
};

/** Gets the whole answer at once. */
export async function complete(
  provider: Provider,
  request: ChatRequest,
  limits: Limits,
): Promise<Completion> {
  const tooLong = AbortSignal.timeout(limits.timeLimit);
  try {
    const response = await send(provider, request, AbortSignal.any([limits.caller, tooLong]));
    return completion.parse(await response.json());
  } catch (error) {
    throw explain(error, provider, limits.caller, tooLong);
  }
}

/** Gets the answer in pieces. It throws if the answer breaks off before its end. */
export async function* stream(
  provider: Provider,
  request: ChatRequest,
  limits: Limits,
): AsyncGenerator<Chunk> {
  const tooLong = new AbortController();
  // Also runs while a slow caller keeps us from reading on, so one who stalls can't hold us forever.
  const timer = setTimeout(() => tooLong.abort(), limits.timeLimit);
  let finished = false;
  try {
    const signal = AbortSignal.any([limits.caller, tooLong.signal]);
    const response = await send(provider, request, signal);
    if (!response.body) throw new ProviderError("sent no body");
    // Read past [DONE] to the very end. Otherwise the connection can't be used again.
    for await (const data of readEvents(response.body)) {
      timer.refresh();
      if (data === "[DONE]") continue;
      const piece = chunk.parse(JSON.parse(data));
      finished ||= piece.choices.some((choice) => choice.finish_reason);
      yield piece;
    }
    if (!finished) throw new ProviderError("broke off its answer");
  } catch (error) {
    throw explain(error, provider, limits.caller, tooLong.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function send(provider: Provider, request: ChatRequest, signal: AbortSignal) {
  const response = await fetch(`${provider.url}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ ...request, model: provider.model }),
    signal,
  });
  if (response.ok) return response;
  if (response.status === 400) throw await readRefusal(response);
  await response.body?.cancel();
  throw new ProviderError(`answered with status ${response.status}`);
}

const refusal = z.object({
  error: z.object({ message: z.string(), code: z.string().nullish(), param: z.string().nullish() }),
});

/** The provider says the request itself is wrong, which only the caller can fix. */
async function readRefusal(response: Response) {
  const { error } = refusal.parse(await response.json());
  return new ApiError(400, error.message, error);
}

/** Turns whatever went wrong into something our log can hold, without quoting any message. */
function explain(error: unknown, provider: Provider, caller: AbortSignal, tooLong: AbortSignal) {
  if (caller.aborted) return new ApiError(499, "The caller left before the answer was complete");
  if (error instanceof ApiError) return error;
  if (tooLong.aborted) return new ProviderError(`${provider.name} took too long`);
  if (error instanceof ProviderError) return new ProviderError(`${provider.name} ${error.message}`);
  // Without the cause, because a JSON error quotes the text it couldn't read.
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return new ProviderError(`${provider.name} sent a reply we can't read`);
  }
  return new ProviderError(`${provider.name} can't be reached, or hung up`, { cause: error });
}
