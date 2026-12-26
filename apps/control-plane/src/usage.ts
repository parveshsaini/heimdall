import { type Database, sumSpend } from "@tomato/db";
import { toRupees } from "@tomato/shared/money";
import { startOfMonth } from "@tomato/shared/period";
import type { FastifyPluginCallback } from "fastify";
import { requireTeam } from "./team.ts";

/** Shows a team what it has used this month, and what it may use. */
export const usage: FastifyPluginCallback<{ db: Database }> = (app, { db }, done) => {
  app.get("/api/usage", async (request) => {
    const { id, budgetMicroInr, budgetTokens } = await requireTeam(db, request);
    const since = startOfMonth(new Date());
    const { microInr, tokens } = await sumSpend(db, id, since);
    return {
      since,
      spent_inr: toRupees(microInr),
      budget_inr: budgetMicroInr === null ? null : toRupees(budgetMicroInr),
      tokens,
      budget_tokens: budgetTokens,
    };
  });
  done();
};
