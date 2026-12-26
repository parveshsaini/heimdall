import { createTeam, type Database } from "@tomato/db";
import { redactText } from "@tomato/guardrails/redact";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import { toMicros } from "@tomato/shared/money";
import { providers } from "@tomato/shared/providers";
import type { FastifyPluginCallback } from "fastify";
import { prettifyError, z } from "zod";

const topic = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((text) => !text.includes("\0"), "Postgres can't store a null character")
  .transform(redactText);

// Missing and null both mean "no limit". Zero means "nothing allowed", so never test for truth.
const teamSettings = z
  .object({
    rpm: z.int32().min(0).nullish(),
    budget_inr: z.number().min(0).max(1_000_000_000).nullish(),
    blocked_topics: z.array(topic).max(50).nullish(),
  })
  .nullish();

/** Lets an outside test create its own teams. Anyone can call these, so they can be switched off. */
export const evalHooks: FastifyPluginCallback<{ db: Database }> = (app, { db }, done) => {
  readAnyBodyAsJson(app);

  app.post("/api/eval/team", async (request) => {
    const { success, data: settings, error } = teamSettings.safeParse(request.body);
    if (!success) throw Object.assign(new Error(prettifyError(error)), { statusCode: 400 });

    const budget = settings?.budget_inr ?? null;
    const key = await createTeam(db, {
      isTest: true,
      requestsPerMinute: settings?.rpm,
      budgetMicroInr: budget === null ? null : toMicros(budget),
      blockedTopics: settings?.blocked_topics ?? [],
    });
    return { api_key: key };
  });

  app.get("/api/eval/providers", () => ({ providers }));
  done();
};
