import { Readable } from "node:stream";
import { type Database, findTeam } from "@tomato/db";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import type {
  FastifyBaseLogger,
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { z } from "zod";
import { type ChatRequest, chatRequest } from "./chat-request.ts";
import { ApiError, toApiError } from "./errors.ts";
import { type Chunk, complete, stream } from "./provider.ts";
import type { Providers } from "./providers.ts";

export type ChatOptions = {
  db: Database;
  providers: Providers;
  /** Milliseconds to wait for an answer, or for the next piece of a stream. */
  timeLimit?: number;
};

// Room for about two million tokens of English.
const bodyLimit = 10 * 1024 * 1024;

/** `POST /v1/chat/completions`, the path of every request, from top to bottom. */
export const chat: FastifyPluginCallback<ChatOptions> = (app, options, done) => {
  const { db, providers, timeLimit = 60_000 } = options;
  readAnyBodyAsJson(app);

  app.post(
    "/v1/chat/completions",
    // Before the body is read, so that a stranger can't make us read ten megabytes.
    { bodyLimit, onRequest: (request) => authenticate(db, request) },
    async (request, reply) => {
      const body = parse(request.body);
      // A model we don't know, such as "auto", goes to the usual provider.
      const provider = providers.find(({ model }) => model === body.model) ?? providers[0];
      const limits = { caller: untilCallerLeaves(reply), timeLimit };
      const heading = {
        id: `chatcmpl-${request.id}`,
        created: Math.floor(Date.now() / 1000),
        // What answered, not what was asked for. Names we don't know are routed too.
        model: provider.model,
      };

      if (!body.stream) {
        const answer = await complete(provider, body, limits);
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
        .send(Readable.from(toEvents(heading, first.value, chunks, withUsage, request.log)));
    },
  );
  done();
};

async function authenticate(db: Database, request: FastifyRequest) {
  const [, key] = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? "") ?? [];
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
  log: FastifyBaseLogger,
) {
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  const object = "chat.completion.chunk";
  try {
    yield event({ ...heading, object, ...first });
    for await (const chunk of rest) {
      // Many clients read choices[0] without checking that it exists.
      if (chunk.usage && !withUsage) continue;
      yield event({ ...heading, object, ...chunk });
    }
    yield "data: [DONE]\n\n";
  } catch (error) {
    // The status was sent long ago, so this event is the only way left to say it.
    const shown = toApiError(error);
    if (shown.status >= 500) log.error(error);
    yield event(shown.body);
  }
}
