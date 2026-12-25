import { randomUUID } from "node:crypto";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@redis/client";
import { testRedisUrl } from "@tomato/shared/testing";
import { afterAll, describe, expect, test, vi } from "vitest";
import { type Breakers, openBreakers } from "./breaker.ts";

// Long enough that a slow computer doesn't turn an open breaker into a half-open one.
const coolDown = 1000;
/** With a wide margin, because Docker's clock can run a good deal slower than the computer's. */
const untilHalfOpen = () => sleep(1.3 * coolDown);
const opened: Breakers[] = [];

/** One gateway's breakers. Two with the same name are two gateways that share a Redis. */
function gateway(name = `test_${randomUUID()}`, url = testRedisUrl) {
  const breakers = openBreakers({ url, name, coolDown });
  opened.push(breakers);
  return breakers;
}

afterAll(() => {
  for (const breakers of opened) breakers.close();
});

const a = ["a"];
const fails = { ok: false };
const works = { ok: true };

async function report(breakers: Breakers, outcomes: string, team = "team", provider = "a") {
  await breakers.ready;
  for (const outcome of outcomes) breakers.report(team, provider, outcome === "x" ? fails : works);
}

/** What a request would find: a provider to use as usual, one to test, or none. */
async function look(breakers: Breakers, team = "team", providers = a) {
  await breakers.ready;
  const { place, halfOpen } = await breakers.choose(team, providers);
  if (place === providers.length) return "open";
  return halfOpen ? `test ${providers[place]}` : `use ${providers[place]}`;
}

describe.concurrent("a breaker opens", () => {
  test("after five failures, and not before", async () => {
    const breakers = gateway();
    await report(breakers, "xxxx");
    expect(await look(breakers)).toBe("use a");
    await report(breakers, "x");
    expect(await look(breakers)).toBe("open");
  });

  test("only if at least half of the calls fail", async () => {
    const [mostlyFine, halfBroken] = [gateway(), gateway()];
    await report(mostlyFine, "oooooo" + "xxxxx");
    await report(halfBroken, "ooooo" + "xxxxx");

    expect(await look(mostlyFine)).toBe("use a");
    expect(await look(halfBroken)).toBe("open");
  });

  test("for every team and every gateway, but only for that provider", async () => {
    const name = `test_${randomUUID()}`;
    await report(gateway(name), "xxxxx");

    expect(await look(gateway(name), "another team", ["a", "b"])).toBe("use b");
  });

  test("not because of failures from long ago", async () => {
    const name = `test_${randomUUID()}`;
    const breakers = openBreakers({ url: testRedisUrl, name, coolDown, window: 1 });
    opened.push(breakers);
    await report(breakers, "xxxx");
    await sleep(1300);
    await report(breakers, "x");

    expect(await look(breakers)).toBe("use a");
  });

  test("not because of a failure now and then", async () => {
    const name = `test_${randomUUID()}`;
    const breakers = openBreakers({ url: testRedisUrl, name, coolDown, window: 1 });
    opened.push(breakers);
    for (let i = 0; i < 6; i++) {
      await report(breakers, "x");
      await sleep(600);
    }

    expect(await look(breakers)).toBe("use a");
  });
});

describe.concurrent("chaos", () => {
  test("opens the breaker of the team that asked for it, and nobody else's", async () => {
    const breakers = gateway();
    await breakers.ready;
    for (let i = 0; i < 5; i++) breakers.report("noisy", "a", { ok: false, chaos: true });

    expect(await look(breakers, "noisy")).toBe("open");
    expect(await look(breakers, "quiet")).toBe("use a");
  });

  test("doesn't bring everyone closer to the limit", async () => {
    const breakers = gateway();
    await breakers.ready;
    for (let i = 0; i < 50; i++) breakers.report("noisy", "a", { ok: false, chaos: true });
    await report(breakers, "xxxx");

    expect(await look(breakers, "quiet")).toBe("use a");
  });

  test("ends for that team with one good answer, and one real failure harms nobody else", async () => {
    const breakers = gateway();
    await breakers.ready;
    for (let i = 0; i < 5; i++) breakers.report("noisy", "a", { ok: false, chaos: true });
    await untilHalfOpen();
    expect(await look(breakers, "noisy")).toBe("test a");
    breakers.report("noisy", "a", { ok: false, halfOpen: true });
    expect(await look(breakers, "quiet")).toBe("use a");

    await untilHalfOpen();
    expect(await look(breakers, "noisy")).toBe("test a");
    breakers.report("noisy", "a", { ok: true, halfOpen: true });
    expect(await look(breakers, "noisy")).toBe("use a");
  });
});

describe.concurrent("after a while, a breaker is half-open", () => {
  test("and exactly one of fifty requests on two gateways tests the provider", async () => {
    const name = `test_${randomUUID()}`;
    const gateways = [gateway(name), gateway(name)];
    await Promise.all(gateways.map((breakers) => breakers.ready));
    await report(gateways[0] as Breakers, "xxxxx");
    await untilHalfOpen();
    const found = await Promise.all(
      Array.from({ length: 50 }, (_, i) => look(gateways[i % 2] as Breakers, `team ${i}`)),
    );

    expect(found.filter((what) => what === "test a")).toHaveLength(1);
    expect(found.filter((what) => what === "open")).toHaveLength(49);
  });

  test("and closes when the test succeeds, with a clean slate", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
    breakers.report("team", "a", { ok: true, halfOpen: true });
    expect(await look(breakers)).toBe("use a");
    await report(breakers, "xxxx");
    expect(await look(breakers)).toBe("use a");
  });

  test("and opens again when the test fails", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
    breakers.report("team", "a", { ok: false, halfOpen: true });
    expect(await look(breakers)).toBe("open");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
  });

  test("and waits its full time again after a test that took long to fail", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
    await sleep(0.7 * coolDown);
    breakers.report("team", "a", { ok: false, halfOpen: true });
    await sleep(0.7 * coolDown);
    expect(await look(breakers)).toBe("open");
  });

  test("and allows another test if the first is never heard of again", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
    expect(await look(breakers)).toBe("open");
    await untilHalfOpen();
    expect(await look(breakers)).toBe("test a");
  });

  test("but isn't closed by an answer that was already on its way", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx" + "o");

    expect(await look(breakers)).toBe("open");
  });

  test("and a provider further back isn't tested, because nobody would ask it", async () => {
    const breakers = gateway();
    await report(breakers, "xxxxx", "team", "b");
    await untilHalfOpen();

    expect(await look(breakers, "team", ["a", "b"])).toBe("use a");
    expect(await look(breakers, "team", ["b", "a"])).toBe("test b");
  });
});

test("everything about a provider that nobody uses any more is forgotten", async () => {
  const name = `test_${randomUUID()}`;
  const breakers = gateway(name);
  await report(breakers, "xxxxx", "team", "a");
  await report(breakers, "x", "team", "b");
  expect(await look(breakers, "team", ["a", "b"])).toBe("use b");
  const redis = createClient({ url: testRedisUrl });
  await redis.connect();
  const [broken, counted] = await Promise.all(
    [`${name}:all:a`, `${name}:all:b:calls`].map((key) => redis.ttl(key)),
  );
  await redis.close();

  expect(broken).toBeGreaterThan(500);
  expect(counted).toBeGreaterThan(20);
});

describe("without Redis", () => {
  test("every provider can be used, and nobody waits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createServer().listen(0, "127.0.0.1");
    await new Promise((ready) => server.once("listening", ready));
    const { port } = server.address() as AddressInfo;
    server.close();
    const breakers = gateway("test", `redis://127.0.0.1:${port}`);
    const startedAt = performance.now();
    for (let i = 0; i < 10; i++) breakers.report("team", "a", fails);

    expect(await breakers.choose("team", a)).toEqual({ place: 0, halfOpen: false });
    expect(performance.now() - startedAt).toBeLessThan(200);
  });

  test("a Redis that accepts connections but never answers costs a moment, not the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { port, freeze, close } = await freezableRedis();
    const breakers = gateway(undefined, `redis://127.0.0.1:${port}`);
    await breakers.ready;
    expect(await breakers.choose("team", a)).toEqual({ place: 0, halfOpen: false });
    freeze();
    const startedAt = performance.now();
    breakers.report("team", "a", fails);

    expect(await breakers.choose("team", a)).toEqual({ place: 0, halfOpen: false });
    expect(performance.now() - startedAt).toBeGreaterThan(150);
    expect(performance.now() - startedAt).toBeLessThan(2000);
    close();
  });
});

/** Stands before the real Redis, and can stop passing anything on. */
async function freezableRedis() {
  const { hostname, port } = new URL(testRedisUrl);
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    const onward = connect(Number(port), hostname);
    sockets.push(socket, onward);
    for (const one of [socket, onward]) one.on("error", () => {});
    socket.pipe(onward).pipe(socket);
  }).listen(0, "127.0.0.1");
  await new Promise((ready) => server.once("listening", ready));
  return {
    port: (server.address() as AddressInfo).port,
    freeze() {
      for (const socket of sockets) socket.unpipe().pause();
    },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
