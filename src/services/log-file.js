/* log-file.js — capped on-disk mirror of the in-memory log ring buffer.
 * The Admin panel reads the ring buffer; this file lets an operator tail the
 * API's recent logs (and see what happened before a crash) with `npm run logs`.
 */
const fs = require("fs");
const path = require("path");
const { storageRoot } = require("../config/paths");

const DEFAULT_MAX_BYTES = 1024 * 1024;

function resolveLogFile() {
  const custom = String(process.env.KABBAK_LOG_FILE || "").trim();
  return custom || path.join(storageRoot, "logs", "api.log");
}

function maxBytes() {
  const value = Number(process.env.KABBAK_LOG_MAX_BYTES);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_BYTES;
}

let queue = Promise.resolve();
let sizeCache = null;
let pending = 0;
const MAX_PENDING_WRITES = 1000;

function readSize(file) {
  if (sizeCache != null) {
    return sizeCache;
  }
  try {
    sizeCache = fs.statSync(file).size;
  } catch (_error) {
    sizeCache = 0;
  }
  return sizeCache;
}

function appendLogLine(level, message) {
  if (String(process.env.KABBAK_LOG_TO_FILE || "") === "0") {
    return;
  }
  const text = String(message == null ? "" : message);
  if (!text) {
    return;
  }
  const file = resolveLogFile();
  const line = `${new Date().toISOString()} ${String(level || "info").toUpperCase()} ${text}\n`;
  const bytes = Buffer.byteLength(line);
  const max = maxBytes();

  if (pending >= MAX_PENDING_WRITES) {
    return queue;
  }
  pending += 1;
  queue = queue.then(async () => {
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      let size = readSize(file);
      if (size > 0 && size + bytes > max) {
        try {
          fs.renameSync(file, `${file}.1`);
        } catch (_error) {}
        size = 0;
      }
      await fs.promises.appendFile(file, line);
      sizeCache = size + bytes;
    } catch (_error) {
      // Logging must never take the API down.
    }
  }).finally(() => {
    pending -= 1;
  });

  return queue;
}

module.exports = {
  appendLogLine,
  resolveLogFile,
  maxBytes
};
