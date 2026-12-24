/** Reads the data of each server-sent event. The network may cut the bytes anywhere. */
export async function* readEvents(body: ReadableStream<BufferSource>): AsyncGenerator<string> {
  let unfinished = "";
  for await (const text of body.pipeThrough(new TextDecoderStream())) {
    const events = (unfinished + text).split(/\r?\n\r?\n/);
    unfinished = events.pop() ?? "";
    for (const event of events) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart());
      // An event without data is a comment that keeps the connection open.
      if (data.length > 0) yield data.join("\n");
    }
  }
}
