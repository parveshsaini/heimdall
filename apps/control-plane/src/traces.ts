import { type Database, findTeam, findTrace } from "@tomato/db";
import { readBearer } from "@tomato/shared/bearer";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";

/** Shows a team what happened to one of its requests. */
export const traces: FastifyPluginCallback<{ db: Database }> = (app, { db }, done) => {
  app.get<{ Params: { id: string } }>("/api/traces/:id", async (request) => {
    const key = readBearer(request.headers.authorization);
    const team = key && (await findTeam(db, key));
    if (!team) throw refusal(401, "Send your team's API key as `Authorization: Bearer <key>`");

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

function refusal(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}
