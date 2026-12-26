import { createClient } from "@redis/client";

/** Connects something that requests wait for. `who` is for the log. */
export function connectToRedis(url: string, who: string) {
  const redis = createClient({
    url,
    // No request waits for a Redis that is away, and hardly for one that is stuck.
    disableOfflineQueue: true,
    commandOptions: { timeout: 250, rejectInFlight: true },
  });
  redis.on("error", (error) => console.error(`${who} can't reach Redis:`, error.message));
  const ready = redis.connect().then(
    () => {},
    () => {},
  );
  return { redis, ready };
}
