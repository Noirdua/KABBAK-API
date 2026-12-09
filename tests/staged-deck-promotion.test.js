/* A DLC deck that is installed while a hot reload is running, or that is staged
 * after the snapshot finished, must still be imported:
 *  - hot-reload requests during a run schedule one follow-up run (they used to
 *    join the in-flight run, which was already past the deck import step);
 *  - startup treats staged decks (imports/decks/<name>/deck.json) as pending
 *    even though the snapshot file is newer than the staged folder. */
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createIsolatedApi } = require("./helpers/isolated-api");

let isolated;
let bootstrap;

before(() => {
  isolated = createIsolatedApi();
  bootstrap = isolated.load("services/storage-bootstrap");
});
after(() => isolated?.cleanup());

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

describe("hot reload coalescing", () => {
  test("a request during a running reload triggers exactly one more run", async () => {
    const log = [];
    let release;
    const first = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const start = bootstrap.createCoalescingRunner(async () => {
      calls += 1;
      const id = calls;
      log.push(`start${id}`);
      if (id === 1) await first;
      log.push(`end${id}`);
    });
    const a = start();                // uninstall -> reload 1 starts
    await tick();
    const b = start();                // install while reload 1 runs
    const c = start();                // another request: shares the follow-up
    release();
    await Promise.all([a, b, c]);
    assert.equal(calls, 2, "install must get its own run");
    assert.deepEqual(log, ["start1", "end1", "start2", "end2"]);
  });

  test("idle requests run once each; a failing run is returned, not thrown, and the next request still runs", async () => {
    let calls = 0;
    const start = bootstrap.createCoalescingRunner(async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
    });
    const first = await start();
    assert.match(String(first?.message), /boom/);
    await start();
    assert.equal(calls, 2);
  });
});

describe("pending deck imports", () => {
  test("lists staged decks that have a deck.json, ignores the rest", async () => {
    const dir = path.join(isolated.root, "imports", "decks");
    fs.mkdirSync(path.join(dir, "Sola Busca"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Sola Busca", "deck.json"), "{}");
    fs.mkdirSync(path.join(dir, "No Manifest"), { recursive: true });
    fs.writeFileSync(path.join(dir, "No Manifest", "00.webp"), "x");
    fs.mkdirSync(path.join(dir, "_hidden"), { recursive: true });
    fs.writeFileSync(path.join(dir, "_hidden", "deck.json"), "{}");
    assert.deepEqual(await bootstrap.listPendingDeckImports(), ["Sola Busca"]);
  });

  test("a staged deck is pending even when it is older than the snapshot", async () => {
    const deck = path.join(isolated.root, "imports", "decks", "Sola Busca");
    const old = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(deck, old, old);
    fs.utimesSync(path.join(deck, "deck.json"), old, old);
    assert.deepEqual(await bootstrap.listPendingDeckImports(), ["Sola Busca"]);
  });

  test("empty or missing imports/decks has nothing pending", async () => {
    fs.rmSync(path.join(isolated.root, "imports", "decks"), { recursive: true, force: true });
    assert.deepEqual(await bootstrap.listPendingDeckImports(), []);
  });
});

describe("pending text and reference imports", () => {
  test("lists staged text manifests and txt drops, ignores the rest", async () => {
    const dir = path.join(isolated.root, "imports", "text");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "kjv.manifest.json"), "{}");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    fs.writeFileSync(path.join(dir, "README.md"), "keep");
    fs.writeFileSync(path.join(dir, "_draft.txt"), "skip");
    assert.deepEqual(await bootstrap.listPendingTextImports(), ["kjv.manifest.json", "notes.txt"]);
  });

  test("lists staged references that have a reference.json", async () => {
    const dir = path.join(isolated.root, "imports", "references", "Hebrew Lexicon");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "reference.json"), "{}");
    fs.mkdirSync(path.join(isolated.root, "imports", "references", "Empty"), { recursive: true });
    assert.deepEqual(await bootstrap.listPendingReferenceImports(), ["Hebrew Lexicon"]);
  });
});
