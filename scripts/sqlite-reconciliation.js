const crypto = require("node:crypto");
const Database = require("better-sqlite3");

const SENSITIVE_FIELD =
  /password|passwd|passphrase|secret|token|credential|private.?key|api.?key|access.?key|authorization|bearer|cookie|^jwt$/i;
const QUESTION_TEXT_FIELDS = ["prompt", "question", "question_text", "question_body"];
const CORRECT_ANSWER_FIELDS = ["correct_option", "correct_answer", "answer"];
const OPTION_FIELDS = {
  A: ["option_a", "optiona", "option1", "a"],
  B: ["option_b", "optionb", "option2", "b"],
  C: ["option_c", "optionc", "option3", "c"],
  D: ["option_d", "optiond", "option4", "d"],
  E: ["option_e", "optione", "option5", "e"]
};
const PROFILE_FIELDS = ["role", "full_name", "name", "class_id", "admission_no"];

function stableValue(value) {
  if (Buffer.isBuffer(value)) return { $base64: value.toString("base64") };
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])])
    );
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(stableStringify(value)).digest("hex");
}

function sanitizeValue(value, path, redactedFields) {
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeValue(item, `${path}[${index}]`, redactedFields));
  }
  if (Buffer.isBuffer(value)) return stableValue(value);
  if (value && typeof value === "object") {
    const sanitized = {};
    for (const [field, nestedValue] of Object.entries(value)) {
      const fieldPath = `${path}.${field}`;
      if (SENSITIVE_FIELD.test(field)) {
        redactedFields.push(fieldPath);
      } else {
        sanitized[field] = sanitizeValue(nestedValue, fieldPath, redactedFields);
      }
    }
    return stableValue(sanitized);
  }
  if (typeof value === "string" && /^[\s]*[\[{]/.test(value)) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(sanitizeValue(parsed, path, redactedFields));
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return value;
}

function sanitizeRecord(record) {
  const data = {};
  const redactedFields = [];

  for (const [field, value] of Object.entries(record)) {
    if (SENSITIVE_FIELD.test(field)) {
      redactedFields.push(field);
      continue;
    }
    data[field] = sanitizeValue(value, field, redactedFields);
  }

  return { data, redactedFields: redactedFields.sort() };
}

function normalizeText(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function fieldValue(record, names) {
  const fields = new Map(Object.keys(record).map((field) => [field.toLowerCase(), field]));
  const key = names.map((name) => fields.get(name)).find(Boolean);
  return key ? record[key] : undefined;
}

function questionContentFingerprint(record) {
  const prompt = fieldValue(record, QUESTION_TEXT_FIELDS);
  if (prompt === undefined || prompt === null || String(prompt).trim() === "") return null;

  const options = {};
  for (const [key, aliases] of Object.entries(OPTION_FIELDS)) {
    const option = fieldValue(record, aliases);
    if (option !== undefined && option !== null && String(option).trim() !== "") {
      options[key] = normalizeText(option);
    }
  }

  if (!Object.keys(options).length) return null;
  return fingerprint({ prompt: normalizeText(prompt), options });
}

function correctAnswerFingerprint(record) {
  const answer = fieldValue(record, CORRECT_ANSWER_FIELDS);
  return answer === undefined || answer === null ? null : normalizeText(answer);
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function inferSourceKind(tableNames) {
  if (tableNames.has("system_users")) return "legacy_cbt_sqlite";
  if (tableNames.has("users") && tableNames.has("classes")) return "kidsville_sqlite";
  return "unknown";
}

function sourceRecordId(row, primaryKey, rowNumber) {
  if (primaryKey.length) {
    const values = primaryKey.map((column) => row[column]);
    if (values.every((value) => value !== null && value !== undefined)) {
      return stableStringify(values);
    }
  }
  if (row.id !== null && row.id !== undefined) return String(row.id);
  return `row:${rowNumber}`;
}

function readTable(sqlite, tableName) {
  const quotedName = quoteIdentifier(tableName);
  const columns = sqlite.prepare(`PRAGMA table_info(${quotedName})`).all();
  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  let rows;

  try {
    rows = sqlite.prepare(`SELECT rowid AS "__reconciliation_rowid", * FROM ${quotedName}`).all();
  } catch (error) {
    if (!/rowid|no such column/i.test(error.message)) throw error;
    rows = sqlite.prepare(`SELECT * FROM ${quotedName}`).all();
  }

  const idCounts = new Map();
  for (const row of rows) {
    if (row.id !== null && row.id !== undefined) {
      const key = String(row.id);
      idCounts.set(key, (idCounts.get(key) || 0) + 1);
    }
  }

  const records = rows.map((row, index) => {
    const rowNumber = row.__reconciliation_rowid === undefined
      ? index + 1
      : row.__reconciliation_rowid;
    const originalRecordId = sourceRecordId(row, primaryKey, rowNumber);
    const sourceData = { ...row };
    delete sourceData.__reconciliation_rowid;
    const { data, redactedFields } = sanitizeRecord(sourceData);
    if (!primaryKey.length && row.id !== null && row.id !== undefined && idCounts.get(String(row.id)) > 1) {
      return {
        originalRecordId: `${originalRecordId}#row:${rowNumber}`,
        data,
        redactedFields,
        fingerprint: fingerprint(data),
        validationErrors: []
      };
    }
    return {
      originalRecordId,
      data,
      redactedFields,
      fingerprint: fingerprint(data),
      validationErrors: []
    };
  });

  return { columns, primaryKey, records };
}

function foreignKeyGroups(sqlite, tableName) {
  const rows = sqlite.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`).all();
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.id)) {
      grouped.set(row.id, {
        parentTable: row.table,
        columns: []
      });
    }
    grouped.get(row.id).columns.push({
      sequence: row.seq,
      child: row.from,
      parent: row.to
    });
  }
  return [...grouped.values()].map((group) => ({
    ...group,
    columns: group.columns.sort((left, right) => left.sequence - right.sequence)
  }));
}

function tupleKey(values) {
  return stableStringify(values);
}

function validateForeignKeys(sqlite, sourceTables) {
  let invalidReferenceCount = 0;
  for (const table of sourceTables.values()) {
    const childTable = sourceTables.get(table.name);
    for (const reference of foreignKeyGroups(sqlite, table.name)) {
      const parentTable = sourceTables.get(reference.parentTable);
      const parentColumns = reference.columns.map((column) => column.parent);

      for (const record of childTable.records) {
        const values = reference.columns.map((column) => record.data[column.child]);
        if (values.some((value) => value === null || value === undefined)) continue;

        const resolvedParentColumns = parentColumns.every(Boolean)
          ? parentColumns
          : parentTable && parentTable.primaryKey;
        const parentKeys = parentTable && resolvedParentColumns && resolvedParentColumns.length
          ? new Set(parentTable.records.map((parent) =>
            tupleKey(resolvedParentColumns.map((column) => parent.data[column]))
          ))
          : null;

        if (!parentKeys || !parentKeys.has(tupleKey(values))) {
          record.validationErrors.push({
            type: "unresolved_reference",
            relationship: `${table.name} -> ${reference.parentTable}`
          });
          invalidReferenceCount += 1;
        }
      }
    }
  }
  return invalidReferenceCount;
}

function accountIdentifier(record) {
  const username = fieldValue(record, ["username", "login", "user_name"]);
  const studentId = fieldValue(record, ["student_id", "generated_id"]);
  const admissionNo = fieldValue(record, ["admission_no", "admission_number"]);
  const identifier = username || studentId || admissionNo;
  return identifier === undefined || identifier === null || String(identifier).trim() === ""
    ? null
    : normalizeText(identifier);
}

function profileFingerprint(record) {
  const profile = {};
  for (const field of PROFILE_FIELDS) {
    const value = fieldValue(record, [field]);
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      profile[field] = normalizeText(value);
    }
  }
  return Object.keys(profile).length ? fingerprint(profile) : null;
}

function buildReport(sources) {
  const allQuestions = [];
  const allUsers = [];
  const idLocations = new Map();
  let idCollisionGroups = 0;
  let idCollisionRecords = 0;

  for (const source of sources) {
    for (const table of source.tables.values()) {
      for (const record of table.records) {
        if (table.name === "questions") {
          const content = questionContentFingerprint(record.data);
          if (content) {
            allQuestions.push({
              sourceKey: source.key,
              tableName: table.name,
              recordId: record.originalRecordId,
              content,
              answer: correctAnswerFingerprint(record.data)
            });
          }
        }
        if (table.name === "users" || table.name === "system_users") {
          const identifier = accountIdentifier(record.data);
          if (identifier) {
            allUsers.push({
              sourceKey: source.key,
              identifier,
              profile: profileFingerprint(record.data)
            });
          }
        }

        const identity = `${table.name}\u0000${record.originalRecordId}`;
        if (!idLocations.has(identity)) idLocations.set(identity, new Set());
        idLocations.get(identity).add(source.key);
      }
    }
  }

  for (const sourceKeys of idLocations.values()) {
    if (sourceKeys.size > 1) {
      idCollisionGroups += 1;
      idCollisionRecords += sourceKeys.size;
    }
  }

  const questionContentGroups = new Map();
  const exactQuestionGroups = new Map();
  for (const question of allQuestions) {
    if (!questionContentGroups.has(question.content)) questionContentGroups.set(question.content, []);
    questionContentGroups.get(question.content).push(question);
    const exactKey = `${question.content}:${question.answer || ""}`;
    if (!exactQuestionGroups.has(exactKey)) exactQuestionGroups.set(exactKey, []);
    exactQuestionGroups.get(exactKey).push(question);
  }

  const questionDuplicates = [...exactQuestionGroups.values()]
    .filter((group) => group.length > 1)
    .map((group) => group.map(({ sourceKey, tableName, recordId }) => ({
      sourceKey,
      tableName,
      recordId
    })));
  const conflictingQuestionGroups = [...questionContentGroups.values()]
    .filter((group) => group.length > 1 && new Set(group.map((question) => question.answer)).size > 1)
    .length;

  const userGroups = new Map();
  for (const user of allUsers) {
    if (!userGroups.has(user.identifier)) userGroups.set(user.identifier, []);
    userGroups.get(user.identifier).push(user);
  }
  const crossSourceUserGroups = [...userGroups.values()].filter((group) =>
    new Set(group.map((user) => user.sourceKey)).size > 1
  );
  const conflictingUserProfiles = crossSourceUserGroups.filter((group) =>
    new Set(group.map((user) => user.profile).filter(Boolean)).size > 1
  ).length;

  return {
    sources: sources.map((source) => ({
      key: source.key,
      kind: source.kind,
      integrity: source.integrity,
      tables: Object.fromEntries(
        [...source.tables.values()].map((table) => [table.name, table.records.length])
      ),
      totalRecords: [...source.tables.values()].reduce((total, table) => total + table.records.length, 0),
      recordsWithRedactedFields: [...source.tables.values()]
        .flatMap((table) => table.records)
        .filter((record) => record.redactedFields.length).length,
      redactedFieldCount: [...source.tables.values()]
        .flatMap((table) => table.records)
        .reduce((total, record) => total + record.redactedFields.length, 0),
      unresolvedReferenceCount: source.invalidReferenceCount,
      sourceFingerprint: source.fingerprint,
      schema: Object.fromEntries(
        [...source.tables.values()].map((table) => [
          table.name,
          {
            columns: table.columns.map((column) => column.name),
            primaryKey: table.primaryKey
          }
        ])
      )
    })),
    idCollisionGroups,
    idCollisionRecords,
    exactDuplicateQuestionGroups: questionDuplicates,
    questionGroupsWithConflictingAnswers: conflictingQuestionGroups,
    crossSourceUserIdentityCandidateGroups: crossSourceUserGroups.length,
    crossSourceUserProfileConflictGroups: conflictingUserProfiles,
    automaticMerges: 0,
    credentialValuesStaged: 0,
    limitations: [
      "Numeric IDs are namespaced by source and table; no IDs are merged automatically.",
      "Question matches are review candidates only; they do not cause deduplication.",
      "Only declared SQLite foreign keys are validated. Legacy semantic links need an explicit, source-specific adapter."
    ]
  };
}

function inspectSource(source) {
  const sqlite = new Database(source.path, { readonly: true, fileMustExist: true });
  try {
    sqlite.pragma("query_only = ON");
    const check = sqlite.pragma("quick_check");
    const integrity = check.length === 1 && Object.values(check[0])[0] === "ok"
      ? "ok"
      : "failed";
    const tableRows = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all();
    const tables = new Map();

    for (const { name } of tableRows) {
      const table = readTable(sqlite, name);
      tables.set(name, { name, ...table });
    }

    const invalidReferenceCount = validateForeignKeys(sqlite, tables);
    const tableNames = new Set(tables.keys());
    const sourceFingerprint = fingerprint(
      [...tables.values()].map((table) => ({
        name: table.name,
        records: table.records.map((record) => [record.originalRecordId, record.fingerprint])
          .sort((left, right) => left[0].localeCompare(right[0]))
      }))
    );

    return {
      key: source.key,
      kind: inferSourceKind(tableNames),
      integrity,
      fingerprint: sourceFingerprint,
      tables,
      invalidReferenceCount
    };
  } finally {
    sqlite.close();
  }
}

function inspectSources(sourceSpecs) {
  if (!sourceSpecs.length) throw new Error("Provide at least one --source key=path argument.");
  const keys = new Set();
  const sources = sourceSpecs.map((source) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(source.key)) {
      throw new Error("Source keys must be 1-64 letters, numbers, dots, underscores, or hyphens.");
    }
    if (keys.has(source.key)) throw new Error(`Duplicate source key: ${source.key}`);
    keys.add(source.key);
    return inspectSource(source);
  });

  const report = buildReport(sources);
  const batchKey = fingerprint(report.sources.map(({ key, sourceFingerprint }) => ({
    key,
    sourceFingerprint
  })).sort((left, right) => left.key.localeCompare(right.key)));

  return { sources, report, batchKey };
}

function stagingPayload(reconciliation) {
  const { sources, report, batchKey } = reconciliation;
  const batchSources = sources.map((source) => ({
    key: source.key,
    kind: source.kind,
    fingerprint: source.fingerprint,
    schema: Object.fromEntries([...source.tables.values()].map((table) => [
      table.name,
      {
        columns: table.columns.map((column) => column.name),
        primaryKey: table.primaryKey
      }
    ])),
    rowCounts: Object.fromEntries([...source.tables.values()].map((table) => [
      table.name,
      table.records.length
    ]))
  }));
  const records = sources.flatMap((source) => [...source.tables.values()].flatMap((table) =>
    table.records.map((record) => ({
      sourceKey: source.key,
      tableName: table.name,
      originalRecordId: record.originalRecordId,
      originalData: record.data,
      recordFingerprint: record.fingerprint,
      migrationStatus: record.validationErrors.length ? "invalid" : "pending",
      validationErrors: record.validationErrors,
      redactedFields: record.redactedFields
    }))
  ));
  return { batchKey, report, batchSources, records };
}

function validateBranchConfiguration(stagingBranchId, productionBranchId) {
  if (!stagingBranchId || !productionBranchId || stagingBranchId === productionBranchId) {
    throw new Error("Set distinct RECONCILIATION_BRANCH_ID and PRODUCTION_NEON_BRANCH_ID values.");
  }
}

function assertConnectedNeonBranch(actualBranchId, stagingBranchId, productionBranchId) {
  validateBranchConfiguration(stagingBranchId, productionBranchId);
  if (typeof actualBranchId !== "string" || !actualBranchId.trim()) {
    throw new Error("Unable to verify Neon branch identity from the active database connection.");
  }
  if (actualBranchId === productionBranchId) {
    throw new Error("Refusing reconciliation writes on the production Neon branch.");
  }
  if (actualBranchId !== stagingBranchId) {
    throw new Error("Connected Neon branch does not match RECONCILIATION_BRANCH_ID.");
  }
  return actualBranchId;
}

async function verifyConnectedNeonBranch(client, stagingBranchId, productionBranchId) {
  let result;
  try {
    result = await client.query(
      "SELECT current_setting('neon.branch_id', true) AS branch_id"
    );
  } catch (_) {
    throw new Error("Unable to verify Neon branch identity from the active database connection.");
  }
  return assertConnectedNeonBranch(
    result.rows[0]?.branch_id,
    stagingBranchId,
    productionBranchId
  );
}

async function connectWithoutLeakingError(pool) {
  try {
    return await pool.connect();
  } catch (_) {
    throw new Error("Unable to connect to the configured reconciliation database.");
  }
}

async function stageToPostgres(reconciliation) {
  const connectionString = process.env.RECONCILIATION_DATABASE_URL;
  const stagingBranchId = process.env.RECONCILIATION_BRANCH_ID;
  const productionBranchId = process.env.PRODUCTION_NEON_BRANCH_ID;

  if (!connectionString) {
    throw new Error("RECONCILIATION_DATABASE_URL must point to a dedicated isolated Neon branch.");
  }
  validateBranchConfiguration(stagingBranchId, productionBranchId);
  if (connectionString === process.env.DATABASE_URL || connectionString === process.env.MIGRATION_DATABASE_URL) {
    throw new Error("The reconciliation database URL must not match the runtime or migration database URL.");
  }

  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 10000,
    ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== "false" }
  });
  const payload = stagingPayload(reconciliation);
  let client;

  try {
    if (reconciliation.sources.some((source) => source.integrity !== "ok")) {
      throw new Error("Cannot stage a SQLite source that failed its read-only integrity check.");
    }
    client = await connectWithoutLeakingError(pool);
    await verifyConnectedNeonBranch(client, stagingBranchId, productionBranchId);
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO migration_batches (batch_key, report)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (batch_key) DO NOTHING`,
      [payload.batchKey, JSON.stringify(payload.report)]
    );
    const batchResult = await client.query(
      "SELECT id FROM migration_batches WHERE batch_key = $1",
      [payload.batchKey]
    );
    const batchId = batchResult.rows[0].id;

    const sourceIds = new Map();
    for (const source of payload.batchSources) {
      await client.query(
        `INSERT INTO migration_sources (source_key, source_kind, label)
         VALUES ($1, $2, $1)
         ON CONFLICT (source_key) DO NOTHING`,
        [source.key, source.kind]
      );
      const sourceResult = await client.query(
        "SELECT id FROM migration_sources WHERE source_key = $1",
        [source.key]
      );
      const sourceId = sourceResult.rows[0].id;
      sourceIds.set(source.key, sourceId);
      await client.query(
        `INSERT INTO migration_batch_sources
          (batch_id, source_id, source_fingerprint, schema_snapshot, row_counts)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
         ON CONFLICT (batch_id, source_id) DO NOTHING`,
        [
          batchId,
          sourceId,
          source.fingerprint,
          JSON.stringify(source.schema),
          JSON.stringify(source.rowCounts)
        ]
      );
    }

    let stagedCount = 0;
    for (const record of payload.records) {
      const result = await client.query(
        `INSERT INTO migration_staged_records
          (batch_id, source_id, original_table_name, original_record_id,
           original_data, record_fingerprint, migration_status, validation_errors, redacted_fields)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9)
         ON CONFLICT (batch_id, source_id, original_table_name, original_record_id) DO NOTHING`,
        [
          batchId,
          sourceIds.get(record.sourceKey),
          record.tableName,
          record.originalRecordId,
          JSON.stringify(record.originalData),
          record.recordFingerprint,
          record.migrationStatus,
          JSON.stringify(record.validationErrors),
          record.redactedFields
        ]
      );
      stagedCount += result.rowCount;
    }
    await client.query("COMMIT");
    return { batchId, stagedCount, batchKey: payload.batchKey };
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Staging transaction rollback failed:", rollbackError.message);
      }
    }
    throw error;
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

async function rollbackStagedBatch(batchId) {
  const connectionString = process.env.RECONCILIATION_DATABASE_URL;
  const stagingBranchId = process.env.RECONCILIATION_BRANCH_ID;
  const productionBranchId = process.env.PRODUCTION_NEON_BRANCH_ID;

  if (!connectionString) {
    throw new Error("RECONCILIATION_DATABASE_URL must point to a dedicated isolated Neon branch.");
  }
  validateBranchConfiguration(stagingBranchId, productionBranchId);
  if (connectionString === process.env.DATABASE_URL || connectionString === process.env.MIGRATION_DATABASE_URL) {
    throw new Error("The reconciliation database URL must not match the runtime or migration database URL.");
  }
  if (!/^[1-9]\d*$/.test(String(batchId))) {
    throw new Error("The staged batch ID must be a positive integer.");
  }

  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== "false" }
  });
  let client;

  try {
    client = await connectWithoutLeakingError(pool);
    await verifyConnectedNeonBranch(client, stagingBranchId, productionBranchId);
    await client.query("BEGIN");
    const batch = await client.query(
      "SELECT status FROM migration_batches WHERE id = $1 FOR UPDATE",
      [batchId]
    );
    if (!batch.rowCount) throw new Error("Staged batch was not found on the configured branch.");
    if (!["staged", "reviewing"].includes(batch.rows[0].status)) {
      throw new Error("Only staged or reviewing batches can be marked rolled_back.");
    }
    await client.query(
      "UPDATE migration_batches SET status = 'rolled_back' WHERE id = $1",
      [batchId]
    );
    await client.query("COMMIT");
    return { batchId: Number(batchId), status: "rolled_back", stagedRecordsRetained: true };
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Staging rollback transaction failed:", rollbackError.message);
      }
    }
    throw error;
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

module.exports = {
  inspectSources,
  sanitizeRecord,
  stagingPayload,
  validateBranchConfiguration,
  assertConnectedNeonBranch,
  verifyConnectedNeonBranch,
  connectWithoutLeakingError,
  stageToPostgres,
  rollbackStagedBatch
};
