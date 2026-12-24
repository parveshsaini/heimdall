import type { FastifyInstance } from "fastify";

/**
 * Reads every body as JSON, whatever its content type says, because `curl -d` labels JSON as a form.
 * An empty body becomes null. Applies to the routes of this plugin only.
 */
export function readAnyBodyAsJson(app: FastifyInstance) {
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, (request, body: string, done) =>
    body === "" ? done(null) : parseJson(request, body, done),
  );
}
