import { randomUUID } from "node:crypto";
import { cleanLog } from "@tomato/guardrails/clean-log";
import fastify from "fastify";
import { type ChatOptions, chat } from "./chat.ts";
import { ApiError, toApiError } from "./errors.ts";
import { reasonFor } from "./trace.ts";

export function createGateway({ logger = false, ...options }: ChatOptions & { logger?: boolean }) {
  const app = fastify({
    logger: logger && cleanLog,
    genReqId: () => randomUUID(),
    // During a restart, still answer requests on connections that are already open.
    return503OnClosing: false,
  });

  // The official libraries show this ID, so a caller can quote it to us.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  // Fastify keeps a connection for 72 seconds after its last answer, and a restart would wait for it.
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
  });
  app.addHook("onResponse", async () => {
    if (closing) setImmediate(() => app.server.closeIdleConnections());
  });

  app.setErrorHandler((error, request, reply) => {
    const shown = toApiError(error);
    // For a body that is too long, Fastify hangs up. The caller, still sending, would never see why.
    reply.removeHeader("connection");
    if (shown.status >= 500) request.log.error(error);
    // Every 429 is our own. The official libraries would wait and try again, and nobody would ever
    // hear of the limit.
    if (shown.status === 429) reply.header("x-should-retry", "false");
    if (shown.retryAfter) reply.header("retry-after", shown.retryAfter);
    // Only chat requests have one.
    if (request.trace) request.trace.error = reasonFor(error);
    return reply.status(shown.status).send(shown.body);
  });

  app.setNotFoundHandler((request) => {
    throw new ApiError(404, `Unknown address: ${request.method} ${request.url}`);
  });

  // Only says that this process runs. Restarting it wouldn't repair Postgres or a provider.
  app.get("/health", () => ({ status: "ok" }));

  app.register(chat, options);
  return app;
}
