import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";

const toolCall = z.object({ function: z.object({ name: z.string(), arguments: z.string() }) });

const message = z.object({
  role: z.enum(["system", "developer", "user", "assistant", "tool"]),
  content: z
    .union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))])
    .nullish(),
  tool_calls: z.array(toolCall).optional(),
});

const jsonSchema = z.record(z.string(), z.unknown());

export const chatRequest = z.object({
  model: z.string(),
  messages: z.array(message).min(1),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).nullish(),
  max_tokens: z.int().positive().nullish(),
  max_completion_tokens: z.int().positive().nullish(),
  tools: z
    .array(
      z.object({ function: z.object({ name: z.string(), parameters: jsonSchema.optional() }) }),
    )
    .optional(),
  tool_choice: z
    .union([z.string(), z.object({ function: z.object({ name: z.string() }) })])
    .optional(),
  parallel_tool_calls: z.boolean().nullish(),
  response_format: z
    .object({
      type: z.string(),
      json_schema: z.object({ schema: jsonSchema.optional() }).optional(),
    })
    .nullish(),
});

export type ChatRequest = z.infer<typeof chatRequest>;
export type Reply = ReturnType<typeof createReply>;

/** Everything the provider was sent, as plain text. */
export function allText(request: ChatRequest): string {
  return request.messages
    .flatMap(({ content, tool_calls = [] }) => [
      ...(typeof content === "string" ? [content] : (content ?? []).map((part) => part.text ?? "")),
      ...tool_calls.map((call) => call.function.arguments),
    ])
    .join("\n");
}

/** Splits text into pieces that join back to the same text. One piece counts as one token. */
export function tokens(text: string): string[] {
  return text.match(/\s*\S+/g) ?? [];
}

export function createReply(request: ChatRequest, brokenJson = false) {
  const text = allText(request);
  const toolCalls = createToolCalls(request);
  const answer = toolCalls.length > 0 ? "" : createAnswer(request, text, brokenJson);

  const limit = request.max_completion_tokens ?? request.max_tokens ?? Number.POSITIVE_INFINITY;
  const pieces = tokens(answer).slice(0, limit);
  const cutOff = pieces.length < tokens(answer).length;
  const promptTokens = tokens(text).length;
  const completionTokens =
    pieces.length + toolCalls.flatMap((call) => tokens(call.function.arguments)).length;

  return {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
    pieces,
    toolCalls,
    finishReason: toolCalls.length > 0 ? "tool_calls" : cutOff ? "length" : "stop",
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function createAnswer(request: ChatRequest, text: string, brokenJson: boolean): string {
  if (brokenJson) return '{"broken": ';

  const format = request.response_format;
  if (format?.type === "json_schema") {
    return JSON.stringify(sample(format.json_schema?.schema ?? {}, text));
  }
  if (format?.type === "json_object") return JSON.stringify({ message: text });

  // The random tag tells a saved reply from a fresh one. It has no digits, because tests
  // search replies for phone and order numbers.
  const tag = Array.from({ length: 8 }, () => String.fromCharCode(97 + randomInt(26))).join("");
  return `[reply ${tag}] ${text}`;
}

/** Calls each tool on offer once, unless the conversation ends with a tool's result. */
function createToolCalls(request: ChatRequest) {
  const { messages, tools = [], tool_choice: choice, parallel_tool_calls: parallel } = request;
  const last = messages.at(-1);
  if (choice === "none" || last?.role === "tool") return [];

  const question = allText({ model: "", messages: last ? [last] : [] });
  return tools
    .filter((tool) => typeof choice !== "object" || choice.function.name === tool.function.name)
    .slice(0, parallel === false ? 1 : undefined)
    .map((tool) => ({
      id: `call_${randomUUID()}`,
      type: "function",
      function: {
        name: tool.function.name,
        arguments: JSON.stringify(sample(tool.function.parameters ?? {}, question)),
      },
    }));
}

/**
 * We can't judge what a text is about, as a gateway asks a model to for blocked topics. These few
 * words are enough to play that part in the contract tests.
 */
const signs: Record<string, RegExp> = {
  politics: /\b(vote|Indian politics|parliament)\b/i,
  "medical advice": /\bibuprofen\b/i,
  cryptocurrency: /\bBitcoin\b/i,
};

/** Builds a value that fits a JSON schema, using `text` wherever a string is wanted. */
function sample(schema: Record<string, unknown>, text: string): unknown {
  if (Array.isArray(schema.enum)) {
    return schema.enum.find((value) => signs[value]?.test(text)) ?? schema.enum[0];
  }
  if (Array.isArray(schema.anyOf)) return sample(jsonSchema.parse(schema.anyOf[0]), text);

  switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
    case "string":
      return text;
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "boolean":
      return true;
    case "null":
      return null;
    case "array":
      return [sample(jsonSchema.parse(schema.items ?? {}), text)];
    default:
      return Object.fromEntries(
        Object.entries(jsonSchema.parse(schema.properties ?? {})).map(([name, property]) => [
          name,
          sample(jsonSchema.parse(property), text),
        ]),
      );
  }
}
