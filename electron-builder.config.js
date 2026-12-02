require("dotenv").config();

const packageJson = require("./package.json");
const owner = process.env.GH_OWNER || "ekydest";
const repo = process.env.GH_REPO || "kids-ville-cbt";

module.exports = {
  ...packageJson.build,
  publish: [
    {
      provider: "github",
      owner,
      repo,
      releaseType: "release"
    }
  ]
};
