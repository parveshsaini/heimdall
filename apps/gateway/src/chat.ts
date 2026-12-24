import { Readable } from "node:stream";
import { type Database, findTeam } from "@tomato/db";
import { readBearer } from "@tomato/shared/bearer";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import type { TraceQueue } from "@tomato/shared/trace-queue";
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type ChatRequest, chatRequest } from "./chat-request.ts";
import { ApiError, toApiError } from "./errors.ts";
import { type Chunk, complete, stream } from "./provider.ts";
import type { Providers } from "./providers.ts";
import { startTrace, traceError, traceModelName, traceUsage } from "./trace.ts";

export type ChatOptions = {
  db: Database;
  providers: Providers;
  traces: TraceQueue;
  /** Milliseconds to wait for an answer, or for the next piece of a stream. */
  timeLimit?: number;
};

// Room for about two million tokens of English.
const bodyLimit = 10 * 1024 * 1024;

/** `POST /v1/chat/completions`, the path of every request, from top to bottom. */
export const chat: FastifyPluginCallback<ChatOptions> = (app, options, done) => {
  const { db, providers, traces, timeLimit = 60_000 } = options;
  readAnyBodyAsJson(app);
  // Before the key is checked, so that refused requests leave a trace too.
  app.addHook("onRequest", async (request, reply) => startTrace(request, reply, traces));

  app.post(
    "/v1/chat/completions",
    // Before the body is read, so that a stranger can't make us read ten megabytes.
    { bodyLimit, onRequest: (request) => authenticate(db, request) },
    async (request, reply) => {
      const { trace } = request;
      const body = parse(request.body);
      traceModelName(trace, body.model);
      trace.stream = body.stream ?? false;
      // A model we don't know, such as "auto", goes to the usual provider.
      const provider = providers.find(({ model }) => model === body.model) ?? providers[0];
      trace.provider = provider.name;
      trace.model = provider.model;
      const limits = { caller: untilCallerLeaves(reply), timeLimit };
      const heading = {
        id: `chatcmpl-${request.id}`,
        created: Math.floor(Date.now() / 1000),
        // What answered, not what was asked for. Names we don't know are routed too.
        model: provider.model,
      };

      if (!body.stream) {
        const answer = await complete(provider, body, limits);
        traceUsage(trace, answer.usage);
        return { ...heading, object: "chat.completion", ...answer };
      }

      const chunks = stream(provider, body, limits);
      // Wait for the first piece. Until something is sent, a failure can still have its own status.
      const first = await chunks.next();
      if (first.done) throw new Error("The stream ended without an answer or an error");
      const withUsage = body.stream_options?.include_usage === true;
      return reply
        .type("text/event-stream")
        .header("cache-control", "no-cache")
        .send(Readable.from(toEvents(heading, first.value, chunks, withUsage, request, reply)));
    },
  );
  done();
};

async function authenticate(db: Database, request: FastifyRequest) {
  const key = readBearer(request.headers.authorization);
  const team =
    key &&
    (await findTeam(db, key).catch((cause) => {
      // Not a 401. The key may be fine, and callers would throw it away.
      throw new ApiError(503, "We can't check API keys right now. Please try again.", { cause });
    }));
  if (!team) {
    throw new ApiError(401, "Send a valid API key as `Authorization: Bearer <key>`", {
      code: "invalid_api_key",
    });
  }
  request.trace.teamId = team.id;
}

/** Fastify's own `request.signal` can't do this. It aborts as soon as the body has been read. */
function untilCallerLeaves(reply: FastifyReply) {
  const caller = new AbortController();
  reply.raw.once("close", () => caller.abort());
  return caller.signal;
}

function parse(body: unknown): ChatRequest {
  const { success, data, error } = chatRequest.safeParse(body);
  if (success) return data;

  const [issue] = error.issues;
  const param = z.core.toDotPath(issue?.path ?? []) || null;
  const message = issue?.message ?? "The request is not valid";
  throw new ApiError(400, param ? `${param}: ${message}` : message, { param });
}

/** Writes the pieces as server-sent events, and ends with an error event if the answer breaks off. */
async function* toEvents(
  heading: object,
  first: Chunk,
  rest: AsyncIterable<Chunk>,
  withUsage: boolean,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const { trace, log } = request;
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  const show = (chunk: Chunk) => {
    if (saysSomething(chunk)) trace.firstTokenMs ??= Math.ceil(reply.elapsedTime);
    return event({ ...heading, object: "chat.completion.chunk", ...chunk });
  };
  try {
    yield show(first);
    for await (const chunk of rest) {
      if (chunk.usage) traceUsage(trace, chunk.usage);
      // Many clients read choices[0] without checking that it exists.
      if (chunk.usage && !withUsage) continue;
      yield show(chunk);
    }
    yield "data: [DONE]\n\n";
  } catch (error) {
    // The status was sent long ago, so this event is the only way left to say it.
    const shown = toApiError(error);
    if (shown.status >= 500) log.error(error);
    trace.status = shown.status;
    traceError(trace, error);
    yield event(shown.body);
  }
}

/** Some providers open with an empty piece. */
function saysSomething({ choices: [choice] }: Chunk) {
  return Boolean(choice?.delta.content || choice?.delta.tool_calls?.length);
}
