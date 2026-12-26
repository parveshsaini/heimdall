import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { Breakers } from "./breaker.ts";
import { chatRequest } from "./chat-request.ts";
import { type Meter, newMeter } from "./cost.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { askInLine } from "./fallback.ts";
import { type Chunk, join } from "./provider.ts";
import { createSpeeds } from "./routing.ts";
import type { Notes } from "./trace.ts";

const bothWays = [
  { way: "in one piece", stream: false },
  { way: "streamed", stream: true },
];

/** What each test's providers do, by the test's own part of their addresses. */
const scripts: ((name: string, options?: RequestInit) => Response)[] = [];

// Most of these tests wait for a time limit, so they run side by side.
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    const [name = "", id] = new URL(String(url)).hostname.split(".");
    const answer = scripts[Number(id)];
    if (!answer) throw new Error(`No test asked for ${url}`);
    return answer(name, options);
  });
});
afterAll(() => vi.restoreAllMocks());

/** A piece of a stream, the milliseconds until the next one, or a lost connection. */
type Step = string | number | "lost";
/** What a provider does with a request: an error status, or a stream. */
type Reaction = number | Step[];

const piece = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const opening = piece({ role: "assistant", content: "" });
const end = piece({}, "stop");
const forever = 60_000;

const says = (text: string) => [opening, piece({ content: text }), end];
const saysNothing = [opening, end];
const refused = ["refused"] as Reaction;

/** Puts providers in line. Each reacts to its first request, its second and so on. */
function setUp(script: Record<string, Reaction[]>) {
  const calls: string[] = [];
  const id = scripts.length;
  scripts.push((name, options) => {
    const reaction = script[name]?.[calls.filter((call) => call === name).length];
    calls.push(name);
    if (reaction === undefined) throw new Error(`Nobody expected this request to ${name}`);
    if (reaction === refused) throw new TypeError("fetch failed");
    if (typeof reaction === "number") {
      const error = { message: `${name} says ${reaction}`, code: null };
      return new Response(JSON.stringify({ error }), { status: reaction });
    }
    return new Response(play(reaction, options?.signal as AbortSignal));
  });
  const line = Object.keys(script).map((name, place) => ({
    provider: {
      ...{ name, url: `http://${name}.${id}.test`, apiKey: "secret", model: `${name}-1` },
      ...{ format: "openai" as const, price: { input: 1, output: 1 }, quality: 1 },
    },
    reason: place > 0 ? "fallback" : "cheapest",
  }));
  return { line, calls };
}

function play(steps: Step[], signal: AbortSignal) {
  return new ReadableStream({
    async start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason));
      try {
        for (const step of steps) {
          if (typeof step === "number") await sleep(step, undefined, { signal });
          else if (step === "lost") {
            // An error throws away what nobody has read yet.
            await sleep(20);
            return controller.error(new TypeError("terminated"));
          } else controller.enqueue(new TextEncoder().encode(step));
        }
        controller.close();
      } catch {
        // The gateway hung up.
      }
    },
  });
}

/** Breakers in a state that a test chooses. They don't change by themselves. */
function fakeBreakers({ open = [], halfOpen = [] }: { open?: string[]; halfOpen?: string[] }) {
  const reports: string[] = [];
  const breakers: Pick<Breakers, "choose" | "report"> = {
    async choose(_team, names) {
      const place = names.findIndex((name) => !open.includes(name));
      if (place < 0) return { place: names.length, halfOpen: false };
      return { place, halfOpen: halfOpen.includes(names[place] ?? "") };
    },
    report(team, name, { ok, chaos, halfOpen }) {
      const how = `${chaos ? " by chaos" : ""}${halfOpen ? " as a test" : ""}`;
      reports.push(`${team}: ${name} ${ok ? "works" : "fails"}${how}`);
    },
  };
  return { breakers, reports };
}

type Settings = {
  stream: boolean;
  breakers?: Pick<Breakers, "choose" | "report">;
  chaos?: string[];
  attempt?: number;
  total?: number;
  caller?: AbortSignal;
  speeds?: ReturnType<typeof createSpeeds>;
};

/** Asks, and collects everything a caller would see. */
async function ask({ line }: ReturnType<typeof setUp>, settings: Settings) {
  const { stream, chaos = [], attempt = 1000, total = 5000 } = settings;
  const trace: Notes = {};
  const warnings: unknown[] = [];
  const meters: Meter[] = [];
  const options = {
    chaos: new Set(chaos),
    speeds: settings.speeds ?? createSpeeds(),
    breakers: settings.breakers ?? fakeBreakers({}).breakers,
    teamId: "team",
    caller: settings.caller ?? new AbortController().signal,
    timeLimits: { attempt, total },
    trace,
    measure() {
      const meter = newMeter();
      meters.push(meter);
      return meter;
    },
    log: { warn: (error: unknown) => warnings.push(error) } as unknown as FastifyBaseLogger,
  };
  const request = chatRequest.parse({ model: "x", messages: [{ role: "user", content: "hi" }] });
  const startedAt = performance.now();
  let text = "";
  let model: string | undefined;
  let error: unknown;
  try {
    if (stream) {
      const reply = await askInLine(
        line,
        request,
        (chunks: AsyncIterable<Chunk>) => chunks,
        options,
      );
      model = reply.model;
      for await (const { choices } of reply.answer) text += choices[0]?.delta.content ?? "";
    } else {
      const reply = await askInLine(line, request, join, options);
      model = reply.model;
      text = reply.answer.choices[0]?.message.content ?? "";
    }
  } catch (cause) {
    error = cause;
  }
  /** Which attempts we have to pay for. */
  const paid = meters.map(({ accepted }) => accepted);
  return { text, model, error, trace, warnings, paid, took: performance.now() - startedAt };
}

const outcomes = ({ attempts = [] }: Notes) =>
  attempts.map(({ provider, reason, error }) => `${provider} ${reason}: ${error ?? "ok"}`);

describe.concurrent.each(bothWays)("$way", ({ stream }) => {
  test("the first in line answers, and nobody else is asked", async () => {
    const setup = setUp({ a: [says("from a")], b: [] });
    const { text, model, trace } = await ask(setup, { stream });

    expect({ text, model, calls: setup.calls }).toEqual({
      text: "from a",
      model: "a-1",
      calls: ["a"],
    });
    expect(trace).toMatchObject({ provider: "a", model: "a-1" });
    expect(outcomes(trace)).toEqual(["a cheapest: ok"]);
  });

  // A 401 or 404 is about our key or our model, so asking again won't help.
  test.each([401, 403, 404, 429])("a %i goes to the next at once", async (status) => {
    const setup = setUp({ a: [status], b: [says("from b")] });
    const { text, model, trace, warnings } = await ask(setup, { stream });

    expect({ text, model, calls: setup.calls }).toEqual({
      text: "from b",
      model: "b-1",
      calls: ["a", "b"],
    });
    expect(trace).toMatchObject({ provider: "b", model: "b-1" });
    expect(outcomes(trace)).toEqual([
      `a cheapest: a answered with status ${status}`,
      "b fallback: ok",
    ]);
    expect(String(warnings)).toContain(`a answered with status ${status}`);
  });

  test.each<[string, Reaction]>([
    ["a 500", 500],
    ["a 503", 503],
    ["a refused connection", refused],
    ["a lost connection", ["lost"]],
    ["a connection lost after an empty piece", [opening, "lost"]],
    ["an end without a word", []],
  ])("%s gets one more try, and then the next", async (_name, reaction) => {
    const setup = setUp({ a: [reaction, reaction], b: [says("from b")] });
    const { text, trace, took } = await ask(setup, { stream });

    expect({ text, calls: setup.calls }).toEqual({ text: "from b", calls: ["a", "a", "b"] });
    expect(trace.attempts?.map(({ reason }) => reason)).toEqual(["cheapest", "retry", "fallback"]);
    // The pause before the second try.
    expect(took).toBeGreaterThan(190);
  });

  test("a brief fault is over at the second try", async () => {
    const setup = setUp({ a: [500, says("from a")], b: [] });
    const { text, trace } = await ask(setup, { stream });

    expect({ text, calls: setup.calls }).toEqual({ text: "from a", calls: ["a", "a"] });
    expect(outcomes(trace)).toEqual(["a cheapest: a answered with status 500", "a retry: ok"]);
  });

  test.each<[string, Step[]]>([
    ["nothing", [forever]],
    ["only an empty piece", [opening, forever]],
    ["empty pieces without end", Array(50).fill([opening, 20]).flat()],
  ])("a provider that sends %s is replaced in time, without a second try", async (_name, steps) => {
    const setup = setUp({ a: [steps], b: [says("from b")] });
    const { text, trace, took } = await ask(setup, { stream, attempt: 200 });

    expect({ text, calls: setup.calls }).toEqual({ text: "from b", calls: ["a", "b"] });
    expect(took).toBeGreaterThan(190);
    expect(took).toBeLessThan(3000);
    expect(outcomes(trace)[0]).toBe("a cheapest: a took too long");
  });

  test("the last in line may use all the time that is left", async () => {
    const setup = setUp({ a: [[forever]], b: [[300, ...says("from b")]] });

    expect((await ask(setup, { stream, attempt: 100, total: 2000 })).text).toBe("from b");
  });

  test("all tries together stay within the limit", async () => {
    const setup = setUp({ a: [[forever]], b: [[forever]], c: [says("too late")] });
    const { error, took } = await ask(setup, { stream, attempt: 1000, total: 1200 });

    expect(error).toBeInstanceOf(ProviderError);
    expect(setup.calls).toEqual(["a", "b"]);
    // Two full attempts would take 2000.
    expect(took).toBeLessThan(1900);
  });

  test("an answer may take longer than the limit while it keeps coming", async () => {
    const steps = Array.from({ length: 8 }, (_, i) => [piece({ content: `${i}` }), 100]).flat();
    const setup = setUp({ a: [[...steps, end]] });

    expect((await ask(setup, { stream, attempt: 300, total: 400 })).text).toBe("01234567");
  });

  test("an answer that has begun may pause for longer than it had to begin", async () => {
    const setup = setUp({ a: [[piece({ content: "one " }), 600, piece({ content: "two" }), end]] });

    expect(
      (await ask({ ...setup, line: [...setup.line, ...setup.line] }, { stream, attempt: 200 }))
        .text,
    ).toBe("one two");
  });

  test("an empty answer gets a second opinion", async () => {
    const setup = setUp({ a: [saysNothing], b: [says("from b")] });
    const { text, model, trace, paid } = await ask(setup, { stream });

    expect({ text, model }).toEqual({ text: "from b", model: "b-1" });
    expect(outcomes(trace)).toEqual(["a cheapest: a gave an empty answer", "b fallback: ok"]);
    expect(paid).toEqual([true, true]);
  });

  test("two empty answers are believed, because some prompts really want nothing", async () => {
    const setup = setUp({ a: [saysNothing], b: [saysNothing], c: [] });
    const { text, model, error, trace } = await ask(setup, { stream });

    expect({ text, model, error }).toEqual({ text: "", model: "a-1", error: undefined });
    expect(setup.calls).toEqual(["a", "b"]);
    expect(trace).toMatchObject({ provider: "a", model: "a-1" });
  });

  test.each<[string, Reaction]>([
    ["fails", 429],
    ["refuses", 400],
  ])("an empty answer is passed on if the next %s", async (_name, reaction) => {
    const setup = setUp({ a: [saysNothing], b: [reaction] });

    expect(await ask(setup, { stream })).toMatchObject({
      text: "",
      model: "a-1",
      error: undefined,
      trace: { provider: "a", model: "a-1" },
    });
  });

  test.each(["length", "content_filter"])(
    "an answer without text that ended with %s is no empty answer",
    async (reason) => {
      const setup = setUp({ a: [[opening, piece({}, reason)]], b: [] });

      expect(await ask(setup, { stream })).toMatchObject({ model: "a-1", error: undefined });
      expect(setup.calls).toEqual(["a"]);
    },
  );

  // Each provider refuses other things. A 400 costs nothing, so it is worth asking them all.
  test("a 400 is believed only once everyone says so", async () => {
    const setup = setUp({ a: [400], b: [400], c: [says("from c")] });
    const { text, trace, paid } = await ask(setup, { stream });

    expect(text).toBe("from c");
    expect(paid).toEqual([false, false, true]);
    expect(outcomes(trace)).toEqual([
      "a cheapest: refused the request",
      "b fallback: refused the request",
      "c fallback: ok",
    ]);
  });

  test("when everyone says 400, the caller gets the first", async () => {
    const setup = setUp({ a: [400], b: [400], c: [400] });
    const { error } = await ask(setup, { stream });

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: "a says 400" });
    expect(setup.calls).toEqual(["a", "b", "c"]);
  });

  test("a 400 counts more than a failure", async () => {
    const setup = setUp({ a: [400], b: [429] });

    expect((await ask(setup, { stream })).error).toMatchObject({ status: 400 });
  });

  test("a provider that the caller fails isn't called, and leaves no mark", async () => {
    const setup = setUp({ a: [], b: [says("from b")] });
    const speeds = createSpeeds();
    const { text, trace, warnings } = await ask(setup, { stream, chaos: ["a"], speeds });

    expect({ text, calls: setup.calls, warnings }).toEqual({
      text: "from b",
      calls: ["b"],
      warnings: [],
    });
    expect(speeds.of("a-1")).toBe(0);
    expect(outcomes(trace)[0]).toBe("a cheapest: a fails because of the chaos header");
  });

  test("when the caller fails everyone, there is an error", async () => {
    const setup = setUp({ a: [], b: [] });
    const { error, trace } = await ask(setup, { stream, chaos: ["a", "b"] });

    expect(error).toBeInstanceOf(ProviderError);
    expect(trace.attempts).toHaveLength(2);
  });

  test("when the caller leaves, nobody else is asked", async () => {
    const setup = setUp({ a: [[forever]], b: [] });
    const leave = new AbortController();
    const asked = ask(setup, { stream, caller: leave.signal });
    await sleep(50);
    leave.abort();
    const { error, warnings, trace } = await asked;

    expect(error).toMatchObject({ status: 499 });
    expect(outcomes(trace)).toEqual(["a cheapest: the caller left"]);
    expect({ calls: setup.calls, warnings }).toEqual({ calls: ["a"], warnings: [] });
  });

  test("how long an answer took to begin is remembered, and a failure counts as slow", async () => {
    const setup = setUp({ a: [429], b: [[100, piece({ content: "b" }), 700, end]] });
    const speeds = createSpeeds();
    await ask(setup, { stream, speeds });

    expect(speeds.of("a-1")).toBe(1000);
    expect(speeds.of("b-1")).toBeGreaterThan(90);
    expect(speeds.of("b-1")).toBeLessThan(700);
  });
});

describe.concurrent.each(bothWays)("circuit breakers, $way", ({ stream }) => {
  test("a provider whose breaker is open isn't called, and the trace says so", async () => {
    const setup = setUp({ a: [], b: [says("from b")] });
    const { breakers } = fakeBreakers({ open: ["a"] });
    const { text, trace, took } = await ask(setup, { stream, breakers });

    expect({ text, calls: setup.calls }).toEqual({ text: "from b", calls: ["b"] });
    expect(outcomes(trace)).toEqual(["a cheapest: its circuit breaker is open", "b fallback: ok"]);
    expect(took).toBeLessThan(1000);
  });

  test("open breakers never fail a request: they are asked when nobody else is left", async () => {
    const setup = setUp({ a: [429], b: [says("from b")], c: [429] });
    const { breakers, reports } = fakeBreakers({ open: ["a", "b"] });
    const { text, trace } = await ask(setup, { stream, breakers });

    expect({ text, calls: setup.calls }).toEqual({ text: "from b", calls: ["c", "a", "b"] });
    expect(outcomes(trace)).toEqual([
      "a cheapest: its circuit breaker is open",
      "b fallback: its circuit breaker is open",
      "c fallback: c answered with status 429",
      "a last resort: a answered with status 429",
      "b last resort: ok",
    ]);
    // It answered, so its breaker can close.
    expect(reports.at(-1)).toBe("team: b works as a test");
  });

  test("with every breaker open, the usual one is asked first", async () => {
    const setup = setUp({ a: [says("from a")], b: [] });
    const { breakers } = fakeBreakers({ open: ["a", "b"] });

    expect(await ask(setup, { stream, breakers })).toMatchObject({ text: "from a", model: "a-1" });
  });

  test("when everyone fails with every breaker open, it ends, with one try each", async () => {
    const setup = setUp({ a: [500], b: [500] });
    const { breakers } = fakeBreakers({ open: ["a", "b"] });
    const { error } = await ask(setup, { stream, breakers });

    expect(error).toBeInstanceOf(ProviderError);
    expect(setup.calls).toEqual(["a", "b"]);
  });

  test("a half-open one is tested with this request, and the trace says so", async () => {
    const setup = setUp({ a: [says("from a")], b: [] });
    const { breakers, reports } = fakeBreakers({ halfOpen: ["a"] });
    const { trace } = await ask(setup, { stream, breakers });

    expect(outcomes(trace)).toEqual(["a half-open: ok"]);
    expect(reports).toEqual(["team: a works as a test"]);
  });

  test("a test that fails isn't repeated", async () => {
    const setup = setUp({ a: [500], b: [says("from b")] });
    const { breakers, reports } = fakeBreakers({ halfOpen: ["a"] });
    const { text, took } = await ask(setup, { stream, breakers });

    expect({ text, calls: setup.calls }).toEqual({ text: "from b", calls: ["a", "b"] });
    expect(reports).toEqual(["team: a fails as a test", "team: b works"]);
    expect(took).toBeLessThan(1000);
  });

  test("the last one with a closed breaker may use all the time that is left", async () => {
    const setup = setUp({ a: [], b: [[300, ...says("from b")]] });
    const { breakers } = fakeBreakers({ open: ["a"] });

    expect((await ask(setup, { stream, breakers, attempt: 100, total: 2000 })).text).toBe("from b");
  });

  test.each<[string, Reaction[], string[]]>([
    ["a 5xx, and the second try", [500, 500], ["fails", "fails"]],
    ["a 429", [429], ["fails"]],
    ["a wrong key", [401], ["fails"]],
    // The request may be wrong, but the provider works.
    ["a 400", [400], ["works"]],
    ["an empty answer", [saysNothing], ["works"]],
    ["an answer cut off by the token limit", [[piece({}, "length")]], ["works"]],
    ["an answer", [says("from a")], ["works"]],
  ])("hear about %s", async (_name, reactions, expected) => {
    const setup = setUp({ a: reactions, b: [says("from b")] });
    const { breakers, reports } = fakeBreakers({});
    await ask(setup, { stream, breakers });

    const aboutA = reports.filter((report) => report.startsWith("team: a"));
    expect(aboutA).toEqual(expected.map((what) => `team: a ${what}`));
  });

  test("hear that an answer broke off, although it began well", async () => {
    const half = [opening, piece({ content: "half of a" }), "lost"];
    const setup = setUp({ a: [half, half], b: [says("all of b")] });
    const { breakers, reports } = fakeBreakers({});
    await ask(setup, { stream, breakers });

    expect(reports.slice(0, 2)).toEqual(["team: a works", "team: a fails"]);
  });

  test("hear about chaos as such", async () => {
    const setup = setUp({ a: [], b: [says("from b")] });
    const { breakers, reports } = fakeBreakers({});
    await ask(setup, { stream, breakers, chaos: ["a"] });

    expect(reports).toEqual(["team: a fails by chaos", "team: b works"]);
  });

  test("hear nothing when the caller leaves", async () => {
    const setup = setUp({ a: [[forever]], b: [] });
    const { breakers, reports } = fakeBreakers({});
    const leave = new AbortController();
    const asked = ask(setup, { stream, breakers, caller: leave.signal });
    await sleep(50);
    leave.abort();
    await asked;

    expect(reports).toEqual([]);
  });
});

describe.concurrent("an answer that breaks off", () => {
  const half = [opening, piece({ content: "half of a" }), "lost"];

  test("in the middle of a stream is an error, and nobody continues it", async () => {
    const setup = setUp({ a: [half], b: [] });
    const { text, error } = await ask(setup, { stream: true });

    expect(text).toBe("half of a");
    expect(error).toBeInstanceOf(ProviderError);
    expect(setup.calls).toEqual(["a"]);
  });

  test("is replaced as a whole if the caller has seen nothing of it", async () => {
    const setup = setUp({ a: [half, half], b: [says("all of b")] });

    expect(await ask(setup, { stream: false })).toMatchObject({ text: "all of b", model: "b-1" });
  });
});
