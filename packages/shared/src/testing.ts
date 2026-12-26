import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { createClient } from "@redis/client";

/** The Redis in compose.yaml. */
export const testRedisUrl = "redis://127.0.0.1:6390";

/**
 * Gives a test its own trace queue, and a connection to look inside. Afterwards it deletes that, and
 * every other key that starts with its name.
 */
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
      for await (const keys of redis.scanIterator({ MATCH: `${name}*`, COUNT: 1000 })) {
        if (keys.length > 0) await redis.del(keys);
      }
      await redis.close();
    },
  };
}

/** Stands before the real Redis, so that a test can take it away and bring it back. */
export async function createRedisProxy() {
  const { hostname, port } = new URL(testRedisUrl);
  const sockets = new Set<Socket>();
  let server: Server;

  async function start(ownPort = 0) {
    server = createServer((caller) => {
      const redis = connect(Number(port), hostname);
      for (const socket of [caller, redis]) sockets.add(socket.on("error", () => {}));
      caller.pipe(redis).pipe(caller);
    });
    server.listen(ownPort, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }

  const ownPort = await start();
  return {
    url: `redis://127.0.0.1:${ownPort}`,
    /** Keeps every connection open, but passes nothing on any more. */
    freeze() {
      for (const socket of sockets) socket.unpipe().pause();
    },
    stop() {
      server.close();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    restart: () => start(ownPort),
  };
}
