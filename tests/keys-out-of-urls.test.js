/* Regression tests for release #5 (API side): keys out of URLs.
 *  - POST /media/token and /media/sign issue short-lived signed media URLs
 *    (?ms=) that work for GET/HEAD on media paths only, for the issuing client,
 *    without admin rights.
 *  - ?apiKey= keeps working but is flagged as deprecated (header + one log line).
 *  - Hydrus _web-url never returns the Hydrus access key (or the caller's key);
 *    the proxy blocks credential endpoints and never forwards KABBAK credentials. */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { createIsolatedApi, listen, request } = require("./helpers/isolated-api");

const PREMIUM_KEY = "premium-key-0123456789";
const BASIC_KEY = "basic-key-0123456789";
const ADMIN_KEY = "admin-key-0123456789";
const HYDRUS_KEY = "hydrus-access-key-abcdef";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);

const ENV_KEYS = [
  "KABBAK_API_CLIENTS", "KABBAK_API_KEYS", "KABBAK_API_KEY", "KABBAK_NO_AUTH",
  "KABBAK_HYDRUS_ORIGIN", "KABBAK_HYDRUS_API_KEY", "KABBAK_MEDIA_URL_TTL_SECONDS",
  "KABBAK_RATE_LIMIT_ALLOWLIST", "KABBAK_RUNTIME_SETTINGS_PATH", "KABBAK_AUTH_SECRET"
];
const savedEnv = {};

let isolated;
let server;
let hydrus;
let hydrusRequests = [];
let warnings = [];
let media;
let apiKeyMiddleware;

const ASSET = "/api/v1/assets/tarot%20deck/test-deck/the%20fool.png";

before(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  hydrus = await new Promise((resolve) => {
    const instance = http.createServer((req, res) => {
      const url = new URL(req.url, "http://hydrus");
      hydrusRequests.push({ path: url.pathname, query: url.search, headers: req.headers });
      if (url.pathname === "/session_key") {
        if (req.headers["hydrus-client-api-access-key"] !== HYDRUS_KEY) { res.writeHead(403); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_key: "hydrus-session" }));
        return;
      }
      if (req.headers["hydrus-client-api-session-key"] !== "hydrus-session") { res.writeHead(419); res.end(); return; }
      if (url.pathname === "/get_files/file") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PNG);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    instance.listen(0, "127.0.0.1", () => resolve(instance));
  });

  isolated = createIsolatedApi();
  const deckDir = path.join(isolated.root, "storage", "assets", "tarot deck", "test-deck");
  fs.mkdirSync(deckDir, { recursive: true });
  fs.writeFileSync(path.join(deckDir, "the fool.png"), PNG);

  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;
  process.env.KABBAK_RATE_LIMIT_ALLOWLIST = "loopback";
  process.env.KABBAK_AUTH_SECRET = "test-auth-secret";
  process.env.KABBAK_HYDRUS_ORIGIN = `http://127.0.0.1:${hydrus.address().port}`;
  process.env.KABBAK_HYDRUS_API_KEY = HYDRUS_KEY;
  process.env.KABBAK_API_CLIENTS = JSON.stringify([
    { id: "cli_premium", key: PREMIUM_KEY, name: "Premium", accessLevel: "premium" },
    { id: "cli_basic", key: BASIC_KEY, name: "Basic", accessLevel: "basic" },
    { id: "cli_admin", key: ADMIN_KEY, name: "Admin", accessLevel: "pro+", roles: ["admin"] }
  ]);

  media = isolated.load("services/media-signing");
  apiKeyMiddleware = isolated.load("middleware/api-key");
  const { createApp } = isolated.load("app");
  const logger = { log() {}, error() {}, warn: (message) => warnings.push(String(message)) };
  server = await listen(createApp({ logger }));
});

after(async () => {
  await server?.close();
  await new Promise((resolve) => hydrus.close(resolve));
  isolated?.cleanup();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  warnings = [];
  hydrusRequests = [];
  apiKeyMiddleware.resetQueryKeyWarnings();
});

const withKey = (key) => ({ "x-api-key": key });

async function mediaToken(key = PREMIUM_KEY) {
  const result = await request("POST", `${server.url}/api/v1/media/token`, { headers: withKey(key) });
  assert.equal(result.status, 200, result.text);
  return result.body.data;
}

async function get(url, headers = {}) {
  const response = await fetch(url.startsWith("http") ? url : `${server.url}${url}`, { headers });
  const buffer = Buffer.from(await response.arrayBuffer());
  return { status: response.status, buffer, headers: response.headers, text: buffer.toString("utf8") };
}

describe("media token (scope m)", () => {
  test("a premium asset loads with ?ms= and no key; without it, 401", async () => {
    const token = await mediaToken();
    assert.equal(token.param, "ms");
    assert.ok(!token.token.includes(PREMIUM_KEY));
    assert.ok(Date.parse(token.expiresAt) > Date.now());

    assert.equal((await get(ASSET)).status, 401);
    const ok = await get(`${ASSET}?ms=${encodeURIComponent(token.token)}`);
    assert.equal(ok.status, 200);
    assert.ok(ok.buffer.equals(PNG));
  });

  test("a tampered or foreign-secret token is refused", async () => {
    const token = (await mediaToken()).token;
    const tampered = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    assert.equal((await get(`${ASSET}?ms=${encodeURIComponent(tampered)}`)).status, 401);
    const parts = token.split(".");
    parts[2] = Buffer.from("cli_admin").toString("base64url");
    assert.equal((await get(`${ASSET}?ms=${encodeURIComponent(parts.join("."))}`)).status, 401, "client id is signed");
  });

  test("an expired token is refused", async () => {
    const old = media.createMediaToken("cli_premium", { nowMs: Date.now() - 2 * 3600 * 1000, ttlSeconds: 60 });
    assert.equal((await get(`${ASSET}?ms=${encodeURIComponent(old.token)}`)).status, 401);
  });

  test("a token does not unlock non-media routes or non-GET methods", async () => {
    const token = encodeURIComponent((await mediaToken()).token);
    assert.equal((await get(`/api/v1/profile?ms=${token}`)).status, 401);
    assert.equal((await get(`/api/v1/decks/options?ms=${token}`)).status, 401);
    const post = await request("POST", `${server.url}/api/v1/media/token?ms=${token}`);
    assert.equal(post.status, 401, "a signature cannot mint more signatures");
  });

  test("the token carries the client's access level (basic can't load premium assets)", async () => {
    const token = encodeURIComponent((await mediaToken(BASIC_KEY)).token);
    assert.equal((await get(`${ASSET}?ms=${token}`)).status, 403);
  });

  test("media signatures never carry admin rights", () => {
    const { token } = media.createMediaToken("cli_admin");
    const fakeRequest = {
      method: "GET",
      originalUrl: `${ASSET}?ms=${token}`,
      query: { ms: token },
      get: () => ""
    };
    const auth = apiKeyMiddleware.resolveRequestAuthState(fakeRequest);
    assert.equal(auth.authenticated, true);
    assert.equal(auth.type, "media-signature");
    assert.ok(!auth.roles.includes("admin"));
    assert.ok(!(auth.capabilities || []).includes("adminApiManagement"));
  });

  test("epoch tokens stay identical inside the window and a cookie can load media", async () => {
    const now = Date.now();
    const first = media.createMediaToken("cli_premium", { nowMs: now, ttlSeconds: 3600 });
    const later = media.createMediaToken("cli_premium", { nowMs: now + 20 * 60 * 1000, ttlSeconds: 3600 });
    assert.equal(later.token, first.token, "the same epoch must not rotate the image URL");

    const issued = await mediaToken();
    assert.equal(issued.cookie, true);
    const tokenResponse = await request("POST", `${server.url}/api/v1/media/token`, { headers: withKey(PREMIUM_KEY) });
    const rawCookie = tokenResponse.headers.getSetCookie?.() || [];
    const cookieHeader = rawCookie.find((value) => value.startsWith("kabbak_media=")) || tokenResponse.headers.get("set-cookie") || "";
    assert.match(String(cookieHeader), /kabbak_media=/);
    assert.match(String(cookieHeader), /HttpOnly/i);
    const pair = String(cookieHeader).split(";")[0];

    const withCookie = { cookie: pair };
    assert.equal((await get(ASSET, withCookie)).status, 200);
    assert.equal((await get("/api/v1/profile", withCookie)).status, 401, "cookie is media-only");
    assert.equal((await request("GET", `${server.url}/api/v1/media/session`, { headers: withCookie })).status, 204);
    const ended = await request("POST", `${server.url}/api/v1/media/session/end`);
    assert.equal(ended.status, 200);
    assert.match(String(ended.headers.getSetCookie?.()[0] || ended.headers.get("set-cookie") || ""), /kabbak_media=;/);
  });

  test("TTL is configurable and bounded", () => {
    process.env.KABBAK_MEDIA_URL_TTL_SECONDS = "5";
    assert.equal(media.resolveTtlSeconds(), 30);
    process.env.KABBAK_MEDIA_URL_TTL_SECONDS = "999999";
    assert.equal(media.resolveTtlSeconds(), 3600);
    delete process.env.KABBAK_MEDIA_URL_TTL_SECONDS;
    assert.equal(media.resolveTtlSeconds(), 300);
  });
});

describe("POST /media/sign (scope p)", () => {
  test("signs media URLs, refuses others, strips keys", async () => {
    const result = await request("POST", `${server.url}/api/v1/media/sign`, {
      headers: withKey(PREMIUM_KEY),
      body: { urls: [ASSET, "/api/v1/profile", `https://gui.example/api/v1/assets/img/a.png?w=10&apiKey=${PREMIUM_KEY}`] }
    });
    assert.equal(result.status, 200, result.text);
    const [asset, profile, absolute] = result.body.data.urls;
    assert.match(asset.url, /^\/api\/v1\/assets\/tarot%20deck\/test-deck\/the%20fool\.png\?ms=v1\.p\./);
    assert.equal(profile.url, null);
    assert.equal(profile.error, "not_a_media_path");
    assert.ok(absolute.url.startsWith("https://gui.example/api/v1/assets/img/a.png?w=10&ms="));
    assert.ok(!absolute.url.includes(PREMIUM_KEY));

    assert.equal((await get(asset.url)).status, 200);
  });

  test("a path signature is bound to its path and query", async () => {
    const result = await request("POST", `${server.url}/api/v1/media/sign`, {
      headers: withKey(PREMIUM_KEY),
      body: { urls: [`${ASSET}?w=200`] }
    });
    const signed = result.body.data.urls[0].url;
    assert.equal((await get(signed)).status, 200);
    assert.equal((await get(signed.replace("w=200", "w=300"))).status, 401);
    const sig = new URL(signed, "http://x").searchParams.get("ms");
    assert.equal((await get(`/api/v1/assets/tarot%20deck/test-deck/other.png?w=200&ms=${encodeURIComponent(sig)}`)).status, 401);
  });

  test("requires an API key and bounds the batch", async () => {
    assert.equal((await request("POST", `${server.url}/api/v1/media/sign`, { body: { urls: [ASSET] } })).status, 401);
    const big = await request("POST", `${server.url}/api/v1/media/sign`, {
      headers: withKey(PREMIUM_KEY),
      body: { urls: Array.from({ length: 201 }, () => ASSET) }
    });
    assert.equal(big.status, 400);
  });
});

describe("deprecated ?apiKey=", () => {
  test("still works, with a Deprecation header and one log line per client", async () => {
    const first = await get(`${ASSET}?apiKey=${PREMIUM_KEY}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("deprecation"), "true");
    await get(`${ASSET}?apiKey=${PREMIUM_KEY}`);
    const lines = warnings.filter((line) => line.includes("DEPRECATED"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /cli_premium/);
    assert.ok(!lines[0].includes(PREMIUM_KEY), "the warning never logs the key");
  });

  test("header auth is not flagged", async () => {
    const result = await get(ASSET, withKey(PREMIUM_KEY));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("deprecation"), null);
    assert.equal(warnings.length, 0);
  });
});

describe("Hydrus", () => {
  test("_web-url never contains the Hydrus key or the caller's key, and the URL works", async () => {
    const result = await request("GET", `${server.url}/api/v1/integrations/hydrus-network/_web-url?file_id=42`, { headers: withKey(PREMIUM_KEY) });
    assert.equal(result.status, 200, result.text);
    assert.ok(!result.text.includes(HYDRUS_KEY), "Hydrus access key leaked");
    assert.ok(!result.text.includes(PREMIUM_KEY), "caller key leaked");
    const url = result.body.data.url;
    assert.ok(url.startsWith(`${server.url}/api/v1/integrations/hydrus-network/get_files/file?file_id=42&ms=`), url);

    const file = await get(url);
    assert.equal(file.status, 200);
    assert.ok(file.buffer.equals(PNG));
    const upstream = hydrusRequests.find((entry) => entry.path === "/get_files/file");
    assert.equal(upstream.query, "?file_id=42", "KABBAK credentials are not forwarded to Hydrus");
  });

  test("_web-url requires a numeric file id", async () => {
    const result = await request("GET", `${server.url}/api/v1/integrations/hydrus-network/_web-url?file_id=1%26x%3D2`, { headers: withKey(PREMIUM_KEY) });
    assert.equal(result.status, 400);
  });

  test("a query-string API key is not forwarded upstream", async () => {
    await get(`/api/v1/integrations/hydrus-network/get_files/file?file_id=7&apiKey=${PREMIUM_KEY}`);
    const upstream = hydrusRequests.find((entry) => entry.path === "/get_files/file");
    assert.equal(upstream.query, "?file_id=7");
  });

  test("credential endpoints are blocked through the proxy", async () => {
    for (const blocked of ["session_key", "request_new_permissions", "verify_access_key"]) {
      const result = await request("GET", `${server.url}/api/v1/integrations/hydrus-network/${blocked}`, { headers: withKey(PREMIUM_KEY) });
      assert.equal(result.status, 403, blocked);
      assert.ok(!result.text.includes("hydrus-session"));
    }
  });

  test("dot-segment paths cannot reach credential endpoints", async () => {
    for (const path of [
      "get_files/%2e%2e/session_key",
      "get_files/../session_key",
      "%2e/session_key",
      "Session_Key"
    ]) {
      const result = await request("GET", `${server.url}/api/v1/integrations/hydrus-network/${path}`, { headers: withKey(PREMIUM_KEY) });
      assert.equal(result.status, 403, path);
      assert.ok(!result.text.includes("hydrus-session"), path);
    }
    assert.equal(hydrusRequests.length, 0, "blocked paths must not be fetched upstream");
  });

  test("a trailing NUL does not authenticate as the key", async () => {
    const result = await get(`${ASSET}?apiKey=${encodeURIComponent(`${PREMIUM_KEY}\0`)}`);
    assert.equal(result.status, 401);
  });
});
