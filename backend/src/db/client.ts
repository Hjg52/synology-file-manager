import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.js";

/**
 * SQLite via Node's built-in `node:sqlite` driver, wrapped by Drizzle's
 * sqlite-proxy adapter. No native add-on to compile, which keeps the Docker
 * build simple and portable to the DS223's arm64 CPU. See TECHNICAL_DECISIONS.md.
 */
export type Db = SqliteRemoteDatabase<typeof schema> & { $client: DatabaseSync };

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations");

export function openDb(file: string, migrationsDir = MIGRATIONS_DIR): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(sqlite, migrationsDir);

  const db = drizzle<typeof schema>(
    async (sql, params, method) => {
      const stmt = sqlite.prepare(sql);
      const args = params as SQLInputValue[];
      if (method === "run") {
        stmt.run(...args);
        return { rows: [] };
      }
      if (method === "get") {
        const row = stmt.get(...args);
        return { rows: row ? (Object.values(row) as unknown[]) : (undefined as unknown as unknown[]) };
      }
      return { rows: stmt.all(...args).map((r) => Object.values(r)) };
    },
    { schema },
  ) as Db;
  db.$client = sqlite;
  return db;
}

/**
 * Apply numbered SQL migrations in order, each inside a transaction, tracked
 * in `schema_migrations`.
 */
export function migrate(sqlite: DatabaseSync, dir: string): string[] {
  sqlite.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const applied = new Set((sqlite.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  const files = readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = readFileSync(join(dir, f), "utf8");
    sqlite.exec("BEGIN");
    try {
      sqlite.exec(sql);
      sqlite.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(f, Date.now());
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
    ran.push(f);
  }
  return ran;
}
