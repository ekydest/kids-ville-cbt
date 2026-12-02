const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeCloudApiUrl } = require("../electron/cloud-api-url");

test("normalizes a public HTTPS API origin", () => {
  assert.equal(normalizeCloudApiUrl("https://api.example.com/"), "https://api.example.com");
  assert.equal(normalizeCloudApiUrl("https://api.example.com:8443"), "https://api.example.com:8443");
});

test("rejects insecure, local, and private-address API URLs", () => {
  for (const url of [
    "http://api.example.com",
    "https://localhost",
    "https://school.local",
    "https://school.lan",
    "https://192.168.1.20",
    "https://[::1]",
    "https://api.example.com/path",
    "https://user:password@api.example.com",
    "https://api.example.com?token=secret"
  ]) {
    assert.equal(normalizeCloudApiUrl(url), "", `Expected ${url} to be rejected`);
  }
});
