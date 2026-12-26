import { describe, expect, test } from "vitest";
import { redactAll, redactText } from "./redact.ts";

// Every number and address here is made up.

describe("replaces", () => {
  test.each([
    // As people write them.
    ["9876543210", "[PHONE]"],
    ["98765 43210", "[PHONE]"],
    ["98765-43210", "[PHONE]"],
    ["987 654 3210", "[PHONE]"],
    ["9876 543 210", "[PHONE]"],
    ["98-76-54-32-10", "[PHONE]"],
    ["(98765) 43210", "([PHONE]"],
    ["09876543210", "[PHONE]"],
    ["098765-43210", "[PHONE]"],
    ["+919876543210", "[PHONE]"],
    ["+91 98765 43210", "[PHONE]"],
    ["+91-98765-43210", "[PHONE]"],
    ["+91 - 98765 43210", "[PHONE]"],
    ["(+91) 98765 43210", "([PHONE]"],
    ["+91 (0) 98765 43210", "[PHONE]"],
    ["+91 (98765) 43210", "[PHONE]"],
    ["919876543210", "[PHONE]"],
    ["0091 98765 43210", "[PHONE]"],
    ["6000000000", "[PHONE]"],
    // Beside other text.
    ["Call me on 9876543210.", "Call me on [PHONE]."],
    ["Ph:9876543210, thanks", "Ph:[PHONE], thanks"],
    ["Mob9876543210now", "Mob[PHONE]now"],
    ["tel:+919876543210", "tel:[PHONE]"],
    ["9876543210/9123456780", "[PHONE]/[PHONE]"],
    ["https://wa.me/919876543210?text=hi", "https://wa.me/[PHONE]?text=hi"],
    ["मेरा नंबर 9876543210 है", "मेरा नंबर [PHONE] है"],
    // As phones and word processors copy them, with characters that nobody sees.
    ["98765\u00a043210", "[PHONE]"],
    ["98765\u201143210", "[PHONE]"],
    ["98765\u200b43210", "[PHONE]"],
    ["\u202a+91 98765 43210\u202c", "\u202a[PHONE]\u202c"],
  ])("the phone number in %j", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });

  test.each([
    ["asha@example.com", "[EMAIL]"],
    ["asha.rao+food@mail.example.co.in", "[EMAIL]"],
    ["ASHA_RAO-1@EXAMPLE.COM", "[EMAIL]"],
    ["Write to asha@example.com.", "Write to [EMAIL]."],
    ["<asha@example.com>, 'ravi@example.com'", "<[EMAIL]>, '[EMAIL]'"],
    ["mailto:asha@example.com?subject=hi", "mailto:[EMAIL]?subject=hi"],
    ["https://x.example/?mail=asha%40example.com&page=2", "https://x.example/?mail=[EMAIL]&page=2"],
    ["9876543210@example.com", "[EMAIL]"],
    ["आशा@example.com", "[EMAIL]"],
  ])("the email address in %j", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });

  test.each([
    // Its last digit should be a check digit. Invented numbers get it wrong, and must go too.
    ["1234 5678 9012", "[AADHAAR]"],
    ["2345-6789-0123", "[AADHAAR]"],
    ["2345.6789.0123", "[AADHAAR]"],
    ["234567890123", "[AADHAAR]"],
    ["9876 5432 1098", "[AADHAAR]"],
    ["2345 – 6789 – 0123", "[AADHAAR]"],
    ["Aadhaar no.234567890123,", "Aadhaar no.[AADHAAR],"],
  ])("the Aadhaar number in %j", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });

  test.each([
    ["ABCPE1234F", "[PAN]"],
    ["abcpe1234f", "[PAN]"],
    // Its fourth letter should say who holds it. Invented ones get that wrong too.
    ["My PAN is ABCDE1234F.", "My PAN is [PAN]."],
    ["PAN:ABCPE1234F", "PAN:[PAN]"],
    ["**ABCPE1234F**", "**[PAN]**"],
  ])("the PAN in %j", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });

  test("all of them in one text, wherever they are", () => {
    const text = "I'm asha@example.com or 98765 43210.\nPAN ABCPE1234F, Aadhaar 1234 5678 9012";

    expect(redactText(text)).toBe("I'm [EMAIL] or [PHONE].\nPAN [PAN], Aadhaar [AADHAAR]");
  });

  test.each([
    // Read from the left, the first ten or twelve digits also look like a number. Stopping there
    // would leave the end of the real one behind.
    "Order 75012 98765 43210",
    "Kochi 682001 9876 543210",
    "TOM-1042 1234 5678 9012",
    "0091 9876 5432 10",
  ])("every digit of a number that follows another one: %s", (text) => {
    expect(redactText(text)).not.toMatch(/43210|543210|9012|32 10/);
  });
});

test.each([
  "Where is my order TOM-1042?",
  "₹1499.50 and Rs. 1,49,950",
  "₹899, ₹1299 and ₹650",
  "24-12-2026, 2026-12-24 10:30:00 and 2026-12-24T10:30:00.123Z",
  "Delivered on 6-12-2026 499 rupees",
  // Seconds and milliseconds since 1970.
  "1766553600 and 1766553600000",
  "Koramangala, Bengaluru 560001",
  "12.9715987, 77.5945627 or 77.59456271",
  "Your code is 482913",
  "10 20 30 40 50 60",
  "5876543210",
  "98765432101",
  "1234567890123456789",
  "550e8400-e29b-41d4-a716-446655440000",
  "12345678-1234-4234-8234-123456789012",
  "pnpm add lodash@4.17.21 @tomato/db@1.2.3",
  "@asha, meet me @ 5.30",
  "Use the coupon PIZZA2026 or SAVE1234F",
  "899\n1299\n650",
])("leaves %j alone", (text) => {
  expect(redactText(text)).toBe(text);
});

describe("in JSON", () => {
  test("a number becomes a text, so that the JSON stays valid", () => {
    const clean = redactText('{"phone": 9876543210, "ids": [234567890123, 7], "total": 1499.50}');

    expect(clean).toBe('{"phone": "[PHONE]", "ids": ["[AADHAAR]", 7], "total": 1499.50}');
  });

  test("nothing else changes, not even what JavaScript can't count to", () => {
    const text =
      '{ "id":12345678901234567890,  "at": -1.0e3, "mail": "a@example.com", "ok": [true, false, null] }';

    expect(redactText(text)).toBe(text.replace("a@example.com", "[EMAIL]"));
  });

  test("a fraction isn't a phone number", () => {
    const text = '{"score": 0.9876543210, "lat": 12.971598712345}';

    expect(redactText(text)).toBe(text);
  });

  test.each([
    // How Python writes anything outside ASCII, unless told otherwise.
    [String.raw`{"note":"98765\u201143210"}`, '{"note":"[PHONE]"}'],
    [String.raw`{"note":"\u0928\u092e\u092c\u09309876543210"}`, '{"note":"नमबर[PHONE]"}'],
    [String.raw`{"note":"asha\u0040example.com"}`, '{"note":"[EMAIL]"}'],
    [String.raw`{"note":"Mail:\nasha@example.com"}`, String.raw`{"note":"Mail:\n[EMAIL]"}`],
  ])("escaped characters don't hide anything: %s", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });

  test("names of fields count too", () => {
    expect(redactText('{"9876543210":"Asha"}')).toBe('{"[PHONE]":"Asha"}');
  });

  test("inside a text inside JSON is still JSON", () => {
    const inner = JSON.stringify({ phone: 9876543210, name: 'Asha "A" Rao' });
    const clean = redactText(JSON.stringify([{ type: "text", text: inner }]));

    expect(JSON.parse(JSON.parse(clean)[0].text)).toEqual({
      phone: "[PHONE]",
      name: 'Asha "A" Rao',
    });
  });

  test.each([
    // A model that ran into its token limit.
    ['{"phone": "98765 43210", "na', '{"phone": "[PHONE]", "na'],
    ["{Asha: 9876543210}", "{Asha: [PHONE]}"],
  ])("that is broken is read as plain text: %s", (text, clean) => {
    expect(redactText(text)).toBe(clean);
  });
});

test("everything inside a value is redacted, whatever it is called", () => {
  const clean = redactAll({
    text: "9876543210",
    list: ["asha@example.com", { deep: "ABCPE1234F" }],
    phone: 9876543210,
    aadhaar: 234567890123,
    "9876543210": "by number",
    rest: [null, undefined, true, 0, -1.5, 1766553600],
  });

  expect(clean).toEqual({
    text: "[PHONE]",
    list: ["[EMAIL]", { deep: "[PAN]" }],
    phone: "[PHONE]",
    aadhaar: "[AADHAAR]",
    "[PHONE]": "by number",
    rest: [null, undefined, true, 0, -1.5, 1766553600],
  });
});

test.each([
  ["letters", "a"],
  ["digits", "9"],
  ["digits and spaces", "98 "],
  ["short groups of digits", "9876 "],
  ["spaces", " "],
  ["at signs", "a@"],
  ["dots", "a@a."],
  ["dashes", "a-"],
  ["quotes", '"'],
  ["brackets", "[{"],
  ["phone numbers", "9876543210 "],
])("a text of only %s takes no longer than any other", (_name, piece) => {
  const text = piece.repeat(1_000_000 / piece.length);
  const start = performance.now();
  redactText(text);
  redactText(JSON.stringify([text]));

  expect(performance.now() - start).toBeLessThan(1000);
});
