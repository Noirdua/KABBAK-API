/* A text drop file in imports/text that the importer skips (malformed manifest,
 * duplicate id, missing input) stays on disk. It must not count as "pending"
 * forever, or every API start runs a full migration. Once a migration has run,
 * the leftover file is recorded with its size/mtime and ignored until it
 * changes. */
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createIsolatedApi } = require("./helpers/isolated-api");

let isolated;
let bootstrap;
let dropDir;

before(() => {
  isolated = createIsolatedApi();
  bootstrap = isolated.load("services/storage-bootstrap");
  dropDir = path.join(isolated.root, "imports", "text");
  fs.mkdirSync(dropDir, { recursive: true });
});
after(() => isolated?.cleanup());

const quiet = { warn() {} };

describe("skipped text drop files", () => {
  test("a leftover file is pending until a migration records it, then only again after it changes", async () => {
    fs.writeFileSync(path.join(dropDir, "broken.manifest.json"), "{ not json");
    assert.deepEqual(await bootstrap.listPendingTextImports(), ["broken.manifest.json"]);

    await bootstrap.recordSkippedTextImports(quiet);
    assert.deepEqual(await bootstrap.listPendingTextImports(), [], "recorded leftover must not be pending");

    // Still ignored on a later start.
    assert.deepEqual(await bootstrap.listPendingTextImports(), []);

    // Editing the file changes size/mtime, so it is retried.
    fs.writeFileSync(path.join(dropDir, "broken.manifest.json"), '{ "id": "broken", "fixed": true }');
    assert.deepEqual(await bootstrap.listPendingTextImports(), ["broken.manifest.json"]);
  });

  test("a new drop file is pending even when another leftover is recorded", async () => {
    await bootstrap.recordSkippedTextImports(quiet);
    fs.writeFileSync(path.join(dropDir, "new-book.txt"), "hello");
    assert.deepEqual(await bootstrap.listPendingTextImports(), ["new-book.txt"]);
  });

  test("removing the leftover clears the record", async () => {
    fs.rmSync(path.join(dropDir, "broken.manifest.json"));
    fs.rmSync(path.join(dropDir, "new-book.txt"));
    await bootstrap.recordSkippedTextImports(quiet);
    assert.deepEqual(await bootstrap.listPendingTextImports(), []);
    assert.equal(fs.existsSync(path.join(isolated.root, "storage", "runtime", "text-import-skipped.json")), false);
  });
});
