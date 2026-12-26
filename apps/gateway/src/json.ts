import vm from "node:vm";
import type { ErrorObject } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ChatRequest } from "./chat-request.ts";
import { ApiError } from "./errors.ts";
import type { Answer } from "./provider.ts";
import type { Notes } from "./trace.ts";

const options = {
  // Providers have words of their own, and we ignore what we don't know.
  strict: false,
  // By the standard, a format is only a hint. An address that we removed reads `[EMAIL]`.
  validateFormats: false,
  allErrors: true,
  logger: false,
} as const;

// Knows what a schema may look like. Getting ready takes it 15 ms, so it does that once, and now.
const standard = new Ajv2020(options);
void standard.validateSchema({});

/** Finds the JSON in an answer, or says what is wrong with it. */
type JsonCheck = (text: string) => { json: string; problem?: string };

/** What the caller wants an answer to look like. Undefined if any text will do. */
export function readJsonCheck({ response_format: format }: ChatRequest): JsonCheck | undefined {
  if (!format || format.type === "text") return undefined;
  const schema = format.type === "json_schema" ? format.json_schema.schema : { type: "object" };
  // The versions of the standard hardly differ, so we don't care which one it names. `$async` belongs
  // to our library: every answer would pass, and a wrong one would crash us a moment later.
  const { $schema, $async, ...rules } = schema ?? {};
  const fits = inTime(() => {
    if (!standard.validateSchema(rules)) throw new Error(list(standard.errors));
    // A new one each time, so that the schemas of two callers can't get in each other's way.
    return new Ajv2020({ ...options, meta: false, validateSchema: false }).compile(rules);
  });

  return (text) => {
    const json = withoutFence(text);
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      return { json, problem: "it isn't valid JSON" };
    }
    return { json, problem: inTime(() => fits(value)) ? undefined : list(fits.errors) };
  };
}

const list = (errors: ErrorObject[] | null | undefined) =>
  (errors ?? [])
    .slice(0, 10)
    .map(({ instancePath, message }) => `${instancePath || "it"} ${message}`)
    .join("; ");

/** Many models put JSON in a code block, also when they are told not to. */
function withoutFence(text: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return text;
  return trimmed.slice(3, -3).replace(/^json/i, "").trim();
}

const script = new vm.Script("work()");

/**
 * Stops work that takes too long. A schema comes from a caller, and may hold a pattern that keeps us
 * busy for hours, while nobody else gets an answer. A normal one takes a millisecond or two.
 */
function inTime<T>(work: () => T): T {
  try {
    return script.runInNewContext({ work }, { timeout: 500 });
  } catch (error) {
    const param = "response_format.json_schema.schema";
    const { code, message } = error as NodeJS.ErrnoException;
    // The second is for one that is nested too deeply, or goes round in circles.
    const tooMuch = code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || error instanceof RangeError;
    const reason = tooMuch ? "It takes too long to check" : message;
    throw new ApiError(400, `${param}: ${reason}`, { param });
  }
}

type Answered = { model: string; answer: Answer };

/** Gets an answer in JSON. If it is wrong, the model may correct it once, and only once. */
export async function askForJson(
  request: ChatRequest,
  check: JsonCheck,
  trace: Notes,
  ask: (request: ChatRequest, purpose?: "repair") => Promise<Answered>,
): Promise<Answered> {
  const first = await ask(request);
  const wrong = review(first.answer);
  if (!wrong) return first;
  const second = await ask(toCorrection(request, wrong), "repair");
  const stillWrong = review(second.answer);
  if (!stillWrong) return second;
  throw refusal(`and neither does its correction: ${stillWrong.problem}`);

  function review({ choices: [{ message, finish_reason }] }: Answer) {
    // Neither is the answer that was asked for, and both may come instead of it.
    if (message.tool_calls || message.refusal) return undefined;
    const { json, problem } = check(message.content ?? "");
    if (problem === undefined) {
      message.content = json;
      return undefined;
    }
    const attempt = trace.attempts?.at(-1);
    if (attempt) attempt.error ??= "its answer doesn't fit the JSON schema";
    // The next one would end at the same place.
    if (finish_reason === "length") {
      throw refusal("because it reached its token limit. Send a higher max_completion_tokens");
    }
    if (finish_reason === "content_filter") throw refusal("because the provider cut it off");
    return { text: message.content ?? "", problem };
  }
}

/** Not a 5xx, because the official libraries would try again, and the caller would pay again. */
const refusal = (reason: string) =>
  new ApiError(422, `The model's answer doesn't fit the JSON you asked for, ${reason}`, {
    code: "json_validation_failed",
  });

function toCorrection(
  { messages, ...request }: ChatRequest,
  { text, problem }: { text: string; problem: string },
): ChatRequest {
  const content = `Your answer can't be used: ${problem}. Answer again with the corrected JSON, and nothing else.`;
  return {
    ...request,
    messages: [
      ...messages,
      // Some providers refuse an empty message.
      ...(text.trim()
        ? [{ role: "assistant" as const, content: text, tool_calls: undefined }]
        : []),
      { role: "user", content },
    ],
    // Not left out, because Claude refuses a conversation with tool calls if it doesn't know them.
    tool_choice: request.tools && "none",
  };
}
