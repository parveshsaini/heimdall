import { connect, migrate } from "./database.ts";

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("Set DATABASE_URL to the Postgres database to update");

const db = connect(DATABASE_URL);
await migrate(db);
await db.$client.end();
console.log("The database is up to date");
