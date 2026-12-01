#!/usr/bin/env node
"use strict";

const fs = require("fs");
const { resolveLogFile } = require("../src/services/log-file");

function usage() {
  console.log(`Tail the API's recent logs.

Usage: npm run logs -- [options]

Options:
  -n, --lines <n>     Lines to show (default 200)
  -f, --follow        Keep printing new lines as they are written
  -g, --grep <text>   Only show lines containing text (case-insensitive)
      --file <path>   Log file to read (default KABBAK_LOG_FILE or storage/logs/api.log)
      --remote        Read the running API's in-memory log buffer instead
      --api-url <url> API base URL for --remote (default KABBAK_API_URL or 127.0.0.1:PORT)
      --key <key>     Admin API key for --remote (default KABBAK_ADMIN_API_KEY / KABBAK_API_KEY)
  -h, --help          Show this help

The on-disk log is capped (KABBAK_LOG_MAX_BYTES, default 1 MB) and rotated to
<file>.1, so it survives a crash without filling the disk. Disable it with
KABBAK_LOG_TO_FILE=0.`);
}

function parseArgs(argv) {
  const options = { lines: 200, follow: false, grep: "", file: "", remote: false, apiUrl: "", key: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "-n":
      case "--lines":
        options.lines = Math.max(1, Number(next()) || 200);
        break;
      case "-f":
      case "--follow":
        options.follow = true;
        break;
      case "-g":
      case "--grep":
        options.grep = String(next() || "").trim();
        break;
      case "--file":
        options.file = String(next() || "").trim();
        break;
      case "--remote":
        options.remote = true;
        break;
      case "--api-url":
        options.apiUrl = String(next() || "").trim();
        break;
      case "--key":
        options.key = String(next() || "").trim();
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        if (arg && !arg.startsWith("-")) {
          options.lines = Math.max(1, Number(arg) || options.lines);
        }
        break;
    }
  }
  return options;
}

function readLocal(file, { lines, grep }) {
  const candidates = [];
  if (fs.existsSync(`${file}.1`)) candidates.push(`${file}.1`);
  if (fs.existsSync(file)) candidates.push(file);
  if (!candidates.length) {
    return null;
  }
  let rows = [];
  for (const target of candidates) {
    try {
      if (fs.statSync(target).size > 10 * 1024 * 1024) continue;
      rows = rows.concat(fs.readFileSync(target, "utf8").split(/\r?\n/).filter(Boolean));
    } catch (_error) {}
  }
  if (grep) {
    const needle = grep.toLowerCase();
    rows = rows.filter((row) => row.toLowerCase().includes(needle));
  }
  return rows.slice(-lines);
}

async function fetchRemote({ apiUrl, key, lines, grep }) {
  const base = String(apiUrl || "").replace(/\/+$/, "");
  const response = await fetch(`${base}/api/v1/admin/logs?limit=${encodeURIComponent(lines)}`, {
    headers: { "x-api-key": key, accept: "application/json" }
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}${body ? `: ${body.slice(0, 180)}` : ""}`);
  }
  const payload = await response.json().catch(() => null);
  let rows = (payload?.data?.entries || []).map((entry) => (
    `${entry.timestamp || ""} ${String(entry.level || "info").toUpperCase()} ${entry.message || ""}`.trim()
  ));
  if (grep) {
    const needle = grep.toLowerCase();
    rows = rows.filter((row) => row.toLowerCase().includes(needle));
  }
  return rows.slice(0, lines).reverse();
}

function followLocal(file, { grep }) {
  let offset = 0;
  try {
    offset = fs.statSync(file).size;
  } catch (_error) {
    offset = 0;
  }
  const needle = grep ? grep.toLowerCase() : "";
  const timer = setInterval(() => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (_error) {
      return;
    }
    if (stat.size < offset) {
      offset = 0;
    }
    if (stat.size === offset) {
      return;
    }
    const stream = fs.createReadStream(file, { start: offset, end: stat.size - 1, encoding: "utf8" });
    let buffer = "";
    stream.on("data", (chunk) => { buffer += chunk; });
    stream.on("end", () => {
      offset = stat.size;
      buffer.split(/\r?\n/).filter(Boolean).forEach((line) => {
        if (!needle || line.toLowerCase().includes(needle)) console.log(line);
      });
    });
    stream.on("error", () => {});
  }, 1000);
  process.on("SIGINT", () => {
    clearInterval(timer);
    process.exit(0);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  const file = options.file || resolveLogFile();

  if (options.remote) {
    const apiUrl = options.apiUrl
      || String(process.env.KABBAK_API_URL || "").trim()
      || String(process.env.KABBAK_PUBLIC_API_URL || "").trim()
      || `http://127.0.0.1:${process.env.PORT || 3100}`;
    const key = options.key
      || String(process.env.KABBAK_ADMIN_API_KEY || "").trim()
      || String(process.env.KABBAK_API_KEY || "").trim();
    if (!key) {
      console.error("--remote needs an admin key: set KABBAK_ADMIN_API_KEY (or KABBAK_API_KEY) or pass --key.");
      process.exitCode = 1;
      return;
    }
    try {
      const rows = await fetchRemote({ apiUrl, key, lines: options.lines, grep: options.grep });
      rows.forEach((row) => console.log(row));
      if (!rows.length) console.error("(no matching log entries)");
      return;
    } catch (error) {
      console.error(`Remote logs unavailable (${error.message}); showing the local log file instead.`);
    }
  }

  const rows = readLocal(file, { lines: options.lines, grep: options.grep });
  if (rows == null) {
    console.error(`No log file at ${file} yet. It is written while the API runs (KABBAK_LOG_FILE overrides the path).`);
    process.exitCode = 1;
    return;
  }
  rows.forEach((row) => console.log(row));
  if (options.follow) {
    followLocal(file, { grep: options.grep });
  }
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
