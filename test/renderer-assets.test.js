const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { fileURLToPath, pathToFileURL } = require("node:url");

const rendererPath = path.join(__dirname, "..", "public", "index.html");
const rendererHtml = fs.readFileSync(rendererPath, "utf8");
const rendererUrl = pathToFileURL(rendererPath);

test("local renderer assets resolve beside the file-loaded HTML", () => {
  const references = [...rendererHtml.matchAll(/(?:href|src)=["']([^"']+)["']/g)]
    .map((match) => match[1])
    .filter((reference) => !/^(?:[a-z]+:|#|\/\/)/i.test(reference));

  assert.ok(references.length > 0);
  for (const reference of references) {
    const assetUrl = new URL(reference, rendererUrl);
    assert.equal(assetUrl.protocol, "file:");
    assert.doesNotThrow(() => fs.accessSync(fileURLToPath(assetUrl)));
  }
});