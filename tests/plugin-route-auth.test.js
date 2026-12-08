/* Plugin hardening: plugin server routes require an API key unless the plugin
 * lists them in manifest `publicRoutes`; KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES
 * restores the old open behaviour; plugin server code is never served as an
 * asset (only client files are). */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createIsolatedApi, listen, request } = require("./helpers/isolated-api");

const ENV_KEYS = [
  "KABBAK_API_CLIENTS", "KABBAK_API_KEYS", "KABBAK_API_KEY", "KABBAK_NO_AUTH", "KABBAK_AUTH_DISABLED",
  "NODE_ENV", "KABBAK_RATE_LIMIT_ALLOWLIST", "KABBAK_RUNTIME_SETTINGS_PATH", "KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES"
];
const KEY = "plugin-route-test-key-0123456789abcdef";
const saved = {};
let isolated;
let server;
let pluginServers;

function writePlugin(root, name, manifest, files) {
  const dir = path.join(root, "imports", "dlc", "plugins", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: name, name, kind: "gui", version: "1.0.0", ...manifest }));
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  }
}

const SERVER = `const helper = require("./lib/helper");
module.exports = function register(router) {
  router.post("/webhook", (req, res) => res.json({ hook: helper.ok }));
  router.get("/demo-access", (req, res) => res.json({ demo: true }));
  router.get("/items/:id", (req, res) => res.json({ id: req.params.id }));
  router.get("/files/a/b", (req, res) => res.json({ deep: true }));
  router.get("/secret", (req, res) => res.json({ secret: true }));
};`;

before(async () => {
  for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  isolated = createIsolatedApi();
  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;
  process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
  process.env.KABBAK_API_KEY = KEY;
  writePlugin(isolated.root, "testplug", {
    entry: "testplug.js",
    css: "testplug.css",
    server: { entry: "server.js" },
    publicRoutes: ["POST /webhook", "/demo-access", { method: "GET", path: "/items/:id" }, "GET /files/*"]
  }, {
    "server.js": SERVER,
    "lib/helper.js": "module.exports = { ok: true, secret: 'server-only' };",
    "testplug.js": "console.log('client');",
    "testplug.css": "body{}",
    "shared.js": "/* client */",
    "lib/notes.txt": "client-visible"
  });
  writePlugin(isolated.root, "oldplug", { server: { entry: "server.js" } }, {
    "server.js": "module.exports = (router) => router.get('/open', (req, res) => res.json({ open: true }));"
  });
  pluginServers = isolated.load("services/plugin-servers");
  const { createApp } = isolated.load("app");
  server = await listen(createApp({ logger: { log() {}, warn() {}, error() {} } }));
});

after(async () => {
  await server?.close();
  isolated?.cleanup();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

beforeEach(() => { delete process.env.KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES; });

const base = () => `${server.url}/api/v1/plugins`;
const withKey = { headers: { "x-api-key": KEY } };

describe("plugin server routes", () => {
  test("routes not in publicRoutes require an API key", async () => {
    assert.equal((await request("GET", `${base()}/testplug/server/secret`)).status, 401);
    assert.equal((await request("GET", `${base()}/oldplug/server/open`)).status, 401);
    const ok = await request("GET", `${base()}/testplug/server/secret`, withKey);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.secret, true);
  });

  test("publicRoutes entries are reachable without a key (method, :param, wildcard)", async () => {
    assert.equal((await request("POST", `${base()}/testplug/server/webhook`, {})).body.hook, true);
    assert.equal((await request("GET", `${base()}/testplug/server/demo-access`)).body.demo, true);
    assert.equal((await request("GET", `${base()}/testplug/server/items/42`)).body.id, "42");
    assert.equal((await request("GET", `${base()}/testplug/server/files/a/b`)).body.deep, true);
  });

  test("the method in a publicRoutes entry is enforced", async () => {
    assert.equal((await request("GET", `${base()}/testplug/server/webhook`)).status, 401);
    assert.equal((await request("POST", `${base()}/testplug/server/items/42`, {})).status, 401);
  });

  test("KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES restores open routes per plugin or for all", async () => {
    process.env.KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES = "oldplug";
    assert.equal((await request("GET", `${base()}/oldplug/server/open`)).status, 200);
    assert.equal((await request("GET", `${base()}/testplug/server/secret`)).status, 401);
    process.env.KABBAK_PLUGIN_LEGACY_PUBLIC_ROUTES = "1";
    assert.equal((await request("GET", `${base()}/testplug/server/secret`)).status, 200);
  });

  test("parsePublicRoutes ignores junk entries", () => {
    const rules = pluginServers.parsePublicRoutes({ publicRoutes: ["", null, 5, "GET /x"] });
    assert.equal(rules.length, 1);
    assert.equal(pluginServers.isPublicPluginRoute(rules, "HEAD", "/x/"), true);
    assert.equal(pluginServers.isPublicPluginRoute(rules, "GET", "/x/y"), false);
  });
});

describe("plugin asset serving", () => {
  test("server entry and its local requires are not served, even with a key", async () => {
    for (const file of ["server.js"]) {
      assert.equal((await request("GET", `${base()}/testplug/${file}`, withKey)).status, 404, file);
    }
    assert.equal((await request("GET", `${base()}/testplug/files/lib/helper.js`, withKey)).status, 404);
    assert.equal((await request("GET", `${base()}/oldplug/server.js`, withKey)).status, 404);
  });

  test("client files stay available", async () => {
    for (const file of ["testplug.js", "testplug.css", "shared.js", "manifest.json", "files/lib/notes.txt"]) {
      const result = await fetch(`${base()}/testplug/${file}`, withKey);
      assert.equal(result.status, 200, file);
    }
  });
});
