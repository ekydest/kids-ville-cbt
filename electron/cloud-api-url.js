const { isIP } = require("node:net");

function normalizeCloudApiUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim());
    const hostname = url.hostname.toLowerCase();
    const ipAddress = hostname.replace(/^\[|\]$/g, "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      isIP(ipAddress) ||
      !hostname.includes(".") ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".lan") ||
      hostname.endsWith(".internal")
    ) return "";
    return url.origin;
  } catch (_) {
    return "";
  }
}

module.exports = { normalizeCloudApiUrl };
