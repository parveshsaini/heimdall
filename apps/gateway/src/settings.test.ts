import { expect, test } from "vitest";
import { readMoneySettings } from "./settings.ts";

test("without settings, a dollar is 93 rupees and the cap is 5 dollars", () => {
  expect(readMoneySettings({})).toEqual({ usdToInr: 93, dailyCapMicroInr: 465_000_000 });
});

test("the cap follows the rate, and can be zero", () => {
  expect(readMoneySettings({ USD_TO_INR: "90.5", EVAL_DAILY_CAP_USD: "2" })).toEqual({
    usdToInr: 90.5,
    dailyCapMicroInr: 181_000_000,
  });
  expect(readMoneySettings({ EVAL_DAILY_CAP_USD: "0" }).dailyCapMicroInr).toBe(0);
});

test.each([
  ["USD_TO_INR", ""],
  ["USD_TO_INR", "0"],
  ["USD_TO_INR", "ninety"],
  ["EVAL_DAILY_CAP_USD", ""],
  ["EVAL_DAILY_CAP_USD", "-1"],
  ["EVAL_DAILY_CAP_USD", "₹465"],
])("refuses to start with %s=%s", (name, value) => {
  expect(() => readMoneySettings({ [name]: value })).toThrow(name);
});
