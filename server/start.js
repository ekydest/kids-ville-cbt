const { runMigrations } = require("./migrate");

runMigrations()
  .then(() => require("./index"))
  .catch((error) => {
    console.error("Could not start the cloud API:", error.message);
    process.exitCode = 1;
  });
