const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");
const { Pool } = require("pg");
require("dotenv").config();
const {
  inspectSources,
  sanitizeRecord,
  stagingPayload,
  validateBranchConfiguration,
  assertConnectedNeonBranch,
  verifyConnectedNeonBranch,
  connectWithoutLeakingError,
  stageToPostgres
} = require("../scripts/sqlite-reconciliation");

function createFixture(filename, { passwordHash, fullName, includeBrokenReference = false }) {
  const sqlite = new Database(filename);
  sqlite.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE classes (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL,
      class_id INTEGER REFERENCES classes(id),
      settings_json TEXT
    );
    CREATE TABLE questions (
      id INTEGER PRIMARY KEY,
      prompt TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      option_e TEXT,
      correct_option TEXT NOT NULL,
      explanation TEXT,
      image_reference TEXT
    );
    CREATE TABLE assignments (
      id INTEGER PRIMARY KEY,
      class_id INTEGER REFERENCES classes(id)
    );
  `);
  sqlite.prepare("INSERT INTO classes (id, name) VALUES (1, 'Year 1')").run();
  sqlite.prepare(
    `INSERT INTO users
      (id, username, password_hash, full_name, role, class_id, settings_json)
     VALUES (1, ?, ?, ?, 'admin', 1, ?)`
  ).run("private-user-name", passwordHash, fullName, JSON.stringify({
    nested: { access_token: "synthetic-nested-token" },
    storage: { api_key: "synthetic-json-api-key" }
  }));
  sqlite.prepare(
    `INSERT INTO questions
      (id, prompt, option_a, option_b, option_c, option_d, option_e,
       correct_option, explanation, image_reference)
     VALUES (1, ?, 'One', 'Two', 'Three', 'Four', 'Five', 'E', 'Because five.', 'images/q1.png')`
  ).run("What is 1 + 1?");
  sqlite.prepare("INSERT INTO assignments (id, class_id) VALUES (1, ?)").run(
    includeBrokenReference ? 999 : 1
  );
  sqlite.close();
}

test("reconciliation inspects multiple sources read-only and redacts credentials", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kidsville-reconciliation-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const developmentPath = path.join(directory, "development.sqlite");
  const installedPath = path.join(directory, "installed.sqlite");
  createFixture(developmentPath, {
    passwordHash: "development-secret-hash",
    fullName: "Development Administrator",
    includeBrokenReference: true
  });
  createFixture(installedPath, {
    passwordHash: "installed-secret-hash",
    fullName: "Installed Administrator"
  });
  const hashesBefore = [developmentPath, installedPath].map((filename) =>
    crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex")
  );

  const reconciliation = inspectSources([
    { key: "development", path: developmentPath },
    { key: "installed", path: installedPath }
  ]);
  const hashesAfter = [developmentPath, installedPath].map((filename) =>
    crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex")
  );

  assert.deepEqual(hashesAfter, hashesBefore);
  assert.equal(reconciliation.report.sources.length, 2);
  assert.equal(reconciliation.report.sources[0].integrity, "ok");
  assert.equal(reconciliation.report.sources[0].unresolvedReferenceCount, 1);
  assert.equal(reconciliation.report.exactDuplicateQuestionGroups.length, 1);
  assert.equal(reconciliation.report.crossSourceUserIdentityCandidateGroups, 1);
  assert.equal(reconciliation.report.crossSourceUserProfileConflictGroups, 1);
  assert.equal(reconciliation.report.automaticMerges, 0);
  assert.equal(reconciliation.report.credentialValuesStaged, 0);

  const stagedUser = reconciliation.sources[0].tables.get("users").records[0];
  assert.equal(Object.hasOwn(stagedUser.data, "password_hash"), false);
  assert.deepEqual(stagedUser.redactedFields, [
    "password_hash",
    "settings_json.nested.access_token",
    "settings_json.storage.api_key"
  ]);
  const stagedQuestion = reconciliation.sources[0].tables.get("questions").records[0].data;
  assert.equal(stagedQuestion.option_e, "Five");
  assert.equal(stagedQuestion.correct_option, "E");
  assert.equal(stagedQuestion.explanation, "Because five.");
  assert.equal(stagedQuestion.image_reference, "images/q1.png");
  const stagedRows = stagingPayload(reconciliation).records;
  const invalidAssignment = stagedRows.find((record) =>
    record.sourceKey === "development" &&
    record.tableName === "assignments" &&
    record.originalRecordId === "[1]"
  );
  const validClass = stagedRows.find((record) =>
    record.sourceKey === "development" &&
    record.tableName === "classes" &&
    record.originalRecordId === "[1]"
  );
  assert.equal(invalidAssignment.migrationStatus, "invalid");
  assert.equal(invalidAssignment.validationErrors[0].type, "unresolved_reference");
  assert.equal(validClass.migrationStatus, "pending");
  const reportJson = JSON.stringify(reconciliation.report);
  assert.equal(reportJson.includes("private-user-name"), false);
  assert.equal(reportJson.includes("Development Administrator"), false);
  assert.equal(reportJson.includes("secret-hash"), false);
});

test("source fingerprints ignore credential values excluded from staging", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kidsville-redaction-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const firstPath = path.join(directory, "first.sqlite");
  const secondPath = path.join(directory, "second.sqlite");
  createFixture(firstPath, { passwordHash: "hash-one", fullName: "Admin" });
  createFixture(secondPath, { passwordHash: "hash-two", fullName: "Admin" });

  const reconciliation = inspectSources([
    { key: "first", path: firstPath },
    { key: "second", path: secondPath }
  ]);
  assert.equal(
    reconciliation.report.sources[0].sourceFingerprint,
    reconciliation.report.sources[1].sourceFingerprint
  );
});

test("dry-run CLI needs no database URL and performs no database writes", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kidsville-dry-run-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "source.sqlite");
  createFixture(sourcePath, { passwordHash: "hash", fullName: "Admin" });

  const result = spawnSync(process.execPath, [
    path.join(__dirname, "..", "scripts", "import-sqlite-to-postgres.js"),
    "--source",
    `fixture=${sourcePath}`
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      DATABASE_URL: "",
      MIGRATION_DATABASE_URL: "",
      RECONCILIATION_DATABASE_URL: ""
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.mode, "dry-run");
  assert.equal(output.result, "no database writes performed");
  assert.equal(output.report.sources[0].tables.users, 1);
  assert.equal(output.report.credentialValuesStaged, 0);
});

test("record sanitization removes secret-like fields without retaining their values", () => {
  const sanitized = sanitizeRecord({
    id: 8,
    username: "student-identifier",
    password_hash: "do-not-stage-this",
    reset_token: "do-not-stage-this-either",
    metadata: {
      nested: {
        access_token: "do-not-stage-nested-token"
      }
    },
    settings_json: JSON.stringify({
      storage: {
        api_key: "do-not-stage-json-key",
        enabled: true
      }
    }),
    prompt: "Question"
  });

  assert.deepEqual(sanitized.redactedFields, [
    "metadata.nested.access_token",
    "password_hash",
    "reset_token",
    "settings_json.storage.api_key"
  ]);
  assert.equal(JSON.stringify(sanitized.data).includes("do-not-stage-this"), false);
  assert.equal(JSON.stringify(sanitized.data).includes("do-not-stage-nested-token"), false);
  assert.equal(JSON.stringify(sanitized.data).includes("do-not-stage-json-key"), false);
  assert.deepEqual(JSON.parse(sanitized.data.settings_json), { storage: { enabled: true } });
  assert.equal(sanitized.data.username, "student-identifier");
});

test("foreign-key validation ignores a composite reference when any key part is null", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kidsville-composite-reference-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "source.sqlite");
  const sqlite = new Database(sourcePath);
  sqlite.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE parent_records (
      first_key INTEGER NOT NULL,
      second_key INTEGER NOT NULL,
      PRIMARY KEY (first_key, second_key)
    );
    CREATE TABLE child_records (
      id INTEGER PRIMARY KEY,
      parent_first_key INTEGER,
      parent_second_key INTEGER,
      FOREIGN KEY (parent_first_key, parent_second_key)
        REFERENCES parent_records(first_key, second_key)
    );
    INSERT INTO child_records (id, parent_first_key, parent_second_key)
      VALUES (1, NULL, 999), (2, 1, 999);
  `);
  sqlite.close();

  const reconciliation = inspectSources([{ key: "composite", path: sourcePath }]);
  const childRows = reconciliation.sources[0].tables.get("child_records").records;

  assert.equal(reconciliation.report.sources[0].unresolvedReferenceCount, 1);
  assert.deepEqual(childRows[0].validationErrors, []);
  assert.equal(childRows[1].validationErrors[0].type, "unresolved_reference");
});

test("branch configuration requires distinct staging and production IDs", () => {
  assert.throws(
    () => validateBranchConfiguration("br-same", "br-same"),
    /Set distinct RECONCILIATION_BRANCH_ID/
  );
});

test("branch verification rejects an incorrect connected branch ID", () => {
  assert.throws(
    () => assertConnectedNeonBranch("br-other-test", "br-approved-test", "br-production"),
    /does not match RECONCILIATION_BRANCH_ID/
  );
});

test("branch verification fails closed when the connection has no branch identity", () => {
  assert.throws(
    () => assertConnectedNeonBranch(null, "br-approved-test", "br-production"),
    /Unable to verify Neon branch identity/
  );
});

test("branch verification refuses the production branch", () => {
  assert.throws(
    () => assertConnectedNeonBranch("br-production", "br-approved-test", "br-production"),
    /production Neon branch/
  );
});

test("branch verification accepts the approved test branch", () => {
  assert.equal(
    assertConnectedNeonBranch("br-approved-test", "br-approved-test", "br-production"),
    "br-approved-test"
  );
});

test("connected branch verification reads Neon identity from the active session", async () => {
  let queriedSql;
  const actualBranch = await verifyConnectedNeonBranch({
    query: async (sql) => {
      queriedSql = sql;
      return { rows: [{ branch_id: "br-approved-test" }] };
    }
  }, "br-approved-test", "br-production");

  assert.equal(actualBranch, "br-approved-test");
  assert.match(queriedSql, /current_setting\('neon\.branch_id', true\)/);
});

test("connected branch verification rejects unavailable server identity", async () => {
  await assert.rejects(
    verifyConnectedNeonBranch({
      query: async () => ({ rows: [{ branch_id: null }] })
    }, "br-approved-test", "br-production"),
    /Unable to verify Neon branch identity/
  );
});

test("connection failures do not expose connection details", async () => {
  await assert.rejects(
    connectWithoutLeakingError({
      connect: async () => {
        throw new Error("password=synthetic-secret host=synthetic-host");
      }
    }),
    (error) => {
      assert.equal(error.message, "Unable to connect to the configured reconciliation database.");
      assert.equal(error.message.includes("synthetic-secret"), false);
      assert.equal(error.message.includes("synthetic-host"), false);
      return true;
    }
  );
});

test("Neon staging writer stages synthetic sources idempotently and cleans up", {
  skip: process.env.KIDSVILLE_RUN_NEON_E2E !== "1"
}, async (t) => {
  assert.ok(process.env.RECONCILIATION_DATABASE_URL);
  assert.ok(process.env.RECONCILIATION_BRANCH_ID);
  assert.ok(process.env.PRODUCTION_NEON_BRANCH_ID);
  assert.notEqual(process.env.RECONCILIATION_BRANCH_ID, process.env.PRODUCTION_NEON_BRANCH_ID);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kidsville-neon-writer-"));
  const runId = `writer-e2e-${crypto.randomUUID()}`;
  const sourceKeys = [`${runId}-a`, `${runId}-b`];
  const sourcePaths = [path.join(directory, "source-a.sqlite"), path.join(directory, "source-b.sqlite")];
  sourcePaths.forEach((sourcePath, index) => createFixture(sourcePath, {
    passwordHash: `synthetic-hash-${index}`,
    fullName: `Synthetic Person ${index}`,
    includeBrokenReference: index === 0
  }));
  const reconciliation = inspectSources(sourcePaths.map((sourcePath, index) => ({
    key: sourceKeys[index],
    path: sourcePath
  })));
  const expectedBranchId = process.env.RECONCILIATION_BRANCH_ID;

  t.after(async () => {
    t.diagnostic("Cleaning isolated synthetic writer-test rows.");
    const cleanupPool = new Pool({
      connectionString: process.env.RECONCILIATION_DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 10000,
      ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== "false" }
    });
    let cleanupClient;
    try {
      cleanupClient = await cleanupPool.connect();
      await verifyConnectedNeonBranch(
        cleanupClient,
        expectedBranchId,
        process.env.PRODUCTION_NEON_BRANCH_ID
      );
      await cleanupClient.query("BEGIN");
      const batches = await cleanupClient.query(`
        SELECT DISTINCT batch_id
        FROM migration_batch_sources
        WHERE source_id IN (
          SELECT id FROM migration_sources WHERE source_key = ANY($1::text[])
        )
      `, [sourceKeys]);
      if (batches.rowCount) {
        await cleanupClient.query(
          "DELETE FROM migration_batches WHERE id = ANY($1::bigint[])",
          [batches.rows.map((row) => row.batch_id)]
        );
      }
      await cleanupClient.query(
        "DELETE FROM migration_sources WHERE source_key = ANY($1::text[])",
        [sourceKeys]
      );
      const remaining = await cleanupClient.query(
        "SELECT count(*)::integer AS count FROM migration_sources WHERE source_key = ANY($1::text[])",
        [sourceKeys]
      );
      assert.equal(remaining.rows[0].count, 0);
      await cleanupClient.query("COMMIT");
      const cleanupCheck = await cleanupClient.query(`
        SELECT
          (SELECT count(*) FROM migration_sources WHERE source_key = ANY($1::text[])) AS sources,
          (SELECT count(*) FROM migration_batches batch
           WHERE EXISTS (
             SELECT 1 FROM migration_batch_sources batch_source
             JOIN migration_sources source ON source.id = batch_source.source_id
             WHERE batch_source.batch_id = batch.id AND source.source_key = ANY($1::text[])
           )) AS batches,
          (SELECT count(*) FROM migration_staged_records record
           JOIN migration_sources source ON source.id = record.source_id
           WHERE source.source_key = ANY($1::text[])) AS staged_records
      `, [sourceKeys]);
      assert.deepEqual(cleanupCheck.rows[0], {
        sources: "0",
        batches: "0",
        staged_records: "0"
      });
      t.diagnostic("Synthetic writer-test cleanup verified: 0 sources, 0 batches, 0 staged records.");
    } catch (error) {
      if (cleanupClient) await cleanupClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      cleanupClient?.release();
      await cleanupPool.end();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  process.env.RECONCILIATION_BRANCH_ID = "br-intentionally-wrong";
  try {
    await assert.rejects(
      stageToPostgres(reconciliation),
      /Connected Neon branch does not match RECONCILIATION_BRANCH_ID/
    );
  } finally {
    process.env.RECONCILIATION_BRANCH_ID = expectedBranchId;
  }

  const first = await stageToPostgres(reconciliation);
  const repeated = await stageToPostgres(reconciliation);
  const verifyPool = new Pool({
    connectionString: process.env.RECONCILIATION_DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10000,
    ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== "false" }
  });
  let verifyClient;
  try {
    verifyClient = await verifyPool.connect();
    await verifyConnectedNeonBranch(
      verifyClient,
      expectedBranchId,
      process.env.PRODUCTION_NEON_BRANCH_ID
    );
    assert.equal(first.batchId, repeated.batchId);
    assert.equal(first.batchKey, reconciliation.batchKey);
    assert.equal(first.stagedCount, 8);
    assert.equal(repeated.stagedCount, 0);

    const batch = await verifyClient.query(
      "SELECT report FROM migration_batches WHERE id = $1",
      [first.batchId]
    );
    assert.equal(batch.rowCount, 1);
    assert.equal(batch.rows[0].report.sources.length, 2);
    assert.equal(batch.rows[0].report.credentialValuesStaged, 0);

    const staged = await verifyClient.query(`
      SELECT source.source_key, record.original_table_name, record.original_record_id,
        record.original_data, record.migration_status, record.validation_errors,
        record.redacted_fields
      FROM migration_staged_records record
      JOIN migration_sources source ON source.id = record.source_id
      WHERE record.batch_id = $1
      ORDER BY source.source_key, record.original_table_name
    `, [first.batchId]);
    assert.equal(staged.rowCount, 8);
    const userRows = staged.rows.filter((row) => row.original_table_name === "users");
    assert.equal(userRows.length, 2);
    assert.deepEqual(userRows.map((row) => row.original_record_id), ["[1]", "[1]"]);
    for (const row of userRows) {
      const serialized = JSON.stringify(row.original_data);
      assert.equal(serialized.includes("synthetic-hash"), false);
      assert.equal(serialized.includes("synthetic-nested-token"), false);
      assert.equal(serialized.includes("synthetic-json-api-key"), false);
      assert.ok(row.redacted_fields.includes("password_hash"));
      assert.ok(row.redacted_fields.includes("settings_json.nested.access_token"));
      assert.ok(row.redacted_fields.includes("settings_json.storage.api_key"));
    }
    const invalidAssignment = staged.rows.find((row) =>
      row.source_key === sourceKeys[0] && row.original_table_name === "assignments"
    );
    assert.equal(invalidAssignment.migration_status, "invalid");
    assert.equal(invalidAssignment.validation_errors[0].type, "unresolved_reference");
    assert.equal(reconciliation.report.sources.length, 2);
    assert.equal(reconciliation.report.idCollisionGroups, 4);
  } finally {
    verifyClient?.release();
    await verifyPool.end();
  }
});
