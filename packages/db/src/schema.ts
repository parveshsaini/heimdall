import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

// For every limit, 0 means nothing is allowed and null means there is no limit.

export const teams = pgTable(
  "teams",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** Millionths of a rupee, so that money is always a whole number. */
    budgetMicroInr: bigint("budget_micro_inr", { mode: "number" }),
    blockedTopics: text("blocked_topics").array().notNull().default([]),
    /** Made through the public test endpoint, by someone we don't know. */
    isTest: boolean("is_test").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("teams_budget_not_negative", sql`${table.budgetMicroInr} >= 0`)],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid().primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    /** The key itself is never stored. */
    keyHash: text("key_hash").notNull().unique(),
    requestsPerMinute: integer("requests_per_minute"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("api_keys_rpm_not_negative", sql`${table.requestsPerMinute} >= 0`)],
);
