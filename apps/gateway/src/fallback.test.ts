import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { askInLine } from "./fallback.ts";
import { type Chunk, join } from "./provider.ts";
import { createSpeeds } from "./routing.ts";
import type { Notes } from "./trace.ts";

const bothWays = [
  { way: "in one piece", stream: false },
  { way: "streamed", stream: true },
];

afterEach(() => vi.restoreAllMocks());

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
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    const name = new URL(String(url)).hostname;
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
      ...{ name, url: `http://${name}`, apiKey: "secret", model: `${name}-1` },
      format: "openai" as const,
      ...{ price: { input: 1, output: 1 }, quality: 1 },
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

type Settings = {
  stream: boolean;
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
  const options = {
    chaos: new Set(chaos),
    speeds: settings.speeds ?? createSpeeds(),
    caller: settings.caller ?? new AbortController().signal,
    timeLimits: { attempt, total },
    trace,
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
  return { text, model, error, trace, warnings, took: performance.now() - startedAt };
}

const outcomes = ({ attempts = [] }: Notes) =>
  attempts.map(({ provider, reason, error }) => `${provider} ${reason}: ${error ?? "ok"}`);

describe.each(bothWays)("$way", ({ stream }) => {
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
    const { text, model, trace } = await ask(setup, { stream });

    expect({ text, model }).toEqual({ text: "from b", model: "b-1" });
    expect(outcomes(trace)).toEqual(["a cheapest: a gave an empty answer", "b fallback: ok"]);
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

  test("a 400 gets a second opinion", async () => {
    const setup = setUp({ a: [400], b: [says("from b")] });
    const { text, trace } = await ask(setup, { stream });

    expect(text).toBe("from b");
    expect(outcomes(trace)[0]).toBe("a cheapest: refused the request");
  });

  test("two 400s are believed, and the caller gets the first", async () => {
    const setup = setUp({ a: [400], b: [400], c: [] });
    const { error } = await ask(setup, { stream });

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: "a says 400" });
    expect(setup.calls).toEqual(["a", "b"]);
  });

  test("a failure is no second opinion on a 400, so the one after it is asked", async () => {
    const setup = setUp({ a: [400], b: [429], c: [says("from c")] });

    expect((await ask(setup, { stream })).text).toBe("from c");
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

describe("an answer that breaks off", () => {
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
