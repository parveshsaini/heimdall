import { redactText } from "./redact.ts";

/**
 * Fastify's settings for a log without personal data. We never log messages, but an address can hold
 * some, and an error can quote anything. So every line is redacted once more on its way out.
 */
export const cleanLog = {
  stream: { write: (line: string) => void process.stdout.write(redactText(line)) },
  serializers: {
    req: ({ method, url }: { method: string; url: string }) => ({ method, url: readable(url) }),
  },
};

/** Without the query, which none of our addresses use, and with "%20" as a space again. */
function readable(url: string) {
  try {
    return decodeURIComponent(url.replace(/\?.*/, ""));
  } catch {
    return "unreadable";
  }
}
