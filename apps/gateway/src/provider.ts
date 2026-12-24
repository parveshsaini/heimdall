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

const finishReason = z
  .string()
  // Gemini adds the cause, as in `content_filter: RECITATION`.
  .transform((reason) => reason.replace(/:.*/, ""))
  .pipe(z.enum(["stop", "length", "tool_calls", "content_filter"]));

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
        finish_reason: finishReason,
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
              // Gemini leaves it out, so we number the calls ourselves.
              index: z.int().optional(),
              id: z.string().optional(),
              type: z.literal("function").optional(),
              function: z
                .object({ name: z.string().optional(), arguments: z.string().optional() })
                .optional(),
            }),
          )
          .optional(),
      }),
      finish_reason: finishReason.nullable().default(null),
    }),
  ),
  usage: usage.nullish(),
});

export type Completion = z.output<typeof completion>;

/** A piece of an answer. The token counts come last, in a piece without a choice. */
export type Chunk = {
  choices: z.output<typeof chunk>["choices"];
  usage?: z.output<typeof usage>;
};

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
    const answer = completion.parse(await response.json());
    if (request.parallel_tool_calls === false) {
      // Gemini ignores this setting. The model can ask for the second tool in its next turn.
      for (const { message } of answer.choices)
        message.tool_calls = message.tool_calls?.slice(0, 1);
    }
    return answer;
  } catch (error) {
    throw explain(error, provider, limits.caller, tooLong);
  }
}

/**
 * Gets the answer in pieces, as OpenAI would send them whichever provider answers. It throws if the
 * answer breaks off before its end.
 */
export async function* stream(
  provider: Provider,
  request: ChatRequest,
  limits: Limits,
): AsyncGenerator<Chunk> {
  const tooLong = new AbortController();
  // Also runs while a slow caller keeps us from reading on, so one who stalls can't hold us forever.
  const timer = setTimeout(() => tooLong.abort(), limits.timeLimit);
  let started = false;
  let finished = false;
  let toolCalls = 0;
  let counts: Chunk["usage"];
  try {
    const signal = AbortSignal.any([limits.caller, tooLong.signal]);
    const response = await send(provider, request, signal);
    if (!response.body) throw new ProviderError("sent no body");
    // Read past [DONE] to the very end. Otherwise the connection can't be used again.
    for await (const data of readEvents(response.body)) {
      timer.refresh();
      if (data === "[DONE]") continue;
      const piece = chunk.parse(JSON.parse(data));
      // Gemini counts up in every piece, and OpenAI sends the counts once.
      counts = piece.usage ?? counts;
      const [choice] = piece.choices;
      if (!choice) continue;

      const { delta } = choice;
      // Gemini repeats the role. A client that joins the pieces would get "assistantassistant".
      if (started) delete delta.role;
      for (const call of delta.tool_calls ?? []) call.index ??= toolCalls++;
      // Gemini gives "stop" as the reason here too, and an agent would take that for an answer.
      if (toolCalls > 0 && choice.finish_reason === "stop") choice.finish_reason = "tool_calls";
      if (request.parallel_tool_calls === false) {
        delta.tool_calls = delta.tool_calls?.filter((call) => call.index === 0);
      }
      started = true;
      finished ||= choice.finish_reason !== null;
      yield { choices: [choice] };
    }
    if (!finished) throw new ProviderError("broke off its answer");
    if (counts) yield { choices: [], usage: counts };
  } catch (error) {
    throw explain(error, provider, limits.caller, tooLong.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function send(provider: Provider, request: ChatRequest, signal: AbortSignal) {
  const response = await ask(provider, request, signal);
  if (response.ok) return response;
  if (response.status === 400) throw await readRefusal(response);
  await response.body?.cancel();
  throw new ProviderError(`answered with status ${response.status}`);
}

/** Sends the request in the form that every provider accepts. */
export function ask(provider: Provider, request: ChatRequest, signal: AbortSignal) {
  return fetch(`${provider.url}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      ...request,
      messages: provider.name === "gemini" ? signToolCalls(request.messages) : request.messages,
      model: provider.model,
      // Hidden thinking uses up a short token limit, and GPT-6 Luna refuses tools and a
      // temperature while it thinks.
      reasoning_effort: "none",
      // We always want the token counts, whether or not the caller does.
      stream_options: request.stream ? { include_usage: true } : undefined,
    }),
    signal,
  });
}

/**
 * Gemini refuses a tool call in the conversation unless it carries a hidden signature. Ours may come
 * from another provider, and most clients drop the signature. So every call gets the placeholder
 * that Google accepts instead.
 */
function signToolCalls(messages: ChatRequest["messages"]) {
  const signature = { google: { thought_signature: "skip_thought_signature_validator" } };
  return messages.map((message) =>
    message.role === "assistant" && message.tool_calls
      ? {
          ...message,
          tool_calls: message.tool_calls.map((call) => ({ ...call, extra_content: signature })),
        }
      : message,
  );
}

const refusal = z.preprocess(
  // Gemini puts its error in a list.
  (body) => (Array.isArray(body) ? body[0] : body),
  z.object({
    error: z.object({
      message: z.string(),
      // Gemini repeats the status here, as a number.
      code: z.string().nullish().catch(null),
      param: z.string().nullish(),
    }),
  }),
);

/** The provider says the request itself is wrong, which only the caller can fix. */
async function readRefusal(response: Response) {
  const { error } = refusal.parse(await response.json());
  // Gemini answers a 400 instead of a 401 when our own key is wrong.
  if (/\b(api|auth) key\b/i.test(error.message)) return new ProviderError("refused our key");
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
