const { runMigrations, closeMigrationPool } = require("./migrate");

runMigrations()
  .then(async () => {
    await closeMigrationPool();
    require("./index");
  })
  .catch(async (error) => {
    await closeMigrationPool();
    console.error("Could not start the cloud API:", error.message);
    process.exitCode = 1;
  });
