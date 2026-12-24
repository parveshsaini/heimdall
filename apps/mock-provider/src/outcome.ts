const names = ["ok", "hang", "drop", "drop-early", "drop-midway", "broken-json"] as const;

/** What to do with a request. A number is an error status, such as 500. */
export type Outcome = (typeof names)[number] | number;

/**
 * Reads the outcome a test asked for from the message text, such as `[mock 500]`.
 *
 * It is in the text because a gateway passes that on untouched, unlike an unknown header. A list
 * such as `[mock 500,ok some-id]` is used one request at a time, and its last outcome stays. The ID
 * keeps lists apart, so tests can share one provider.
 */
export function createOutcomeReader() {
  const requestsSeen = new Map<string, number>();

  return (text: string): Outcome => {
    const [marker, list] = text.match(/\[mock ([^\s\]]+)[^\]]*\]/) ?? [];
    if (!marker || !list) return "ok";

    const outcomes = list.split(",").map(parseOutcome);
    const seen = requestsSeen.get(marker) ?? 0;
    if (outcomes.length > 1) requestsSeen.set(marker, seen + 1);
    return outcomes[Math.min(seen, outcomes.length - 1)] ?? "ok";
  };
}

function parseOutcome(text: string): Outcome {
  if (/^[45]\d\d$/.test(text)) return Number(text);
  const name = names.find((name) => name === text);
  if (!name) throw new Error(`Unknown mock outcome: ${text}`);
  return name;
}
