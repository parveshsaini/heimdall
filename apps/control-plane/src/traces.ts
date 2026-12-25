import { type Database, findTrace } from "@tomato/db";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { refusal, requireTeam } from "./team.ts";

/** Shows a team what happened to one of its requests. */
export const traces: FastifyPluginCallback<{ db: Database }> = (app, { db }, done) => {
  app.get<{ Params: { id: string } }>("/api/traces/:id", async (request) => {
    const team = await requireTeam(db, request);

    // Both the ID in the reply and the one in its header work.
    const { success, data: id } = z.uuid().safeParse(request.params.id.replace("chatcmpl-", ""));
    const trace = success && (await findTrace(db, team.id, id));
    if (!trace) {
      throw refusal(404, "Your team has no request with this ID. A new one takes about a second");
    }
    return {
      id: trace.id,
      started_at: trace.startedAt,
      requested_model: trace.requestedModel,
      route: trace.route,
      attempts: (trace.attempts ?? []).map(({ provider, model, reason, error, durationMs }) => ({
        provider,
        model,
        reason,
        error: error ?? null,
        duration_ms: durationMs,
      })),
      provider: trace.provider,
      model: trace.model,
      stream: trace.stream,
      status: trace.status,
      error: trace.error,
      duration_ms: trace.durationMs,
      first_token_ms: trace.firstTokenMs,
      prompt_tokens: trace.promptTokens,
      completion_tokens: trace.completionTokens,
    };
  });
  done();
};
