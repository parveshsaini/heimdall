import { randomBytes } from "node:crypto";
import pg from "pg";
import { connect, migrate } from "./database.ts";

/** The Postgres in compose.yaml. */
const server = "postgres://postgres@127.0.0.1:5440";

/** Creates an empty database with all the tables, so that no test file sees another's data. */
export async function createTestDatabase() {
  const name = `test_${randomBytes(6).toString("hex")}`;
  await run(`CREATE DATABASE ${name}`);
  const db = connect(`${server}/${name}`);
  await migrate(db);

  return {
    db,
    async drop() {
      await db.$client.end();
      await run(`DROP DATABASE ${name}`);
    },
  };
}

async function run(statement: string) {
  const client = new pg.Client({ connectionString: `${server}/postgres` });
  await client.connect().catch((cause) => {
    throw new Error("Start Postgres first, with: docker compose up -d --wait", { cause });
  });
  await client.query(statement);
  await client.end();
}
