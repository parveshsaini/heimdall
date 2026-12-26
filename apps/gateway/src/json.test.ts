import { describe, expect, test } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { readJsonCheck } from "./json.ts";

const checkFor = (schema: object) =>
  readJsonCheck(
    chatRequest.parse({
      model: "auto",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "x", schema } },
    }),
  );
/** What is wrong with an answer, or nothing. */
const problemOf = (schema: object, value: unknown) =>
  checkFor(schema)?.(JSON.stringify(value)).problem;

const item = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };

describe("a schema", () => {
  test.each<[string, object, unknown, unknown]>([
    [
      "from Zod, which names an older version",
      { $schema: "http://json-schema.org/draft-07/schema#", ...item },
      { name: "a" },
      {},
    ],
    [
      "from Pydantic, with its parts under $defs",
      {
        type: "object",
        properties: { items: { items: { $ref: "#/$defs/i" } } },
        $defs: { i: item },
      },
      { items: [{ name: "a" }] },
      { items: [{}] },
    ],
    [
      "that refers to itself",
      { type: "object", properties: { next: { $ref: "#" }, n: { type: "integer" } } },
      { next: { next: { n: 1 } } },
      { next: { next: { n: "1" } } },
    ],
    ["with words that we don't know", { type: "string", example: "x", nullable: true }, "a", 1],
    ["for a list", { type: "array", items: { type: "integer" }, minItems: 1 }, [1], []],
    ["that allows null", { type: ["string", "null"] }, null, 1],
  ])("%s", (_name, schema, good, bad) => {
    expect(problemOf(schema, good)).toBeUndefined();
    expect(problemOf(schema, bad)).toMatch(/must/);
  });

  test("may have the same ID as another", () => {
    expect(problemOf({ $id: "https://example.com/a", type: "string" }, "a")).toBeUndefined();
    expect(problemOf({ $id: "https://example.com/a", type: "integer" }, "a")).toMatch(/integer/);
  });

  test("can't put its check off until later, where nobody waits for it to fail", () => {
    expect(problemOf({ $async: true, ...item }, { name: "a" })).toBeUndefined();
    expect(problemOf({ $async: true, ...item }, {})).toMatch(/must have required property/);
    expect(() => checkFor({ items: { $async: true, ...item } })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  test("that wants an email address accepts our label for one", () => {
    // The model never saw the real one.
    expect(problemOf({ type: "string", format: "email" }, "[EMAIL]")).toBeUndefined();
  });

  test.each<[string, object]>([
    ["has a type that doesn't exist", { type: "banana" }],
    // An easy mistake. The library by itself would accept any answer.
    ["names a type where a schema belongs", { properties: { a: "string" } }],
    ["refers to a part that isn't there", { $ref: "#/$defs/missing" }],
    ["refers to another server", { $ref: "https://example.com/schema.json" }],
    ["has a broken pattern", { type: "string", pattern: "(" }],
  ])("is refused if it %s", (_name, schema) => {
    expect(() => checkFor(schema)).toThrow(
      expect.objectContaining({ status: 400, param: "response_format.json_schema.schema" }),
    );
  });
});

describe("nobody can keep us busy with", () => {
  /** Runs it, and expects a 400 before anyone else would notice that we were away. */
  function expectRefused(act: () => unknown) {
    const start = performance.now();
    expect(act).toThrow(
      expect.objectContaining({ status: 400, message: expect.stringContaining("too long") }),
    );
    expect(performance.now() - start).toBeLessThan(3000);
  }

  test("a pattern that takes forever", () => {
    const check = checkFor({ type: "string", pattern: "^(a+)+$" });

    expectRefused(() => check?.(JSON.stringify(`${"a".repeat(50)}!`)));
    expect(check?.('"aaa"').problem).toBeUndefined();
  });

  test("a schema that is far too large", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 50_000 }, (_, i) => [`p${i}`, { enum: ["a", "b"] }]),
    );
    expectRefused(() => checkFor({ type: "object", properties }));
  });

  test("a schema that is far too deep, or goes round in circles", () => {
    let deep: object = { type: "string" };
    for (let i = 0; i < 5000; i++) deep = { type: "object", properties: { a: deep } };

    expectRefused(() => checkFor(deep));
    expectRefused(() => checkFor({ $ref: "#" })?.("{}"));
  });

  test("an answer that is mostly spaces", () => {
    const check = checkFor({ type: "object" });
    const start = performance.now();

    expect(check?.(`\`\`\`json${" \n".repeat(1_000_000)}x`).problem).toBeDefined();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

test("only the first problems are named", () => {
  const properties = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`p${i}`, false]));
  const value = Object.fromEntries(Object.keys(properties).map((name) => [name, 1]));

  expect(problemOf({ type: "object", properties }, value)?.split("; ")).toHaveLength(10);
});
