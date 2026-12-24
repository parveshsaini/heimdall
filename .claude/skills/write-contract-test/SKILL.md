---
name: write-contract-test
description: How to write a test in tests/contract that works against any URL, whether a laptop, production, OpenAI's own API or the fake LLM. Use it when adding or changing behaviour that a caller of the API can see, or when a contract test is flaky or passes without proving anything.
---

# Write a contract test

A contract test knows only a URL. It can't see our code, database or logs, so it proves what a real caller gets.

```sh
pnpm contract http://localhost:3000           # every area, with a score for each
pnpm contract http://localhost:3000 limits    # one area
pnpm contract local                           # this repo, with the fake LLM. Add areas here too
pnpm contract real gateway                    # this repo with OpenAI. Costs money
pnpm contract real gateway --model gemini-3.5-flash-lite                       # and with Gemini
pnpm contract fake                            # compatibility tests against the fake LLM
pnpm contract openai                          # the same tests against OpenAI's API. Costs money
```

## Where it goes

One `<area>.contract.ts` file per area. The file name is the name in the score.

`gateway.contract.ts` is special: it must also pass against OpenAI. If OpenAI fails a test there, the test is wrong. Behaviour that only our gateway has goes in another file, or under `describe.skipIf(ownKey)`.

## Rules

- **Start with `createTeam()`** in every test. Limits, spend and saved answers belong to a team, so nothing leaks between tests. They run in random order.
- **Send requests with `ask()`** when they must succeed. It checks the whole shape of the reply, streamed or not. Use `chat()` with `expectError()` when they must fail.
- **Use `codeWord()`** when the answer matters. Ask the model to repeat a made-up word and look for it. Never compare whole sentences, because a real model words things differently each time. Inside other text, make the word a name: "a bapuki storm" comes back as "stormy", but the station "Bapuki" stays.
- **Try it on both real providers,** more than once. A test that fails now and then would undo a good release.
- **Test both ways** with `bothWays`, since plain and streamed replies take different paths.
- **Keep it cheap.** Production runs use paid models, so ask for short answers.

## Prove that it can fail

A test that expects something to be absent also passes when the request did nothing. So first prove that it did something:

| To show that | Also check that |
|---|---|
| A phone number isn't in the reply | The code word beside it is |
| Every provider can fail | The list of providers isn't empty |
| A failing provider is replaced | Another model answered |

Then break the behaviour on purpose and confirm that this test goes red. If it stays green, it isn't testing what its name says.

## What it can't cover

Some failures can't be caused from outside, such as a provider dying halfway through an answer. Test those beside the code, with the fake LLM in `apps/mock-provider`. A marker in the message text picks what goes wrong: `[mock drop-midway]`, or `[mock 500,ok some-id]` for one failure and then a success. `outcome.ts` there lists them all.
