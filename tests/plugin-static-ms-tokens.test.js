/* Plugin static files the GUI loads by URL (homepage/index.html, dictionary.json,
 * config.json...) must work with a signed ?ms= media token, without a key, and
 * without reopening anything: no token = 401, config.json is served redacted,
 * server code is never served, and a token still cannot reach non-media routes. */
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createIsolatedApi, listen, request } = require("./helpers/isolated-api");

const ENV_KEYS = ["KABBAK_API_CLIENTS", "KABBAK_API_KEYS", "KABBAK_API_KEY", "KABBAK_NO_AUTH", "KABBAK_AUTH_DISABLED",
  "NODE_ENV", "KABBAK_RATE_LIMIT_ALLOWLIST", "KABBAK_RUNTIME_SETTINGS_PATH"];
const KEY = "plugin-static-test-key-0123456789abcd";
const saved = {};
let isolated;
let server;

before(async () => {
  for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  isolated = createIsolatedApi();
  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;
  process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
  process.env.KABBAK_API_KEY = KEY;
  const dir = path.join(isolated.root, "imports", "dlc", "plugins", "homepage");
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "homepage", name: "homepage", kind: "gui", version: "1.0.0", entry: "homepage.js", server: { entry: "server.js" } }));
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>Home</h1>");
  fs.writeFileSync(path.join(dir, "homepage.js"), "// client");
  fs.writeFileSync(path.join(dir, "dictionary.json"), JSON.stringify({ a: 1 }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ title: "Hi", webhookSecret: "whsec_super_secret" }));
  fs.writeFileSync(path.join(dir, "server.js"), "module.exports = (router) => router.get('/x', (q, r) => r.json({}));");
  fs.writeFileSync(path.join(dir, "docs", "guide.html"), "<p>guide</p>");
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

const base = () => `${server.url}/api/v1/plugins/homepage`;
async function token() {
  const result = await request("POST", `${server.url}/api/v1/media/token`, { headers: { "x-api-key": KEY } });
  assert.equal(result.status, 200, result.text);
  return encodeURIComponent(result.body.data.token);
}
async function get(url, headers = {}) {
  const response = await fetch(url, { headers });
  return { status: response.status, type: response.headers.get("content-type") || "", text: await response.text() };
}

describe("plugin static files with a signed ?ms= token", () => {
  test("index.html, json data and nested pages load without a key", async () => {
    const ms = await token();
    const page = await get(`${base()}/index.html?ms=${ms}`);
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.equal(page.text, "<h1>Home</h1>");
    assert.equal((await get(`${base()}/dictionary.json?ms=${ms}`)).status, 200);
    assert.equal((await get(`${base()}/files/docs/guide.html?ms=${ms}`)).status, 200);
    assert.equal((await get(`${base()}/homepage.js?ms=${ms}`)).status, 200);
  });

  test("without a token or key the same URLs are still 401", async () => {
    for (const file of ["index.html", "dictionary.json", "config.json", "homepage.js"]) {
      assert.equal((await get(`${base()}/${file}`)).status, 401, file);
    }
    assert.equal((await get(`${base()}/index.html?ms=v1.m.bogus.9999999999.abc`)).status, 401);
  });

  test("a dotted directory cannot fall through to the raw plugin config", async () => {
    const ms = await token();
    for (const dir of [".git", ".", "%20"]) {
      const result = await get(`${base()}/files/${dir}/config.json?ms=${ms}`);
      assert.notEqual(result.status, 200, dir);
      assert.doesNotMatch(result.text, /whsec_super_secret/, dir);
    }
    // Express collapses `files/../config.json` onto the top-level route, which
    // must still be the redacted view, never the raw file.
    const collapsed = await get(`${base()}/files/../config.json?ms=${ms}`);
    assert.doesNotMatch(collapsed.text, /whsec_super_secret/);
    if (collapsed.status === 200) {
      assert.match(collapsed.text, /"webhookSecret":"\*\*\*"/);
    }
  });

  test("config.json is served redacted, with a token or a key", async () => {
    const ms = await token();
    for (const result of [await get(`${base()}/config.json?ms=${ms}`), await get(`${base()}/config.json`, { "x-api-key": KEY })]) {
      assert.equal(result.status, 200);
      assert.doesNotMatch(result.text, /whsec_super_secret/);
      const json = JSON.parse(result.text);
      assert.equal(json.title, "Hi");
      assert.equal(json.webhookSecretSet, true);
    }
  });

  test("server code is not served, even with a token", async () => {
    const ms = await token();
    assert.equal((await get(`${base()}/server.js?ms=${ms}`)).status, 404);
  });

  test("a token only reaches static plugin files: not plugin server routes, logs, config API or writes", async () => {
    const ms = await token();
    assert.equal((await get(`${server.url}/api/v1/plugins/homepage/server/x?ms=${ms}`)).status, 401, "server route");
    assert.equal((await get(`${base()}/logs?ms=${ms}`)).status, 401, "logs");
    assert.equal((await get(`${base()}/config?ms=${ms}`)).status, 401, "config");
    // GET /plugins is the pre-auth public list; a non-public plugin must not be in it.
    assert.doesNotMatch((await get(`${server.url}/api/v1/plugins?ms=${ms}`)).text, /homepage/);
    const post = await request("POST", `${base()}/files/docs/guide.html?ms=${ms}`, {});
    assert.ok([401, 404].includes(post.status), `POST ${post.status}`);
  });
});
