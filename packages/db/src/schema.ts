import type { Attempt } from "@tomato/shared/trace-queue";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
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
    /** Like the one in money, for a month. */
    budgetTokens: bigint("budget_tokens", { mode: "number" }),
    blockedTopics: text("blocked_topics").array().notNull().default([]),
    /** Made through the public test endpoint, by someone we don't know. */
    isTest: boolean("is_test").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("teams_budget_not_negative", sql`${table.budgetMicroInr} >= 0`),
    check("teams_budget_tokens_not_negative", sql`${table.budgetTokens} >= 0`),
  ],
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

/** What a route can prefer when it chooses a provider. */
export const policies = ["cheapest", "fastest", "best-quality"] as const;

export type Policy = (typeof policies)[number];

/** A team's own names for its use cases. Callers send one of them as the model. */
export const routes = pgTable(
  "routes",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    /** `default` is for every model name that we don't know. */
    name: text().notNull(),
    policy: text({ enum: policies }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.name] }),
    check(
      "routes_policy_known",
      sql`${table.policy} IN (${sql.raw(policies.map((policy) => `'${policy}'`).join(", "))})`,
    ),
  ],
);

/** One row per request, written by the trace worker. Names and numbers, never what was said. */
export const traces = pgTable("traces", {
  /** The request's own ID, so an event that arrives twice makes one row. */
  id: uuid().primaryKey(),
  /** Null if the key was wrong. */
  teamId: uuid("team_id").references(() => teams.id),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  requestedModel: text("requested_model"),
  route: text(),
  attempts: jsonb().$type<Attempt[]>(),
  provider: text(),
  model: text(),
  stream: boolean(),
  status: integer().notNull(),
  error: text(),
  durationMs: integer("duration_ms").notNull(),
  firstTokenMs: integer("first_token_ms"),
  promptTokens: integer("prompt_tokens"),
  completionTokens: integer("completion_tokens"),
  /** Of all attempts together. For looking at. What counts is in the ledger. */
  costMicroInr: bigint("cost_micro_inr", { mode: "number" }),
});

/**
 * One row for every call to a provider that cost money. Rows are added and never changed, so this is
 * the truth about spend, and the totals in Redis can be added up again from it.
 */
export const usageLedger = pgTable(
  "usage_ledger",
  {
    requestId: uuid("request_id").notNull(),
    attempt: integer().notNull(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    inputTokens: integer("input_tokens").notNull(),
    cachedTokens: integer("cached_tokens").notNull(),
    cacheWriteTokens: integer("cache_write_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    estimated: boolean().notNull(),
    usdToInr: doublePrecision("usd_to_inr").notNull(),
    costMicroInr: bigint("cost_micro_inr", { mode: "number" }).notNull(),
  },
  (table) => [
    // So that nothing is billed twice.
    primaryKey({ columns: [table.requestId, table.attempt] }),
    index("usage_ledger_team_started_at").on(table.teamId, table.startedAt),
  ],
);
