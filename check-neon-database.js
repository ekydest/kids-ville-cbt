require("dotenv").config();

const { pool } = require("./server/db");

async function checkDatabase() {
  try {
    console.log("\nChecking existing Neon database...\n");

    const migrationCheck = await pool.query(`
      SELECT to_regclass('public.schema_migrations') AS migration_table
    `);

    const migrationTable = migrationCheck.rows[0].migration_table;

    console.log("Migration tracking table:", migrationTable || "NOT FOUND");

    if (migrationTable) {
      const migrations = await pool.query(`
        SELECT version, name, applied_at
        FROM schema_migrations
        ORDER BY version
      `);

      console.log("\nApplied migrations:");
      console.table(migrations.rows);
    }

    const tables = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    console.log("\nExisting database tables:");
    console.table(tables.rows);

  } catch (error) {
    console.error("\nDatabase check failed:", error.message);
  } finally {
    await pool.end();
  }
}

checkDatabase();
