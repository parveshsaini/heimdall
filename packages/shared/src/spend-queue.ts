import { z } from "zod";

/** What one call to a provider cost. A request that needed several calls has one for each. */
export const spend = z.object({
  requestId: z.uuid(),
  /** Its place among the attempts in the request's trace, from 1. */
  attempt: z.int(),
  teamId: z.uuid(),
  /** When the request came in. It counts for that month and that day, however long it runs. */
  startedAt: z.coerce.date(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.int(),
  /** The part of the input that the provider still had, which is cheaper. */
  cachedTokens: z.int(),
  /** The part of the input that the provider kept for next time, which costs more. */
  cacheWriteTokens: z.int(),
  outputTokens: z.int(),
  /** The provider never told us its final counts, so these are ours. */
  estimated: z.boolean(),
  /** Rupees for a dollar, because providers charge in dollars. */
  usdToInr: z.number(),
  costMicroInr: z.int(),
});

export type Spend = z.output<typeof spend>;

/**
 * The Redis stream where spend waits until it is in Postgres. Unlike the one for traces, it never
 * drops anything.
 */
export const spendQueue = "spend";
