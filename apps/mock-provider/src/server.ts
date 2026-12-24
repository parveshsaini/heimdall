import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { prettifyError, ZodError } from "zod";
import { createOutcomeReader, type Outcome } from "./outcome.ts";
import { allText, type ChatRequest, chatRequest, createReply, type Reply } from "./reply.ts";

const millisecondsPerPiece = 10;

/** A fake LLM that speaks OpenAI's format and fails on command. */
export function createMockProvider(apiKey: string) {
  const readOutcome = createOutcomeReader();

  return createServer(async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      // What reaches here is a caller's mistake, or a caller who left before the end.
      if (response.headersSent) response.destroy();
      else sendError(response, 400, describe(error));
    }
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      return sendError(response, 401, "Incorrect API key provided", "invalid_api_key");
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      return sendError(response, 404, `Unknown URL: ${request.method} ${request.url}`);
    }

    const body = chatRequest.parse(await json(request));
    const outcome = readOutcome(allText(body));
    if (outcome === "hang") return;
    if (outcome === "drop") {
      response.destroy();
      return;
    }
    if (typeof outcome === "number") return sendError(response, outcome, `Mock ${outcome}`);

    const reply = createReply(body, outcome === "broken-json");
    if (body.stream) await sendStream(response, reply, body, outcome);
    else await sendWhole(response, reply, outcome);
  }
}

async function sendWhole(response: ServerResponse, reply: Reply, outcome: Outcome) {
  const { id, created, model, usage, toolCalls } = reply;
  const body = JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 ? null : reply.pieces.join(""),
          ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
        },
        finish_reason: reply.finishReason,
      },
    ],
    usage,
  });

  response.writeHead(200, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  if (outcome === "drop-early" || outcome === "drop-midway") {
    response.write(body.slice(0, body.length / 2));
    await sleep(millisecondsPerPiece);
    response.destroy();
  } else {
    response.end(body);
  }
}

async function sendStream(
  response: ServerResponse,
  reply: Reply,
  request: ChatRequest,
  outcome: Outcome,
) {
  const { id, created, model } = reply;
  const withUsage = request.stream_options?.include_usage;

  const chunk = (choices: object[], usage: object | null = null) =>
    JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices,
      ...(withUsage && { usage }),
    });
  const delta = (delta: object, finishReason: string | null = null) =>
    chunk([{ index: 0, delta, finish_reason: finishReason }]);

  const opening = delta({ role: "assistant", content: reply.toolCalls.length > 0 ? null : "" });
  const content = [
    ...reply.pieces.map((piece) => delta({ content: piece })),
    ...reply.toolCalls.flatMap(({ function: { name, arguments: args }, ...call }, index) => [
      delta({ tool_calls: [{ index, ...call, function: { name, arguments: "" } }] }),
      ...(args.match(/.{1,8}/gsu) ?? []).map((part) =>
        delta({ tool_calls: [{ index, function: { arguments: part } }] }),
      ),
    ]),
  ];

  let events = [
    opening,
    ...content,
    delta({}, reply.finishReason),
    ...(withUsage ? [chunk([], reply.usage)] : []),
    "[DONE]",
  ];
  if (outcome === "drop-early") events = [opening];
  if (outcome === "drop-midway") events = [opening, ...content.slice(0, content.length / 2)];

  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    if (response.destroyed) return;
    // Networks cut data anywhere, so no reader may assume that one read is one event.
    const bytes = Buffer.from(`data: ${event}\n\n`);
    response.write(bytes.subarray(0, bytes.length / 2));
    await sleep(millisecondsPerPiece);
    response.write(bytes.subarray(bytes.length / 2));
  }
  if (outcome === "ok" || outcome === "broken-json") response.end();
  else setImmediate(() => response.destroy());
}

function sendError(response: ServerResponse, status: number, message: string, code?: string) {
  const type = status < 500 ? "invalid_request_error" : "server_error";
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message, type, param: null, code: code ?? null } }));
}

function describe(error: unknown) {
  if (error instanceof ZodError) return prettifyError(error);
  if (error instanceof SyntaxError) return "We could not parse the JSON body of your request.";
  return error instanceof Error ? error.message : String(error);
}
