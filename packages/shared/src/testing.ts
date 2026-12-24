import { randomBytes } from "node:crypto";
import { createClient } from "@redis/client";

/** The Redis in compose.yaml. */
export const testRedisUrl = "redis://127.0.0.1:6390";

/** Gives a test its own trace queue, and a connection to look inside. */
export async function createTestQueue() {
  const name = `test_${randomBytes(6).toString("hex")}`;
  const redis = createClient({ url: testRedisUrl, socket: { reconnectStrategy: false } });
  await redis.connect().catch((cause) => {
    throw new Error("Start Redis first, with: docker compose up -d --wait", { cause });
  });

  return {
    address: { url: testRedisUrl, name },
    redis,
    async drop() {
      await redis.del(name);
      await redis.close();
    },
  };
}
