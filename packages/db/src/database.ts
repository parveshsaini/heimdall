import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as applyMigrations } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

export type Database = ReturnType<typeof connect>;

/** Gives up on a connection or a query after `timeLimit` milliseconds, so no request can hang. */
export function connect(url: string, timeLimit = 5_000) {
  const pool = new pg.Pool({
    connectionString: url,
    connectionTimeoutMillis: timeLimit,
    query_timeout: timeLimit,
  });
  // Without this, a Postgres restart would crash us. The pool replaces lost connections itself.
  pool.on("error", (error) => console.error("Lost an idle Postgres connection:", error.message));
  return drizzle({ client: pool });
}

/** Brings the tables up to date. Safe to run again. */
export function migrate(db: Database) {
  return applyMigrations(db, { migrationsFolder: join(import.meta.dirname, "../migrations") });
}
