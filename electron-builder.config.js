require("dotenv").config();

const packageJson = require("./package.json");
const owner = process.env.GH_OWNER || "ekydest";
const repo = process.env.GH_REPO || "kids-ville-cbt";

module.exports = {
  ...packageJson.build,
  extraMetadata: {
    cloudApiUrl: process.env.CLOUD_API_URL || ""
  },
  publish: [
    {
      provider: "github",
      owner,
      repo,
      releaseType: "release"
    }
  ]
};
