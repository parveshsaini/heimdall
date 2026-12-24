import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "./database.ts";
import { apiKeys, teams } from "./schema.ts";

type NewTeam = typeof teams.$inferInsert & Pick<typeof apiKeys.$inferInsert, "requestsPerMinute">;

/** Creates a team with one key, and returns the key. It can't be read again later. */
export async function createTeam(
  db: Database,
  { requestsPerMinute, ...team }: NewTeam,
): Promise<string> {
  const key = `tomato_${randomBytes(32).toString("base64url")}`;

  await db.transaction(async (tx) => {
    const [created] = await tx.insert(teams).values(team).returning({ id: teams.id });
    if (!created) throw new Error("Postgres did not return the new team");
    await tx
      .insert(apiKeys)
      .values({ teamId: created.id, keyHash: hashKey(key), requestsPerMinute });
  });
  return key;
}

/** Finds the team that a key belongs to. */
export async function findTeam(db: Database, key: string) {
  const [team] = await db
    .select({ id: apiKeys.teamId })
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashKey(key)));
  return team;
}

/**
 * A plain hash is enough, because a key is 32 random bytes that nobody can guess. The slow
 * hashes made for passwords would add their delay to every request.
 */
export function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}
