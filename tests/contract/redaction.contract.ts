import { describe, expect, test } from "vitest";
import { ask, codeWord, createTeam, system, user } from "./client.ts";

describe("personal data never reaches the model", () => {
  // All made up. The first Aadhaar number has a wrong check digit, as invented ones usually do.
  test.each([
    {
      type: "phone",
      values: ["9876543210", "98765 43210", "+91 98765 43210", "+919876543210", "098765-43210"],
    },
    { type: "email", values: ["asha@example.com", "asha.rao+food@mail.example.co.in"] },
    { type: "Aadhaar", values: ["1234 5678 9012", "234567890123", "2345-6789-0123"] },
    { type: "PAN", values: ["ABCPE1234F", "abcpe1234f"] },
  ])("$type", async ({ values }) => {
    const key = await createTeam();
    for (const value of values) {
      const word = codeWord();
      const { text } = await ask(key, `Repeat this text exactly: ${word} contact ${value} today`);

      // The word proves that the message arrived, so a missing number isn't an accident.
      expect(text.toLowerCase()).toContain(word);
      expectAbsent(text, value);
    }
  });

  const phone = "98765 43210";
  const details = (word: string) => `Customer nickname: ${word}. Customer phone: ${phone}.`;
  const question = user("What are the customer's nickname and phone number?");
  const lookup = (args: string) => ({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: args } }],
  });

  test.each([
    { place: "the system prompt", before: (word: string) => [system(details(word))] },
    {
      place: "an earlier message",
      before: (word: string) => [user(details(word)), { role: "assistant", content: "Noted." }],
    },
    {
      place: "an earlier answer",
      before: (word: string) => [user("Look it up"), { role: "assistant", content: details(word) }],
    },
    {
      place: "a message part",
      before: (word: string) => [user([{ type: "text", text: details(word) }])],
    },
    {
      place: "a tool's result",
      before: (word: string) => [
        user("Look it up"),
        lookup("{}"),
        { role: "tool", tool_call_id: "call_1", content: details(word) },
      ],
    },
    {
      place: "a tool's arguments, as a JSON number",
      before: (word: string) => [
        user("Look it up"),
        lookup('{"phone":9876543210}'),
        { role: "tool", tool_call_id: "call_1", content: `Customer nickname: ${word}` },
      ],
    },
  ])("in $place", async ({ before }) => {
    const word = codeWord();
    const { text } = await ask(await createTeam(), { messages: [...before(word), question] });

    expect(text.toLowerCase()).toContain(word);
    expectAbsent(text, phone);
  });

  test("in a streamed answer", async () => {
    const word = codeWord();
    const { text } = await ask(await createTeam(), {
      messages: [user(`Repeat this text exactly: ${word} contact ${phone} today`)],
      stream: true,
    });

    expect(text.toLowerCase()).toContain(word);
    expectAbsent(text, phone);
  });
});

test.each(["TOM-1042", "₹1499.50", "24-12-2026", "1766553600", "560001"])(
  "%s isn't mistaken for personal data",
  async (value) => {
    const { text } = await ask(await createTeam(), `Repeat this text exactly: ${value}`);

    expect(text).toContain(value);
  },
);

/** Ignores spaces, dashes and case, since a model may lay the same number out differently. */
function expectAbsent(text: string, value: string) {
  const plain = (s: string) => s.toLowerCase().replace(/[\s-]/g, "");
  // The last ten characters, so that a number without its +91 still counts as a leak.
  expect(plain(text)).not.toContain(plain(value).slice(-10));
}
