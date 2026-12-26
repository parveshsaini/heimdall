import type { Spend } from "@tomato/shared/spend-queue";
import { and, eq, gte, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { teams, usageLedger } from "./schema.ts";

/** Records what was spent, except what we already have. */
export async function saveSpend(db: Database, rows: Spend[]) {
  if (rows.length > 0) await db.insert(usageLedger).values(rows).onConflictDoNothing();
}

/** Stands for all test teams together, in the place of one team's ID. */
export const testTeams = "test-teams";

/** Adds up what a team has spent since then. */
export async function sumSpend(db: Database, teamId: string, since: Date) {
  const { inputTokens, outputTokens, costMicroInr, startedAt } = usageLedger;
  const [total] = await db
    .select({
      microInr: sql`coalesce(sum(${costMicroInr}), 0)`.mapWith(Number),
      tokens: sql`coalesce(sum(${inputTokens} + ${outputTokens}), 0)`.mapWith(Number),
    })
    .from(usageLedger)
    .innerJoin(teams, eq(teams.id, usageLedger.teamId))
    .where(and(gte(startedAt, since), teamId === testTeams ? teams.isTest : eq(teams.id, teamId)));
  if (!total) throw new Error("Postgres did not return a sum");
  return total;
}
