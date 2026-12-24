import { expect, test } from "vitest";
import { readEvents } from "./events.ts";

async function read(...pieces: Uint8Array<ArrayBuffer>[]) {
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      controller.close();
    },
  });
  return Array.fromAsync(readEvents(body));
}

const bytes = (text: string) => new TextEncoder().encode(text);

test("finds the events wherever the network cut them", async () => {
  // Every letter arrives alone, and the emoji's four bytes are split as well.
  const all = bytes('data: {"a":"🍅 ₹5"}\n\ndata: [DONE]\n\n');

  expect(await read(...Array.from(all, (byte) => Uint8Array.of(byte)))).toEqual([
    '{"a":"🍅 ₹5"}',
    "[DONE]",
  ]);
});

test("finds several events in one piece", async () => {
  expect(await read(bytes("data: 1\n\ndata: 2\n\ndata: 3\n\n"))).toEqual(["1", "2", "3"]);
});

test("accepts Windows line endings, even when cut in the middle", async () => {
  expect(await read(bytes("data: 1\r\n\r"), bytes("\ndata: 2\r\n\r\n"))).toEqual(["1", "2"]);
});

test("skips comments and other fields", async () => {
  expect(await read(bytes(": keep-alive\n\nevent: delta\nid: 7\ndata:1\n\n"))).toEqual(["1"]);
});

test("ignores an event that never finished", async () => {
  expect(await read(bytes("data: 1\n\ndata: 2"))).toEqual(["1"]);
});
