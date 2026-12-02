require("dotenv").config();

const bcrypt = require("bcryptjs");
const db = require("../server/db");

async function bootstrapAdmin() {
  const username = String(process.env.BOOTSTRAP_ADMIN_USERNAME || "").trim();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";
  if (!username || password.length < 12) {
    throw new Error("Set BOOTSTRAP_ADMIN_USERNAME and a BOOTSTRAP_ADMIN_PASSWORD of at least 12 characters.");
  }
  const passwordHash = await bcrypt.hash(password, 12);
  await db.transaction(async (client) => {
    const existing = await client.query("SELECT 1 FROM users WHERE role='admin' LIMIT 1");
    if (existing.rowCount) {
      throw new Error("An administrator already exists; bootstrap is only for an empty installation.");
    }
    await client.query(
      "INSERT INTO users(username,password_hash,full_name,role) VALUES($1,$2,$3,'admin')",
      [username, passwordHash, "Kids-Ville Super Administrator"]
    );
    const activeSession = await client.query("SELECT 1 FROM academic_sessions WHERE active=1 LIMIT 1");
    if (!activeSession.rowCount) {
      const year = new Date().getFullYear();
      await client.query(
        "INSERT INTO academic_sessions(name,year,active) VALUES($1,$2,1) ON CONFLICT(name) DO UPDATE SET active=1",
        [`${year}/${year + 1}`, year]
      );
    }
  });
  console.log("Initial administrator created. Remove the bootstrap credentials from the environment.");
}

bootstrapAdmin()
  .catch((error) => {
    console.error("Administrator bootstrap failed:", error.message);
    process.exitCode = 1;
  })
  .finally(() => db.pool.end());
