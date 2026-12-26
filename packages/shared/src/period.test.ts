import { expect, test } from "vitest";
import { startOfDay, startOfMonth } from "./period.ts";

// Midnight in India is 18:30 of the day before in UTC.
test.each([
  ["the last moment of a month", "2026-12-31T18:29:59.999Z", "2026-11-30", "2026-12-30"],
  ["the first moment of the next", "2026-12-31T18:30:00.000Z", "2026-12-31", "2026-12-31"],
  [
    "a morning in India that is still yesterday in UTC",
    "2026-12-24T20:00Z",
    "2026-11-30",
    "2026-12-24",
  ],
  ["noon", "2026-12-25T06:30Z", "2026-11-30", "2026-12-24"],
  ["1 March after a leap day", "2028-02-29T19:00Z", "2028-02-29", "2028-02-29"],
])("%s", (_name, now, month, day) => {
  expect(startOfMonth(new Date(now))).toEqual(new Date(`${month}T18:30Z`));
  expect(startOfDay(new Date(now))).toEqual(new Date(`${day}T18:30Z`));
});
