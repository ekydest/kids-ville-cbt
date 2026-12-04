require("dotenv").config();

const {
  inspectSources,
  rollbackStagedBatch,
  stageToPostgres
} = require("./sqlite-reconciliation");

function parseArguments(args) {
  const sources = [];
  let stage = false;
  let dryRun = false;
  let rollbackBatchId = null;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--source") {
      const value = args[index + 1];
      if (!value) throw new Error("--source requires a value in key=path format.");
      const separator = value.indexOf("=");
      if (separator <= 0 || separator === value.length - 1) {
        throw new Error("--source requires a value in key=path format.");
      }
      sources.push({ key: value.slice(0, separator), path: value.slice(separator + 1) });
      index += 1;
    } else if (argument === "--stage") {
      stage = true;
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--rollback-batch") {
      rollbackBatchId = args[index + 1];
      if (!rollbackBatchId) throw new Error("--rollback-batch requires a batch ID.");
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      return { help: true, sources, stage, dryRun, rollbackBatchId };
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (stage && dryRun) throw new Error("--stage and --dry-run are mutually exclusive.");
  if (rollbackBatchId && (stage || sources.length || dryRun)) {
    throw new Error("--rollback-batch cannot be combined with source, stage, or dry-run options.");
  }
  if (!rollbackBatchId && !sources.length) {
    throw new Error("Provide one or more --source arguments, or use --rollback-batch.");
  }
  return { sources, stage, dryRun, rollbackBatchId, help: false };
}

function printHelp() {
  console.log([
    "Read-only SQLite reconciliation (default):",
    "  node scripts/import-sqlite-to-postgres.js --source dev=C:\\path\\dev.sqlite --source legacy=C:\\path\\legacy.sqlite",
    "",
    "Stage sanitized records on a dedicated isolated Neon branch:",
    "  Set RECONCILIATION_DATABASE_URL, RECONCILIATION_BRANCH_ID, and PRODUCTION_NEON_BRANCH_ID.",
    "  Then add --stage. This writes only migration staging tables, never canonical school tables.",
    "",
    "Mark an un-applied staging batch rolled back without deleting its records:",
    "  node scripts/import-sqlite-to-postgres.js --rollback-batch <batch-id>",
    "",
    "Credentials are removed from staged JSON. No user, question, or ID records are automatically merged."
  ].join("\n"));
}

async function main(args) {
  const options = parseArguments(args);
  if (options.help) {
    printHelp();
    return;
  }

  if (options.rollbackBatchId) {
    const result = await rollbackStagedBatch(options.rollbackBatchId);
    console.log(JSON.stringify({ mode: "staging-rollback", ...result }, null, 2));
    return;
  }

  const reconciliation = inspectSources(options.sources);
  if (options.stage) {
    const staged = await stageToPostgres(reconciliation);
    console.log(JSON.stringify({
      mode: "stage",
      result: "completed",
      batchId: staged.batchId,
      batchKey: staged.batchKey,
      stagedRecordCount: staged.stagedCount,
      report: reconciliation.report
    }, null, 2));
    return;
  }

  console.log(JSON.stringify({
    mode: "dry-run",
    result: "no database writes performed",
    batchKey: reconciliation.batchKey,
    report: reconciliation.report
  }, null, 2));
}

main(process.argv.slice(2)).catch((error) => {
  console.error("SQLite reconciliation failed:", error.message);
  process.exitCode = 1;
});
