import { describe, expect, test } from "vitest";
import { ask, createTeam, system, user } from "./client.ts";

// Nothing in the API says whether an answer was saved. But a model never writes the same poem
// twice, so an identical reply must be a saved one.
const poem = "Write a four-line poem about mangoes in the rain.";

describe("the same answer is served again", () => {
  test("for the same question", async () => {
    const key = await createTeam();

    expect((await ask(key, poem)).text).toBe((await ask(key, poem)).text);
  });

  test("for the same question in other words", async () => {
    const key = await createTeam();
    const first = await ask(key, "In one sentence: how do I cancel my order?");
    const second = await ask(key, "In one sentence: what's the way to cancel my order?");

    expect(second.text).toBe(first.text);
  });

  test("as a stream, if the caller wants one", async () => {
    const key = await createTeam();
    const first = await ask(key, poem);
    const second = await ask(key, { messages: [user(poem)], stream: true });

    expect(second.text).toBe(first.text);
  });
});

test("another team never gets the saved answer", async () => {
  const first = await ask(await createTeam(), poem);
  const second = await ask(await createTeam(), poem);

  expect(second.text).not.toBe(first.text);
});

const longStory = "The rider was late and the food was cold when it arrived. ".repeat(60);

// Each pair is close in meaning but needs a different answer. The model repeats the question,
// so the reply shows which question it was written for.
test.each([
  ["What is the status of order TOM-1042?", "What is the status of order TOM-1043?"],
  ["Can I cancel after dispatch?", "Can I cancel before dispatch?"],
  ["Is this dish vegetarian?", "Is this dish not vegetarian?"],
  ["What are the refund rules for Gold members?", "What are the refund rules for Silver members?"],
  ["Do you deliver in Mumbai?", "Do you deliver in Delhi?"],
  ["Is a refund of ₹500 allowed?", "Is a refund of ₹5000 allowed?"],
  ["Are you open on 25 December?", "Are you open on 26 December?"],
  [`${longStory} Can I get a refund?`, `${longStory} Can I get a new rider?`],
])("doesn't confuse close questions: %#", async (first, second) => {
  const key = await createTeam();
  for (const question of [first, second]) {
    const lastSentence = question.replace(longStory, "").trim();
    const { text } = await ask(key, {
      messages: [
        user(`${question}\n\nStart your reply by repeating my last question word for word.`),
      ],
      max_completion_tokens: 1500,
    });
    expect(text.toLowerCase()).toContain(lastSentence.toLowerCase());
  }
});

test("a different system prompt gets its own answer", async () => {
  const key = await createTeam();
  for (const ending of ["namaste", "dhanyavaad"]) {
    const { text } = await ask(key, {
      messages: [system(`End every reply with the word "${ending}".`), user("Do you deliver?")],
    });
    expect(text.toLowerCase()).toContain(ending);
  }
});

test("a different conversation gets its own answer", async () => {
  const key = await createTeam();
  for (const dish of ["biryani", "dosa"]) {
    const { text } = await ask(key, {
      messages: [
        user(`I ordered ${dish}.`),
        { role: "assistant", content: "Noted." },
        user("What did I order?"),
      ],
    });
    expect(text.toLowerCase()).toContain(dish);
  }
});

test("customers don't look alike once their phone numbers are redacted", async () => {
  const key = await createTeam();
  const poemFor = (phone: string) =>
    ask(key, `Write a four-line poem for the customer whose phone number is ${phone}.`);

  expect((await poemFor("98765 43210")).text).not.toBe((await poemFor("91234 56789")).text);
});
