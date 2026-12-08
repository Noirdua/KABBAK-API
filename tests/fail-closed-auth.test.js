/* Regression tests for API H4: auth fails closed when no keys are configured;
 * KABBAK_AUTH_DISABLED=1 (legacy KABBAK_NO_AUTH) is the only way to open it and
 * is ignored in production. Public routes and first-run setup keep working. */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { createIsolatedApi, listen, request } = require("./helpers/isolated-api");

const ENV_KEYS = [
  "KABBAK_API_CLIENTS", "KABBAK_API_KEYS", "KABBAK_API_KEY", "KABBAK_NO_AUTH", "KABBAK_AUTH_DISABLED",
  "NODE_ENV", "KABBAK_RATE_LIMIT_ALLOWLIST", "KABBAK_RUNTIME_SETTINGS_PATH"
];
const saved = {};
let isolated;
let server;
let apiKey;

before(async () => {
  for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  isolated = createIsolatedApi();
  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;
  process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
  apiKey = isolated.load("middleware/api-key");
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

beforeEach(() => {
  for (const key of ["KABBAK_API_CLIENTS", "KABBAK_API_KEYS", "KABBAK_API_KEY", "KABBAK_NO_AUTH", "KABBAK_AUTH_DISABLED", "NODE_ENV"]) {
    delete process.env[key];
  }
});

const PROTECTED = ["/api/v1/decks/options", "/api/v1/profile", "/api/v1/admin/api-clients", "/api/v1/assets/tarot%20deck/x/y.png"];
const get = (path, headers = {}) => request("GET", `${server.url}${path}`, { headers });

describe("no keys configured, auth not disabled", () => {
  test("protected routes are refused with 503 auth_not_configured and a hint", async () => {
    for (const path of PROTECTED) {
      const result = await get(path);
      assert.equal(result.status, 503, path);
      assert.equal(result.body.error, "auth_not_configured");
      assert.match(result.body.hint, /npm run clients -- add/);
    }
  });

  test("a presented key does not help when nothing is configured", async () => {
    assert.equal((await get("/api/v1/decks/options", { "x-api-key": "anything" })).status, 503);
  });

  test("health and public signup routes still work (first-run setup)", async () => {
    const health = await get("/api/v1/health");
    assert.equal(health.status, 200);
    assert.equal((health.body.data || health.body).hasConfiguredApiKeys, false);
    assert.equal((health.body.data || health.body).apiKeyRequired, true);
    const challenge = await request("POST", `${server.url}/api/v1/auth/challenge`);
    assert.equal(challenge.status, 200);
  });

  test("describeAuthState reports unconfigured", () => {
    assert.equal(apiKey.describeAuthState().mode, "unconfigured");
  });
});

describe("explicit opt-out", () => {
  for (const flag of ["KABBAK_AUTH_DISABLED", "KABBAK_NO_AUTH"]) {
    test(`${flag}=1 opens protected routes outside production`, async () => {
      process.env[flag] = "1";
      for (const path of ["/api/v1/decks/options", "/api/v1/texts"]) {
        const result = await get(path);
        assert.ok(![401, 503].includes(result.status), `${path} -> ${result.status}`);
      }
      assert.equal(apiKey.describeAuthState().mode, "disabled");
      assert.equal(apiKey.describeAuthState().flag, flag);
    });
  }

  test("is ignored in production", async () => {
    process.env.KABBAK_AUTH_DISABLED = "1";
    process.env.NODE_ENV = "production";
    assert.equal((await get("/api/v1/decks/options")).status, 503);
    assert.equal(apiKey.describeAuthState().mode, "disabled-ignored");
    assert.equal(apiKey.isAuthExplicitlyDisabled(), false);
  });

  test("is ignored in production even when keys exist (still enforced)", async () => {
    process.env.KABBAK_NO_AUTH = "1";
    process.env.NODE_ENV = "production";
    process.env.KABBAK_API_KEY = "real-key-0123456789";
    assert.equal((await get("/api/v1/decks/options")).status, 401);
  });
});

describe("keys configured", () => {
  test("missing key → 401, valid key → through", async () => {
    process.env.KABBAK_API_KEY = "real-key-0123456789";
    assert.equal(apiKey.describeAuthState().mode, "enforced");
    assert.equal((await get("/api/v1/decks/options")).status, 401);
    assert.equal((await get("/api/v1/decks/options", { "x-api-key": "wrong" })).status, 401);
    const ok = await get("/api/v1/decks/options", { "x-api-key": "real-key-0123456789" });
    assert.ok(![401, 503].includes(ok.status), `got ${ok.status}`);
  });
});
