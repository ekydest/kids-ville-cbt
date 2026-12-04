require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { pool } = require("./db");

const MIGRATIONS_DIR = path.join(__dirname, "migrations");
const MIGRATION_LOCK = 781204911;
const migrationConnectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const migrationHost = new URL(migrationConnectionString).hostname;

if (migrationHost.includes("-pooler")) {
  throw new Error("MIGRATION_DATABASE_URL must use a direct PostgreSQL connection, not a pooled connection.");
}

const migrationPool = new Pool({
  connectionString: migrationConnectionString,
  max: 1,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== "false" }
    : undefined
});
let migrationPoolEndPromise;

function closeMigrationPool() {
  if (!migrationPoolEndPromise) migrationPoolEndPromise = migrationPool.end();
  return migrationPoolEndPromise;
}

async function runMigrations() {
  const client = await migrationPool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const files = fs.readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
      .sort();
    for (const name of files) {
      const version = Number(name.split("_", 1)[0]);
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE version=$1", [version]);
      if (applied.rowCount) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(version,name) VALUES($1,$2)", [version, name]);
        await client.query("COMMIT");
        console.log(`Applied database migration ${name}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]);
    } finally {
      client.release();
    }
  }
}

if (require.main === module) {
  runMigrations()
    .then(async () => {
      await closeMigrationPool();
      await pool.end();
    })
    .catch(async (error) => {
      console.error("Database migration failed:", error.message);
      await closeMigrationPool();
      await pool.end();
      process.exitCode = 1;
    });
}

module.exports = { runMigrations, closeMigrationPool };
