"use strict";

const fs = require("fs");
const path = require("path");
const express = require("express");

const { createHttpError, createNotFoundError } = require("../lib/http-errors");
const {
  appendPluginLog,
  listInstalledPlugins,
  readPluginConfig,
  resolvePluginDataDir,
  resolvePluginRoot,
  writePluginConfig
} = require("./dlc-catalog");

// DLC plugins are normally browser-only. A plugin can opt into contributing
// Express routes by declaring a `server` entry in its manifest, e.g.
//   "server": { "entry": "server.js" }
// The entry must export `register(router, ctx)` (or be that function directly).
// Plugins are operator-installed code, so they are trusted, but we still keep
// the entry inside the plugin directory and isolate load failures.
let loadedServers = new Map();
let loadedPolicies = new Map();
let loadedAt = 0;

// ---------------------------------------------------------------------------
// Route auth policy. Plugin server routes require an API key by default (same
// check as the core API). A plugin opts specific routes into public access
// with `publicRoutes` in its manifest, e.g.
//   "publicRoutes": ["POST /webhook", "GET /demo-access", "/status/*"]
// Each entry is "[METHOD ]/path"; a path segment ":name" matches one segment
// and a trailing "/*" matches the path and everything under it. Objects
// ({ "method": "POST", "path": "/webhook" }) are accepted too.
//
// Compatibility: KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES=1 (or a comma-separated
// list of plugin names) restores the old behaviour where every route of those
// plugins is reachable without a key and the plugin enforces auth itself.
// ---------------------------------------------------------------------------
function normalizeRoutePath(value) {
  let text = String(value || "").trim();
  if (!text.startsWith("/")) text = `/${text}`;
  if (text.length > 1) text = text.replace(/\/+$/, "");
  return text;
}

function parsePublicRoute(entry) {
  let method = "";
  let routePath = "";
  if (typeof entry === "string") {
    const parts = entry.trim().split(/\s+/);
    if (parts.length >= 2) {
      method = parts[0];
      routePath = parts.slice(1).join(" ");
    } else {
      routePath = parts[0] || "";
    }
  } else if (entry && typeof entry === "object") {
    method = String(entry.method || "");
    routePath = String(entry.path || "");
  }
  if (!String(routePath).trim()) return null;
  method = method.trim().toUpperCase();
  if (method === "*" || method === "ALL" || method === "ANY") method = "";
  const normalized = normalizeRoutePath(routePath);
  const wildcard = normalized === "/*" || normalized.endsWith("/*");
  const base = wildcard ? normalized.slice(0, -2) : normalized;
  return {
    method,
    wildcard,
    segments: base.split("/").filter(Boolean)
  };
}

function parsePublicRoutes(manifest) {
  const raw = manifest?.publicRoutes;
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  return list.map(parsePublicRoute).filter(Boolean);
}

function routeMatches(rule, method, requestPath) {
  const verb = String(method || "").toUpperCase();
  if (rule.method && rule.method !== verb && !(rule.method === "GET" && verb === "HEAD")) {
    return false;
  }
  const segments = normalizeRoutePath(requestPath).split("/").filter(Boolean);
  if (rule.wildcard ? segments.length < rule.segments.length : segments.length !== rule.segments.length) {
    return false;
  }
  return rule.segments.every((segment, index) => segment.startsWith(":") || segment === segments[index]);
}

function isPublicPluginRoute(rules, method, requestPath) {
  if (String(method || "").toUpperCase() === "OPTIONS") return true;
  return (rules || []).some((rule) => routeMatches(rule, method, requestPath));
}

function legacyPublicPluginNames(env = process.env) {
  const raw = String(env.KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES || "").trim();
  if (!raw || raw === "0" || /^(false|no|off)$/i.test(raw)) return { all: false, names: new Set() };
  if (/^(1|true|yes|on|all|\*)$/i.test(raw)) return { all: true, names: new Set() };
  return { all: false, names: new Set(raw.split(",").map((name) => name.trim()).filter(Boolean)) };
}

function isLegacyPublicPlugin(name, env = process.env) {
  const legacy = legacyPublicPluginNames(env);
  return legacy.all || legacy.names.has(String(name || ""));
}

// Evict every cached module inside a plugin directory so a reload actually
// re-reads the plugin's own helper modules (not just its entry file).
function evictPluginModules(pluginDir) {
  const prefix = pluginDir + path.sep;
  for (const key of Object.keys(require.cache)) {
    const filename = require.cache[key]?.filename;
    if (filename && (filename === pluginDir || filename.startsWith(prefix))) {
      delete require.cache[key];
    }
  }
}

function apiRoot() {
  return path.resolve(__dirname, "..", "..");
}

function normalizeServerEntry(manifest) {
  const server = manifest?.server ?? manifest?.api ?? null;
  if (typeof server === "string") {
    return server.trim();
  }
  if (server && typeof server === "object" && typeof server.entry === "string") {
    return server.entry.trim();
  }
  return "";
}

function readManifest(rootDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(rootDir, "manifest.json"), "utf8"));
  } catch (_error) {
    return null;
  }
}

function buildContext(name, rootDir) {
  const root = apiRoot();
  const dataDir = resolvePluginDataDir(name);
  return {
    name,
    // Stock code lives in rootDir (pull-only checkout); operator data lives in
    // dataDir (storage, never published).
    rootDir,
    dataDir,
    mediaDir: path.join(dataDir, "media"),
    apiRoot: root,
    logger: console,
    readConfig() {
      return readPluginConfig(name);
    },
    writeConfig(config) {
      return writePluginConfig(name, config);
    },
    log(level, message, details) {
      const LEVELS = new Set(["debug", "info", "warn", "error"]);
      let resolvedLevel = String(level || "info").toLowerCase();
      let text = message;
      let extra = details;
      if (!LEVELS.has(resolvedLevel)) {
        // log("message") or log("message", details)
        extra = message && typeof message === "object" ? message : details;
        text = level;
        resolvedLevel = "info";
      }
      const out = String(text == null ? "" : text);
      try {
        appendPluginLog(name, { level: resolvedLevel, message: out, details: extra });
      } catch (_error) {}
      const method = resolvedLevel === "error" ? "error" : (resolvedLevel === "warn" ? "warn" : "log");
      console[method](`[plugins:${name}] ${out}`);
    },
    createHttpError,
    createNotFoundError,
    // Generic messaging surface. Message shape:
    //   { title, description, kind, attachments, visibility, publishAt, expiresAt, requiresAck }
    inbox: {
      // Deliver to one user's inbox (reports, alerts, follow-ups).
      send(clientId, message, options) {
        const { addProfileMessage } = require("./profile-service");
        return addProfileMessage(String(clientId || "").trim(), message, { sender: `plugin:${name}` }, options);
      },
      // Deliver to every user's inbox at once.
      broadcast(message) {
        const { createBroadcast } = require("./message-store");
        return createBroadcast(message, { sender: `plugin:${name}` });
      },
      // Read one message from a user's inbox (owner-scoped).
      listFor(clientId, options) {
        const { listProfileMessages } = require("./profile-service");
        return listProfileMessages(String(clientId || "").trim(), options);
      }
    },
    // Public/private share links backed by a profile.
    links: {
      create(clientId, link, options) {
        const { createProfileLink } = require("./profile-service");
        return createProfileLink(String(clientId || "").trim(), link, options);
      }
    },
    // The user set, for fan-out jobs (daily reports, etc.).
    users: {
      list(options) {
        const { listProfileClientIds } = require("./profile-service");
        return listProfileClientIds(options);
      }
    },
    games: {
      register(definition) {
        const { registerGame } = require("./game-service");
        return registerGame(definition, { pluginName: name });
      }
    },
    schedule: {
      daily(jobId, hour, run, { minute = 0 } = {}) {
        const { registerJob } = require("./scheduler");
        return registerJob(`plugin:${name}:${jobId}`, { kind: "daily", hour, minute, run });
      },
      interval(jobId, intervalMs, run) {
        const { registerJob } = require("./scheduler");
        return registerJob(`plugin:${name}:${jobId}`, { kind: "interval", intervalMs, run });
      },
      cancel(jobId) {
        const { cancelJob } = require("./scheduler");
        return cancelJob(`plugin:${name}:${jobId}`);
      },
      list() {
        const { listJobs } = require("./scheduler");
        return listJobs().filter((job) => job.id.startsWith(`plugin:${name}:`));
      }
    },
    // Trusted helper so a plugin can reuse the API's own services/middleware.
    requireApi(relativePath) {
      const resolved = path.resolve(root, String(relativePath || ""));
      const relative = path.relative(root, resolved);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("Plugin server module path must stay inside the API root.");
      }
      return require(resolved);
    }
  };
}

function loadPluginServer(plugin, log) {
  const root = resolvePluginRoot(plugin.name);
  const manifest = readManifest(root.dir);
  const entry = normalizeServerEntry(manifest);
  if (!entry) {
    return null;
  }

  const pluginDir = path.resolve(root.dir);
  const entryPath = path.resolve(pluginDir, entry);
  if (entryPath !== pluginDir && !entryPath.startsWith(pluginDir + path.sep)) {
    log(`[plugins] refusing server entry outside plugin dir: ${plugin.name}`);
    return null;
  }
  if (!fs.existsSync(entryPath)) {
    log(`[plugins] server entry not found for ${plugin.name}: ${entry}`);
    return null;
  }

  try {
    evictPluginModules(pluginDir);
    const mod = require(entryPath);
    const register = typeof mod === "function" ? mod : mod?.register;
    if (typeof register !== "function") {
      log(`[plugins] ${plugin.name} server entry does not export register().`);
      return null;
    }
    const router = express.Router();
    // Clear this plugin's previously-registered jobs so a reload re-registers
    // cleanly instead of stacking duplicates.
    try {
      const { cancelJobsForPrefix } = require("./scheduler");
      cancelJobsForPrefix(`plugin:${plugin.name}:`);
    } catch (_error) {}
    try {
      const { unregisterPluginGames } = require("./game-service");
      unregisterPluginGames(plugin.name);
    } catch (_error) {}
    register(router, buildContext(plugin.name, root.dir));
    log(`[plugins] server routes loaded for ${plugin.name}.`);
    return router;
  } catch (error) {
    try {
      appendPluginLog(plugin.name, { level: "error", message: `failed to load server routes: ${error.message}` });
    } catch (_error) {}
    log(`[plugins] failed to load server routes for ${plugin.name}: ${error.message}`);
    return null;
  }
}

function reloadPluginServers({ log = () => {} } = {}) {
  try {
    const { unregisterPluginGames } = require("./game-service");
    unregisterPluginGames();
  } catch (_error) {}
  loadedServers = new Map();
  loadedPolicies = new Map();
  loadedAt = Date.now();
  listInstalledPlugins().forEach((plugin) => {
    const router = loadPluginServer(plugin, log);
    if (router) {
      loadedServers.set(plugin.name, router);
      const manifest = readManifest(resolvePluginRoot(plugin.name).dir);
      const rules = parsePublicRoutes(manifest);
      loadedPolicies.set(plugin.name, rules);
      if (isLegacyPublicPlugin(plugin.name)) {
        log(`[plugins] WARNING: ${plugin.name} server routes are PUBLIC (KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES). Add "publicRoutes" to its manifest and remove the override.`);
      } else if (rules.length) {
        log(`[plugins] ${plugin.name} public routes: ${(Array.isArray(manifest.publicRoutes) ? manifest.publicRoutes : [manifest.publicRoutes]).map((entry) => (typeof entry === "string" ? entry : `${entry.method || "*"} ${entry.path}`)).join(", ")}`);
      }
    }
  });
  return [...loadedServers.keys()];
}

function getPluginServer(name) {
  if (!loadedAt) {
    reloadPluginServers({ log: () => {} });
  }
  return loadedServers.get(String(name || "")) || null;
}

function pluginServerHealth() {
  return {
    loaded: loadedAt > 0,
    plugins: [...loadedServers.keys()]
  };
}

function createPluginServerDispatch() {
  return (request, response, next) => {
    const name = String(request.params?.pluginName || "").trim();
    const router = getPluginServer(name);
    if (!router) {
      next(createNotFoundError("plugin_server_not_found", `No server routes for plugin '${name}'.`));
      return;
    }
    if (isLegacyPublicPlugin(name) || isPublicPluginRoute(loadedPolicies.get(name), request.method, request.path)) {
      router(request, response, next);
      return;
    }
    // Default: the same API-key check as the core protected routes.
    const { requireApiKey } = require("../middleware/api-key");
    requireApiKey(request, response, (error) => {
      if (error) {
        next(error);
        return;
      }
      router(request, response, next);
    });
  };
}

module.exports = {
  createPluginServerDispatch,
  isLegacyPublicPlugin,
  isPublicPluginRoute,
  parsePublicRoutes,
  getPluginServer,
  pluginServerHealth,
  reloadPluginServers
};
