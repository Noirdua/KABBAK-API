const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const {
  sourceTextImportRoot,
  sourceDataRoot,
  sourceDecksRoot,
  sourceRuntimeAppRoot,
  databasePath,
  dataRoot,
  deckRegistryPath,
  managedApiClientsPath,
  runtimeAppRoot,
  decksImportRoot,
  textImportRoot,
  referencesImportRoot,
  runtimeRoot
} = require("../config/paths");
const {
  getTextSourceDefinitions,
  getTextReferenceDefinitions
} = require("../config/text-sources");

const apiRoot = path.resolve(__dirname, "..", "..");
const migrationScriptPath = path.join(apiRoot, "scripts", "migrate-data-to-sqlite.js");

const runtimeFiles = [
  "tarot-database-builders.js",
  "tarot-database-assembly.js",
  "tarot-database.js",
  "ui-tarot-relations.js",
  "quiz-plugin-helpers.js",
  "quiz-connections.js"
];

const requiredStoragePaths = [
  databasePath,
  path.join(dataRoot, "MANIFEST.json"),
  deckRegistryPath,
  managedApiClientsPath,
  ...runtimeFiles.map((fileName) => path.join(runtimeAppRoot, fileName))
];

const STORAGE_STATUS_CACHE_TTL_MS = 120 * 1000;
let storageStatusCache = {
  expiresAtMs: 0,
  value: null,
  pendingPromise: null
};

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectLatestMtimeMs(targetPath, options = {}) {
  const stats = await fs.stat(targetPath);
  let latestMtimeMs = stats.mtimeMs;

  if (!stats.isDirectory()) {
    return latestMtimeMs;
  }

  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name);
    // Shallow mode stats only the top-level entries — enough to notice
    // content being added/removed without walking entire trees (the DLC
    // checkout and deck folders can contain thousands of files).
    if (options.shallow && entry.isDirectory()) {
      try {
        const childStats = await fs.stat(childPath);
        if (childStats.mtimeMs > latestMtimeMs) {
          latestMtimeMs = childStats.mtimeMs;
        }
      } catch (_error) {
        // Unreadable entry: ignore.
      }
      continue;
    }

    const childMtimeMs = await collectLatestMtimeMs(childPath, options);
    if (childMtimeMs > latestMtimeMs) {
      latestMtimeMs = childMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function getSourceLatestMtimeMs() {
  const textSourceDefinitions = getTextSourceDefinitions();
  const textReferenceDefinitions = getTextReferenceDefinitions();
  // The DLC checkout (plugins, plugin data, and DLC decks/texts) is served
  // live by the catalog and is never read by the migration, so editing a
  // plugin (CSS/JS/manifest) must not invalidate the snapshot. DLC content is
  // applied with the explicit hot reload (POST /admin/dlc/reload).
  const sourceTargets = [
    sourceDataRoot,
    sourceTextImportRoot,
    sourceDecksRoot,
    decksImportRoot,
    textImportRoot,
    ...textSourceDefinitions.map((entry) => entry.filePath),
    ...textReferenceDefinitions.map((entry) => entry.filePath),
    ...runtimeFiles.map((fileName) => path.join(sourceRuntimeAppRoot, fileName))
  ];

  let latestMtimeMs = 0;
  for (const sourceTarget of sourceTargets) {
    const sourceExists = await pathExists(sourceTarget);
    if (!sourceExists) {
      continue;
    }

    // Large import folders only need a top-level scan to notice new content
    // without walking every deck/text file on each status check.
    const shallowScan = path.resolve(sourceTarget) === path.resolve(decksImportRoot)
      || path.resolve(sourceTarget) === path.resolve(textImportRoot);
    const currentMtimeMs = await collectLatestMtimeMs(sourceTarget, {
      shallow: shallowScan
    });
    if (currentMtimeMs > latestMtimeMs) {
      latestMtimeMs = currentMtimeMs;
    }
  }

  return latestMtimeMs;
}

async function resolveDatabasePath() {
  const markerPath = databasePath + ".active";
  try {
    const activePath = (await fs.readFile(markerPath, "utf8")).trim();
    if (activePath) {
      try {
        await fs.access(activePath);
        return activePath;
      } catch {}
    }
  } catch {}

  try {
    await fs.access(databasePath);
    return databasePath;
  } catch {
    return databasePath;
  }
}

// Deck folders staged by a DLC install (imports/decks/<name>/deck.json). The
// migration copies each one into source/ and deletes it from imports/, so any
// that are still here have NOT been imported yet, no matter how new the
// snapshot file is. (A snapshot that finishes after a deck was staged is newer
// than the staged folder, which used to make the deck stay "staged" forever.)
async function listPendingDeckImports() {
  let entries = [];
  try {
    entries = await fs.readdir(decksImportRoot, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
  const pending = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (await pathExists(path.join(decksImportRoot, entry.name, "deck.json"))) {
      pending.push(entry.name);
    }
  }
  return pending.sort();
}

// Files in imports/text that a migration looked at but could not import are
// recorded here with the size/mtime they had at that time. They are not
// "pending" any more, so a skipped file no longer triggers a full migration on
// every start; editing the file (size or mtime changes) makes it pending again.
const skippedTextLedgerPath = path.join(runtimeRoot, "text-import-skipped.json");

function isTextDropFile(entry) {
  if (!entry.isFile() || entry.name.startsWith(".") || entry.name.startsWith("_")) return false;
  const lower = entry.name.toLowerCase();
  return lower.endsWith(".manifest.json") || lower.endsWith(".txt");
}

async function readSkippedTextLedger() {
  try {
    const parsed = JSON.parse(await fs.readFile(skippedTextLedgerPath, "utf8"));
    return parsed && typeof parsed.files === "object" && parsed.files ? parsed.files : {};
  } catch (_error) {
    return {};
  }
}

async function listTextDropFiles() {
  let entries = [];
  try {
    entries = await fs.readdir(textImportRoot, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!isTextDropFile(entry)) continue;
    try {
      const stat = await fs.stat(path.join(textImportRoot, entry.name));
      files.push({ name: entry.name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
    } catch (_error) {
      // Removed between readdir and stat.
    }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

function sameStamp(record, file) {
  return Boolean(record) && record.size === file.size && record.mtimeMs === file.mtimeMs;
}

async function listPendingTextImports() {
  const files = await listTextDropFiles();
  if (!files.length) return [];
  const ledger = await readSkippedTextLedger();
  return files.filter((file) => !sameStamp(ledger[file.name], file)).map((file) => file.name);
}

// Called after a migration run. Whatever is still in imports/text was not
// imported by this run, so record it (and warn once per file version).
async function recordSkippedTextImports(logger = console) {
  const files = await listTextDropFiles();
  const previous = await readSkippedTextLedger();
  const next = {};
  for (const file of files) {
    next[file.name] = { size: file.size, mtimeMs: file.mtimeMs };
    if (!sameStamp(previous[file.name], file)) {
      logger.warn(`[storage] Text drop file '${file.name}' was not imported by the migration and is left in imports/text. Fix or remove it; it will be retried if it changes.`);
    }
  }
  try {
    if (Object.keys(next).length) {
      await fs.mkdir(path.dirname(skippedTextLedgerPath), { recursive: true });
      await fs.writeFile(skippedTextLedgerPath, `${JSON.stringify({ files: next }, null, 2)}\n`, "utf8");
    } else {
      await fs.rm(skippedTextLedgerPath, { force: true });
    }
  } catch (error) {
    logger.warn(`[storage] Could not update the skipped text-import record: ${error?.message || error}`);
  }
}

async function listPendingReferenceImports() {
  let entries = [];
  try {
    entries = await fs.readdir(referencesImportRoot, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
  const pending = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (await pathExists(path.join(referencesImportRoot, entry.name, "reference.json"))) {
      pending.push(entry.name);
    }
  }
  return pending.sort();
}

async function computeStorageStatus() {
  const tmpDatabasePath = databasePath + ".tmp";
  const dbExists = await pathExists(databasePath);

  if (!dbExists && await pathExists(tmpDatabasePath)) {
    try {
      await fs.rename(tmpDatabasePath, databasePath);
      console.log("[storage] Recovered pending database from previous migration attempt.");
    } catch (renameError) {
      return {
        ready: false,
        reason: `Cannot recover pending database: ${renameError.message}.`
      };
    }
  }

  const resolvedDbPath = await resolveDatabasePath();

  for (const targetPath of requiredStoragePaths) {
    const checkPath = targetPath === databasePath ? resolvedDbPath : targetPath;
    if (!await pathExists(checkPath)) {
      return {
        ready: false,
        reason: `Missing storage path: ${checkPath}`
      };
    }
  }

  const [databaseStats, sourceLatestMtimeMs] = await Promise.all([
    fs.stat(resolvedDbPath),
    getSourceLatestMtimeMs()
  ]);

  if (sourceLatestMtimeMs > databaseStats.mtimeMs) {
    return {
      ready: false,
      reason: "Source project is newer than the API storage snapshot.",
      sourceLatestMtimeMs,
      snapshotMtimeMs: databaseStats.mtimeMs
    };
  }

  return {
    ready: true,
    sourceLatestMtimeMs,
    snapshotMtimeMs: databaseStats.mtimeMs,
    pendingDeckImports: await listPendingDeckImports(),
    pendingTextImports: await listPendingTextImports(),
    pendingReferenceImports: await listPendingReferenceImports()
  };
}

async function getStorageStatus({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && storageStatusCache.value && storageStatusCache.expiresAtMs > nowMs) {
    return storageStatusCache.value;
  }

  if (!force && storageStatusCache.pendingPromise) {
    return storageStatusCache.pendingPromise;
  }

  const pendingPromise = computeStorageStatus()
    .then((status) => {
      storageStatusCache = {
        expiresAtMs: Date.now() + STORAGE_STATUS_CACHE_TTL_MS,
        value: status,
        pendingPromise: null
      };
      return status;
    })
    .catch((error) => {
      storageStatusCache.pendingPromise = null;
      throw error;
    });

  storageStatusCache.pendingPromise = pendingPromise;
  return pendingPromise;
}

function relayOutput(logger, method, chunk) {
  const text = String(chunk || "").trimEnd();
  if (!text) {
    return;
  }

  text.split(/\r?\n/).forEach((line) => {
    if (line.startsWith("{")) {
      logger[method](line);
      return;
    }
    logger[method](`[storage] ${line}`);
  });
}



// Cap the migration heap to the host. The old fixed 4 GB was fine on a desktop
// but let V8 grow past available RAM on a small box (Raspberry Pi, etc.), so
// the OOM killer took down the process (or the whole machine) mid-migration.
function resolveMigrationHeapMb() {
  const override = Math.round(Number(process.env.KABBAK_MIGRATE_HEAP_MB));
  if (Number.isFinite(override) && override >= 256) {
    return override;
  }
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  return Math.max(512, Math.min(4096, Math.floor(totalMb * 0.6)));
}

async function runMigration(logger = console, { skipThumbs = true, thumbsOnly = false } = {}) {
  const heapMb = resolveMigrationHeapMb();
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const freeMb = Math.floor(os.freemem() / (1024 * 1024));
  logger.log(`[storage] Migration memory: ${heapMb}MB heap (host ${totalMb}MB RAM, ${freeMb}MB free).`);
  await new Promise((resolve, reject) => {
    const args = thumbsOnly
      ? [`--max-old-space-size=${Math.min(heapMb, 2048)}`, migrationScriptPath, "--thumbs-only"]
      : [`--max-old-space-size=${heapMb}`, migrationScriptPath, ...(skipThumbs ? ["--skip-thumbs"] : ["--thumbs"])];
    const child = spawn(process.execPath, args, {
      cwd: apiRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    child.stdout.on("data", (chunk) => relayOutput(logger, "log", chunk));
    child.stderr.on("data", (chunk) => relayOutput(logger, "error", chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`Storage migration failed with exit code ${code}.`));
    });
  });
}

async function ensureStorageReady({ logger = console } = {}) {
  const status = await getStorageStatus();
  const pendingDecks = status.ready ? (status.pendingDeckImports || []) : [];
  const pendingTexts = status.ready ? (status.pendingTextImports || []) : [];
  const pendingReferences = status.ready ? (status.pendingReferenceImports || []) : [];
  if (status.ready && !pendingDecks.length && !pendingTexts.length && !pendingReferences.length) {
    return status;
  }
  if (status.ready) {
    // Fresh snapshot, but DLC content is still waiting in imports/. Import it
    // now instead of leaving it staged. The snapshot itself is usable, so a
    // problem here must not stop startup.
    const waiting = [
      pendingDecks.length ? `deck${pendingDecks.length === 1 ? "" : "s"} ${pendingDecks.join(", ")}` : "",
      pendingTexts.length ? `text${pendingTexts.length === 1 ? "" : "s"} ${pendingTexts.join(", ")}` : "",
      pendingReferences.length ? `reference${pendingReferences.length === 1 ? "" : "s"} ${pendingReferences.join(", ")}` : ""
    ].filter(Boolean).join("; ");
    const reason = `DLC content staged but not imported: ${waiting}.`;
    if (!require("./runtime-settings").getRuntimeSettings().autoMigrateEnabled) {
      logger.warn(`[storage] ${reason} Run npm run migrate:data or enable KABBAK_AUTO_MIGRATE to import them.`);
      return status;
    }
    logger.log(`[storage] ${reason} Importing...`);
    try {
      await runMigration(logger);
    } catch (error) {
      logger.error(`[storage] Importing staged decks failed: ${error.message}`);
      return status;
    }
    return getStorageStatus({ force: true });
  }

  if (!require("./runtime-settings").getRuntimeSettings().autoMigrateEnabled) {
    throw new Error(`${status.reason} Run npm run migrate:data or enable KABBAK_AUTO_MIGRATE.`);
  }

  logger.log(`[storage] ${status.reason} Refreshing local storage snapshot...`);
  await runMigration(logger);

  const nextStatus = await getStorageStatus({ force: true });
  if (!nextStatus.ready) {
    throw new Error(`Storage snapshot is still not ready after migration: ${nextStatus.reason}`);
  }

  logger.log("[storage] Local storage snapshot is ready.");
  return nextStatus;
}

// --- Hot reload (DLC install/uninstall without a server restart) -------------

const hotReloadState = {
  state: "idle", // idle | running | done | error
  startedAt: "",
  finishedAt: "",
  message: ""
};

let hotReloadPromise = null;
let thumbPromise = null;
let thumbRerun = false;

function getHotReloadState() {
  return { ...hotReloadState };
}

async function runHotReload({ logger = console } = {}) {
  hotReloadState.state = "running";
  hotReloadState.startedAt = new Date().toISOString();
  hotReloadState.finishedAt = "";
  hotReloadState.message = "Refreshing storage snapshot…";

  try {
    // DLC install/uninstall stages content into imports/; the snapshot must be
    // rebuilt (not just cache-reset) or new decks/texts stay invisible until a
    // full restart. Always migrate so the freshly staged content is indexed.
    await runMigration(logger);
    const nextStatus = await getStorageStatus({ force: true });
    if (!nextStatus.ready) {
      throw new Error(`Storage snapshot is still not ready after migration: ${nextStatus.reason}`);
    }

    // Reopen the database and drop every in-memory cache so requests pick up
    // the freshly migrated snapshot without restarting the process.
    resetDataLoaderCaches();

    // Pick up any DLC plugins that contribute server routes (e.g. demo-users).
    try {
      require("./plugin-servers").reloadPluginServers({ log: (message) => logger.log(message) });
    } catch (_error) {
      // Best-effort: plugin server routes refresh on the next restart otherwise.
    }

    hotReloadState.state = "done";
    hotReloadState.finishedAt = new Date().toISOString();
    hotReloadState.message = "Storage refreshed. Changes are live.";
    logger.log("[storage] Hot reload complete.");
    startBackgroundThumbnails({ logger });
  } catch (error) {
    hotReloadState.state = "error";
    hotReloadState.finishedAt = new Date().toISOString();
    hotReloadState.message = String(error?.message || "Storage reload failed.");
    logger.error(`[storage] Hot reload failed: ${hotReloadState.message}`);
    throw error;
  }
}

function startBackgroundThumbnails({ logger = console } = {}) {
  if (thumbPromise) {
    thumbRerun = true;
    return thumbPromise;
  }

  require("./job-progress").upsertJob("thumbs", {
    state: "running",
    label: "Thumbnails",
    message: "Generating deck thumbnails…"
  });
  logger.log("[storage] Starting background thumbnail generation.");
  thumbPromise = runMigration(logger, { thumbsOnly: true }).then(() => {
    require("./job-progress").upsertJob("thumbs", {
      state: "done",
      label: "Thumbnails",
      message: "Thumbnails ready."
    });
  }).catch((error) => {
    const message = String(error?.message || "Thumbnail generation failed.");
    require("./job-progress").upsertJob("thumbs", {
      state: "error",
      label: "Thumbnails",
      message
    });
    logger.error(`[storage] Thumbnail generation failed: ${message}`);
  }).finally(() => {
    thumbPromise = null;
    if (thumbRerun) {
      thumbRerun = false;
      startBackgroundThumbnails({ logger });
    }
  });
  return thumbPromise;
}

// Runs `run` one at a time. A request that arrives while a run is in flight
// does not join it (that run may already be past the step that would pick up
// the new content); it schedules exactly one more run after it, and every
// request made in the meantime shares that follow-up run.
function createCoalescingRunner(run) {
  let current = null;
  let rerun = false;
  function start() {
    if (current) {
      rerun = true;
      return current;
    }
    current = Promise.resolve()
      .then(run)
      .catch((error) => error)
      .then((result) => {
        current = null;
        if (rerun) {
          rerun = false;
          return start();
        }
        return result;
      });
    return current;
  }
  return start;
}

const startBackgroundHotReload = createCoalescingRunner(() => runHotReload());

// data-loader is required lazily so this module stays loadable during bootstrap.
function resetDataLoaderCaches() {
  try {
    const dataLoader = require("./data-loader");
    if (typeof dataLoader.resetCaches === "function") {
      dataLoader.resetCaches();
    }
  } catch (_error) {}
  try {
    require("./correspondence-store").resetCorrespondenceStore();
  } catch (_error) {}
  try {
    require("./document-slices").resetSliceCache();
  } catch (_error) {}
  try {
    require("./text-search-index").resetTextSearchIndex();
  } catch (_error) {}
  try {
    require("../middleware/static-content-cache").invalidateContentVersionEtag?.();
  } catch (_error) {}
  try {
    require("./tarot-service").resetTarotContextCache?.();
  } catch (_error) {}
  try {
    require("./quiz-service").resetQuizTemplatesCache?.();
  } catch (_error) {}
  try {
    require("./browser-module-runtime").resetRuntimeCaches?.();
  } catch (_error) {}
}

module.exports = {
  createCoalescingRunner,
  ensureStorageReady,
  listPendingDeckImports,
  listPendingReferenceImports,
  listPendingTextImports,
  recordSkippedTextImports,
  getHotReloadState,
  getStorageStatus,
  startBackgroundHotReload,
  startBackgroundThumbnails
};