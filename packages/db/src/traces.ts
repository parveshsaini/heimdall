import { and, eq } from "drizzle-orm";
import type { Database } from "./database.ts";
import { traces } from "./schema.ts";

/** Saves traces, except the ones we already have. */
export async function saveTraces(db: Database, rows: (typeof traces.$inferInsert)[]) {
  if (rows.length > 0) await db.insert(traces).values(rows).onConflictDoNothing();
}

/** Finds one of a team's own requests. */
export async function findTrace(db: Database, teamId: string, id: string) {
  const [trace] = await db
    .select()
    .from(traces)
    .where(and(eq(traces.id, id), eq(traces.teamId, teamId)));
  return trace;
}
