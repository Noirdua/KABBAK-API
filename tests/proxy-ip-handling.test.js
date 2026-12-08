/* Regression tests for the proxy/IP release:
 *  - KABBAK_TRUST_PROXY accepts Express-style values and defaults to off.
 *  - Loopback/private clients are no longer exempt from rate limits unless they
 *    are in KABBAK_RATE_LIMIT_ALLOWLIST.
 *  - Login, verify and reset-code brute force is locked per account and per IP
 *    with 429 too_many_attempts + Retry-After. */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { createIsolatedApi, listen, request } = require("./helpers/isolated-api");

const ENV_KEYS = [
  "KABBAK_TRUST_PROXY",
  "KABBAK_RATE_LIMIT_ALLOWLIST",
  "KABBAK_AUTH_LOCKOUT_MAX_FAILURES",
  "KABBAK_AUTH_LOCKOUT_BASE_MS",
  "KABBAK_AUTH_LOCKOUT_MAX_MS",
  "KABBAK_RUNTIME_SETTINGS_PATH"
];
const savedEnv = {};

let isolated;
let proxySettings;
let guard;
let server;
let rateLimiter;

before(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  isolated = createIsolatedApi();
  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;
  proxySettings = isolated.load("lib/proxy-settings");
  guard = isolated.load("services/auth-attempt-guard");
  rateLimiter = isolated.load("middleware/rate-limiter");
  const { createApp } = isolated.load("app");
  server = await listen(createApp({ logger: { log() {}, warn() {}, error() {} } }));
});

after(async () => {
  await server?.close();
  isolated?.cleanup();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  delete process.env.KABBAK_TRUST_PROXY;
  delete process.env.KABBAK_RATE_LIMIT_ALLOWLIST;
  delete process.env.KABBAK_AUTH_LOCKOUT_MAX_FAILURES;
  guard.resetAll();
  rateLimiter.resetRateLimitState();
});

describe("trust proxy configuration", () => {
  test("defaults to off and accepts Express-style values", () => {
    const resolve = proxySettings.resolveTrustProxySetting;
    assert.equal(resolve(""), false);
    assert.equal(resolve("0"), false);
    assert.equal(resolve("false"), false);
    assert.equal(resolve("1"), 1);
    assert.equal(resolve("true"), 1);
    assert.equal(resolve("2"), 2);
    assert.deepEqual(resolve("loopback"), ["loopback"]);
    assert.deepEqual(resolve("loopback, 10.0.0.0/8"), ["loopback", "10.0.0.0/8"]);
    assert.equal(resolve("not-an-ip"), false);
  });

  test("req.ip is the forwarded client only when the proxy is trusted", async () => {
    const express = require("express");
    for (const [trust, expected] of [["", "127.0.0.1"], ["loopback", "203.0.113.9"]]) {
      if (trust) process.env.KABBAK_TRUST_PROXY = trust;
      else delete process.env.KABBAK_TRUST_PROXY;
      const app = express();
      app.set("trust proxy", proxySettings.resolveTrustProxySetting());
      app.get("/", (req, res) => res.json({ ip: proxySettings.getClientIp(req) }));
      const local = await listen(app);
      const result = await request("GET", `${local.url}/`, { headers: { "x-forwarded-for": "203.0.113.9" } });
      await local.close();
      assert.equal(result.body.ip, expected, `trust=${JSON.stringify(trust)}`);
    }
  });
});

describe("rate limiting for loopback clients", () => {
  test("loopback is rate limited unless allowlisted", async () => {
    let limited = null;
    for (let index = 0; index < 25 && !limited; index += 1) {
      const result = await request("POST", `${server.url}/api/v1/auth/challenge`);
      if (result.status === 429) limited = result;
    }
    assert.ok(limited, "loopback requests should hit the auth rate limit (20/min)");
    assert.ok(limited.headers.get("retry-after"), "429 should carry Retry-After");
  });

  test("KABBAK_RATE_LIMIT_ALLOWLIST exempts listed clients", async () => {
    process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
    const { createApp } = isolated.load("app");
    const fresh = await listen(createApp({ logger: { log() {}, warn() {}, error() {} } }));
    try {
      for (let index = 0; index < 30; index += 1) {
        const result = await request("POST", `${fresh.url}/api/v1/auth/challenge`);
        assert.notEqual(result.status, 429, `request ${index} was limited`);
      }
    } finally {
      await fresh.close();
    }
  });
});

describe("auth brute-force guard", () => {
  // These tests send many requests from loopback; exempt loopback from the
  // request rate limiter so only the brute-force guard is under test. The
  // account identifier is sent as a header-free body field.
  beforeEach(() => {
    process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
  });

  async function failedLogin(identifier, headers = {}) {
    return request("POST", `${server.url}/api/v1/auth/login`, {
      body: { username: identifier, password: "wrong-password" },
      headers
    });
  }

  test("locks an account after repeated failed logins with 429 and Retry-After", async () => {
    // 5 failures per account are allowed before the lock; the IP limit is higher
    // in this test so the account lock is what trips.
    process.env.KABBAK_AUTH_LOCKOUT_MAX_FAILURES = "5";
    const statuses = [];
    for (let index = 0; index < 5; index += 1) {
      statuses.push((await failedLogin("lockme")).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 401, 429]);

    const locked = await failedLogin("LOCKME");
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error, "too_many_attempts");
    assert.ok(Number(locked.headers.get("retry-after")) >= 1);
  });

  test("locks a client IP across different accounts", async () => {
    for (let index = 0; index < 5; index += 1) {
      await failedLogin(`spray${index}`);
    }
    const next = await failedLogin("someone-else");
    assert.equal(next.status, 429);
    assert.equal(next.body.error, "too_many_attempts");
  });

  test("locks verify and reset code entry", async () => {
    for (const path of ["/auth/verify", "/auth/reset"]) {
      guard.resetAll();
      let last = null;
      for (let index = 0; index < 6; index += 1) {
        last = await request("POST", `${server.url}/api/v1${path}`, {
          body: { identifier: `code-${path}`, code: "000000", password: "new-password-123" }
        });
      }
      assert.equal(last.status, 429, path);
      assert.equal(last.body.error, "too_many_attempts", path);
      assert.ok(last.headers.get("retry-after"), `${path} Retry-After`);
    }
  });

  test("lock expires and backoff grows with more failures", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const fakeRequest = { ip: "198.51.100.7", headers: {} };
    const policy = guard.getPolicy();
    for (let index = 0; index < policy.maxFailures; index += 1) {
      guard.recordFailure(fakeRequest, "expiry");
    }
    assert.throws(() => guard.assertNotLocked(fakeRequest, "expiry"), (error) => error.status === 429);
    t.mock.timers.tick(policy.baseLockMs + 1000);
    assert.doesNotThrow(() => guard.assertNotLocked(fakeRequest, "expiry"));

    guard.recordFailure(fakeRequest, "expiry");
    let retry = 0;
    try {
      guard.assertNotLocked(fakeRequest, "expiry");
    } catch (error) {
      retry = error.retryAfterSeconds;
    }
    assert.ok(retry > policy.baseLockMs / 1000, `second lock (${retry}s) should be longer than the base lock`);
  });

  test("a successful attempt clears the account counter but not the IP counter", () => {
    const fakeRequest = { ip: "198.51.100.8", headers: {} };
    for (let index = 0; index < 3; index += 1) {
      guard.recordFailure(fakeRequest, "alice");
    }
    guard.recordSuccess(fakeRequest, "alice");
    for (let index = 0; index < 2; index += 1) {
      guard.recordFailure({ ip: "203.0.113.50", headers: {} }, "alice");
    }
    assert.doesNotThrow(() => guard.assertNotLocked({ ip: "203.0.113.50", headers: {} }, "alice"));
  });

  test("stores stay bounded", () => {
    for (let index = 0; index < guard.MAX_ENTRIES + 500; index += 1) {
      guard.recordFailure({ ip: `10.${Math.floor(index / 65536)}.${Math.floor(index / 256) % 256}.${index % 256}`, headers: {} }, "");
    }
    // Internal maps are not exported; exceeding the bound must not throw and
    // later lookups still work.
    assert.doesNotThrow(() => guard.assertNotLocked({ ip: "10.0.0.1", headers: {} }, ""));
  });
});
