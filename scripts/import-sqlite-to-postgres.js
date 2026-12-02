require("dotenv").config();

const path = require("path");
const Database = require("better-sqlite3");
const db = require("../server/db");

const TABLES = [
  "classes",
  "subjects",
  "academic_sessions",
  "users",
  "assignments",
  "exams",
  "questions",
  "attempts",
  "answers",
  "security_events",
  "student_id_sequences",
  "student_id_records"
];
const ID_TABLES = [
  "classes",
  "subjects",
  "academic_sessions",
  "users",
  "assignments",
  "exams",
  "questions",
  "attempts",
  "answers",
  "security_events"
];
const DATE_COLUMNS = new Set([
  "created_at",
  "student_id_generated_at",
  "start_at",
  "close_at",
  "started_at",
  "deadline_at",
  "submitted_at",
  "updated_at",
  "generated_at"
]);

function sourcePath() {
  const index = process.argv.indexOf("--file");
  return path.resolve(index >= 0 ? process.argv[index + 1] : path.join(__dirname, "..", "data", "kidsville-cbt.sqlite"));
}

async function importDatabase() {
  const filename = sourcePath();
  const sqlite = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    const sourceTables = new Set(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all()
    );
    const missing = TABLES.filter((table) => !sourceTables.has(table));
    if (missing.length) {
      throw new Error(`SQLite database is missing tables: ${missing.join(", ")}. Open it with the latest legacy app and retry.`);
    }

    await db.transaction(async (client) => {
      const migration = await client.query("SELECT 1 FROM schema_migrations WHERE version=1");
      if (!migration.rowCount) throw new Error("PostgreSQL schema is not migrated. Run npm run db:migrate first.");
      const targetTables = [...TABLES, "auth_sessions"];
      for (const table of targetTables) {
        const count = await client.query(`SELECT COUNT(*) AS n FROM "${table}"`);
        if (Number(count.rows[0].n) !== 0) {
          throw new Error(`PostgreSQL table "${table}" is not empty. Import only into a new cloud database.`);
        }
      }

      const imported = {};
      for (const table of TABLES) {
        const sourceColumns = sqlite.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name);
        const destinationResult = await client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1",
          [table]
        );
        const destinationColumns = new Set(destinationResult.rows.map((column) => column.column_name));
        const columns = sourceColumns.filter((column) => destinationColumns.has(column));
        if (!columns.length) throw new Error(`No compatible columns found for "${table}".`);

        const rows = sqlite.prepare(`SELECT * FROM "${table}"`).all();
        imported[table] = rows.length;
        if (!rows.length) continue;
        const names = columns.map((column) => `"${column}"`).join(",");
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(",");
        const insert = `INSERT INTO "${table}"(${names}) VALUES(${placeholders})`;
        for (const row of rows) {
          const values = columns.map((column) => {
            const value = row[column];
            return DATE_COLUMNS.has(column) && value === "" ? null : value;
          });
          await client.query(insert, values);
        }
      }

      for (const table of ID_TABLES) {
        const maximum = await client.query(`SELECT MAX(id) AS id FROM "${table}"`);
        const id = Number(maximum.rows[0].id || 0);
        if (id > 0) {
          await client.query(
            "SELECT setval(pg_get_serial_sequence($1,'id'),$2,true)",
            [table, id]
          );
        }
      }
      console.log(`Imported ${Object.values(imported).reduce((total, count) => total + count, 0)} records from ${filename}.`);
      console.log(JSON.stringify(imported));
    });
  } finally {
    sqlite.close();
  }
}

importDatabase()
  .catch((error) => {
    console.error("SQLite import failed:", error.message);
    process.exitCode = 1;
  })
  .finally(() => db.pool.end());
