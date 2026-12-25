import { type Database, findTeam } from "@tomato/db";
import { readBearer } from "@tomato/shared/bearer";
import type { FastifyRequest } from "fastify";

/** The team whose API key came with the request. */
export async function requireTeam(db: Database, request: FastifyRequest) {
  const key = readBearer(request.headers.authorization);
  const team = key && (await findTeam(db, key));
  if (!team) throw refusal(401, "Send your team's API key as `Authorization: Bearer <key>`");
  return team;
}

export function refusal(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}
