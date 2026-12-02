require("dotenv").config();

const https = require("https");
const packageJson = require("../package.json");

const owner = process.env.GH_OWNER || "ekydest";
const repo = process.env.GH_REPO || "kids-ville-cbt";
const publishing = process.argv.includes("--publish");

if (publishing && !process.env.GH_TOKEN) {
  console.error("GH_TOKEN is required to publish a GitHub Release. Keep it out of source control.");
  process.exit(1);
}

if (!publishing) {
  console.log(`Release target configured: ${owner}/${repo}`);
  process.exit(0);
}

function compareVersions(left, right) {
  const parse = (version) => String(version).replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function getJson(apiPath) {
  return new Promise((resolve, reject) => {
    const request = https.get({
      hostname: "api.github.com",
      path: apiPath,
      headers: {
        "User-Agent": "Kids-Ville-CBT-release-preflight",
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${process.env.GH_TOKEN}`
      }
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        let data = {};
        try { data = body ? JSON.parse(body) : {}; } catch (_) {}
        resolve({ status: response.statusCode, data });
      });
    });
    request.setTimeout(15000, () => request.destroy(new Error("Timed out checking GitHub release metadata.")));
    request.on("error", reject);
  });
}

(async () => {
  try {
    const repository = await getJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    if (repository.status !== 200) {
      throw new Error(`GitHub repository ${owner}/${repo} is not available (HTTP ${repository.status}). Create it before publishing.`);
    }
    if (repository.data.private) {
      throw new Error("The update repository must be public so installed clients can download updates without embedded credentials.");
    }

    const latest = await getJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`);
    if (latest.status === 404) {
      console.log(`No previous published release found for ${owner}/${repo}.`);
      return;
    }
    if (latest.status !== 200) {
      throw new Error(`Could not verify the latest release (GitHub HTTP ${latest.status}).`);
    }
    const latestVersion = String(latest.data.tag_name || "").replace(/^v/, "");
    if (compareVersions(packageJson.version, latestVersion) <= 0) {
      throw new Error(`Increase package.json version above the latest release (${latestVersion}) before publishing.`);
    }
    console.log(`Version ${packageJson.version} is newer than the latest release ${latestVersion}.`);
  } catch (error) {
    console.error(`Release preflight failed: ${error.message}`);
    process.exitCode = 1;
  }
})();
