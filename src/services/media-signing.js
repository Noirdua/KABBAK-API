/* media-signing.js — short-lived signed media URLs, so browsers can load media
 * with <img>/<audio>/<script> (which cannot send headers) without a long-lived
 * API key in the URL.
 *
 * A signature is carried in the `ms` query parameter:
 *
 *   ms=v1.<scope>.<clientId b64url>.<exp unix s>.<hmac>
 *
 *   scope "p" — bound to one path + query (POST /media/sign)
 *   scope "m" — any media path for a few minutes (POST /media/token), so a
 *               client that builds media URLs synchronously can append it
 *
 * Both scopes only work for GET/HEAD on media paths (assets, data, profile
 * images, attachments, plugin static files, Hydrus file/thumbnail). The HMAC
 * key is derived from the auth secret (KABBAK_AUTH_SECRET or the persisted
 * storage/config/auth-secret.json) with a media-specific label. */
const crypto = require("node:crypto");

const { apiBasePath } = require("../config/service");
const { getAuthSecret } = require("./auth-secret");

const MEDIA_SIGNATURE_PARAM = "ms";
const SIGNATURE_VERSION = "v1";
const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 30;
const MAX_TTL_SECONDS = 3600;
// Scope "m" tokens are aligned to this epoch so every call in the window returns
// the same token. Image URLs that still carry ?ms= therefore stay cacheable.
const DEFAULT_CACHE_EPOCH_SECONDS = 12 * 60 * 60;
const MIN_CACHE_EPOCH_SECONDS = 300;
const MAX_CACHE_EPOCH_SECONDS = 24 * 60 * 60;
const MEDIA_COOKIE_NAME = "kabbak_media";
// Expiry is rounded up to this step so repeated signing of the same URL yields
// the same URL for a while (browser caching keeps working).
const EXPIRY_STEP_SECONDS = 60;
const MAX_SIGN_BATCH = 200;

// Query params that are never part of the signed query (credentials).
const UNSIGNED_QUERY_PARAMS = new Set([MEDIA_SIGNATURE_PARAM, "apikey", "api_key", "x-api-key"]);

const MEDIA_EXTENSION_LIST = "png|jpe?g|gif|webp|avif|svg|ico|bmp|mp3|ogg|oga|wav|flac|m4a|aac|opus|mp4|webm|mov|m4v|woff2?|ttf|otf|js|mjs|css|map|pdf|txt";
const MEDIA_FILE_EXTENSIONS = `(?:${MEDIA_EXTENSION_LIST})`;
// Plugin static files the GUI loads by URL: the entry/CSS/images above plus the
// plugin's own pages and data (homepage/index.html, dictionary.json, ...).
// config.json is served redacted by the plugin asset route, and server code is
// never served at all (resolvePluginAsset), so neither leaks through a token.
const PLUGIN_FILE_EXTENSIONS = `(?:${MEDIA_EXTENSION_LIST}|aiff?|wma|alac|amr|wv|html?|json|md)`;
const MEDIA_PATH_PATTERNS = [
  /^\/assets\/.+/,
  /^\/data\/.+/,
  /^\/profile\/(?:avatar|banner)$/,
  /^\/profile\/directory\/users\/[^/]+\/(?:avatar|banner)$/,
  /^\/profile\/inbox\/[^/]+\/[^/]+\/attachments\/[^/]+$/,
  /^\/profile\/events\/[^/]+\/attachments\/[^/]+$/,
  new RegExp(`^/plugins/[^/]+/files/[^/]+/[^/]+\\.${PLUGIN_FILE_EXTENSIONS}$`, "i"),
  new RegExp(`^/plugins/[^/]+/[^/]+\\.${PLUGIN_FILE_EXTENSIONS}$`, "i"),
  /^\/integrations\/hydrus-network\/get_files\/(?:file|thumbnail)$/,
  /^\/media\/session$/
];

function resolveTtlSeconds() {
  const raw = Number(process.env.KABBAK_MEDIA_URL_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_TTL_SECONDS;
  }
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.round(raw)));
}

function resolveCacheEpochSeconds() {
  const raw = Number(process.env.KABBAK_MEDIA_CACHE_EPOCH_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_CACHE_EPOCH_SECONDS;
  }
  return Math.min(MAX_CACHE_EPOCH_SECONDS, Math.max(MIN_CACHE_EPOCH_SECONDS, Math.round(raw)));
}

function signingKey() {
  return crypto.createHmac("sha256", getAuthSecret()).update("kabbak-media-url-v1").digest();
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (_error) {
    return value;
  }
}

// "/api/v1/assets/a%20b.png" → "/assets/a b.png"; null when outside the API.
function toApiRelativePath(pathname) {
  const decoded = safeDecode(String(pathname || ""));
  if (decoded === apiBasePath || !decoded.startsWith(`${apiBasePath}/`)) {
    return null;
  }
  const relative = decoded.slice(apiBasePath.length);
  if (relative.split("/").some((segment) => segment === "..")) {
    return null;
  }
  return relative;
}

function isMediaPath(relativePath) {
  const value = String(relativePath || "");
  return MEDIA_PATH_PATTERNS.some((pattern) => pattern.test(value));
}

function canonicalQuery(searchParams) {
  const entries = [];
  for (const [name, value] of searchParams) {
    if (!UNSIGNED_QUERY_PARAMS.has(name.toLowerCase())) {
      entries.push([name, value]);
    }
  }
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join("&");
}

function hmac(scope, clientId, exp, binding) {
  return crypto
    .createHmac("sha256", signingKey())
    .update([SIGNATURE_VERSION, scope, clientId, String(exp), binding].join("\n"))
    .digest("base64url");
}

function computeExpiry(nowMs, ttlSeconds) {
  const target = Math.floor(nowMs / 1000) + ttlSeconds;
  return Math.ceil(target / EXPIRY_STEP_SECONDS) * EXPIRY_STEP_SECONDS;
}

// End of the epoch that contains now, so every mint in that window is identical.
function computeEpochExpiry(nowMs, epochSeconds) {
  const epoch = Math.max(EXPIRY_STEP_SECONDS, Math.round(epochSeconds));
  const nowSec = Math.floor(nowMs / 1000);
  return (Math.floor(nowSec / epoch) + 1) * epoch;
}

function encodeSignature(scope, clientId, exp, binding) {
  return [
    SIGNATURE_VERSION,
    scope,
    Buffer.from(String(clientId), "utf8").toString("base64url"),
    String(exp),
    hmac(scope, clientId, exp, binding)
  ].join(".");
}

// A token for any media path (scope "m").
function createMediaToken(clientId, { nowMs = Date.now(), ttlSeconds = resolveCacheEpochSeconds() } = {}) {
  const id = String(clientId || "").trim();
  if (!id) {
    throw new Error("A client id is required to sign media URLs.");
  }
  const epoch = Math.max(EXPIRY_STEP_SECONDS, Math.round(ttlSeconds));
  const exp = computeEpochExpiry(nowMs, epoch);
  return {
    param: MEDIA_SIGNATURE_PARAM,
    token: encodeSignature("m", id, exp, ""),
    expiresAt: new Date(exp * 1000).toISOString(),
    ttlSeconds: exp - Math.floor(nowMs / 1000),
    epochSeconds: epoch
  };
}

function requestIsSecure(request) {
  if (request?.secure) return true;
  const forwarded = String(request?.get?.("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  return forwarded === "https";
}

function mediaCookieAttributes(request) {
  const secure = requestIsSecure(request);
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    path: apiBasePath || "/api/v1"
  };
}

function setMediaCookie(response, request, token, maxAgeSeconds) {
  const attrs = mediaCookieAttributes(request);
  response.cookie(MEDIA_COOKIE_NAME, token, {
    ...attrs,
    maxAge: Math.max(1, Math.round(maxAgeSeconds)) * 1000
  });
  return attrs.sameSite;
}

function clearMediaCookie(response, request) {
  const attrs = mediaCookieAttributes(request);
  response.clearCookie(MEDIA_COOKIE_NAME, attrs);
}

function readMediaCookie(request) {
  const header = String(request?.get?.("cookie") || request?.headers?.cookie || "");
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== MEDIA_COOKIE_NAME) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch (_error) {
      return part.slice(eq + 1).trim();
    }
  }
  return "";
}

// Sign one media URL (absolute http(s) URL or an /api/v1/... path). Returns
// { url, expiresAt } or throws with `.code` when the URL can't be signed.
function signMediaUrl(input, clientId, { nowMs = Date.now(), ttlSeconds = resolveTtlSeconds() } = {}) {
  const id = String(clientId || "").trim();
  const raw = String(input || "").trim();
  const fail = (code, message) => Object.assign(new Error(message), { code });
  if (!id) throw fail("media_sign_unauthenticated", "A client id is required to sign media URLs.");
  if (!raw) throw fail("invalid_media_url", "Empty URL.");

  const absolute = /^https?:\/\//i.test(raw);
  if (!absolute && !raw.startsWith("/")) throw fail("invalid_media_url", "Use an absolute http(s) URL or an /api/v1/… path.");
  let parsed;
  try {
    parsed = new URL(raw, "http://placeholder.invalid");
  } catch (_error) {
    throw fail("invalid_media_url", "Unparseable URL.");
  }
  if (parsed.username || parsed.password) throw fail("invalid_media_url", "URLs with credentials are not signed.");
  const relative = toApiRelativePath(parsed.pathname);
  if (!relative || !isMediaPath(relative)) throw fail("not_a_media_path", "Only media paths can be signed.");

  const exp = computeExpiry(nowMs, ttlSeconds);
  for (const name of [...parsed.searchParams.keys()]) {
    if (UNSIGNED_QUERY_PARAMS.has(name.toLowerCase())) parsed.searchParams.delete(name);
  }
  const binding = `${relative}?${canonicalQuery(parsed.searchParams)}`;
  parsed.searchParams.set(MEDIA_SIGNATURE_PARAM, encodeSignature("p", id, exp, binding));
  const url = absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}`;
  return { url, expiresAt: new Date(exp * 1000).toISOString() };
}

// Returns the client id a valid signature was issued to, or "".
function verifyMediaSignature({ method = "GET", originalUrl = "", signature = "", nowMs = Date.now() } = {}) {
  const verb = String(method || "").toUpperCase();
  if (verb !== "GET" && verb !== "HEAD") return "";
  const parts = String(signature || "").split(".");
  if (parts.length !== 5 || parts[0] !== SIGNATURE_VERSION) return "";
  const [, scope, encodedClientId, expRaw, mac] = parts;
  if (scope !== "m" && scope !== "p") return "";
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp * 1000 < nowMs) return "";
  // Signatures can't be minted with a longer life, but refuse anything beyond
  // the max TTL anyway (e.g. after the TTL setting was lowered).
  if (exp * 1000 > nowMs + (MAX_CACHE_EPOCH_SECONDS + EXPIRY_STEP_SECONDS) * 1000) return "";

  let clientId = "";
  try {
    clientId = Buffer.from(encodedClientId, "base64url").toString("utf8");
  } catch (_error) {
    return "";
  }
  if (!clientId) return "";

  let parsed;
  try {
    parsed = new URL(String(originalUrl || ""), "http://placeholder.invalid");
  } catch (_error) {
    return "";
  }
  const relative = toApiRelativePath(parsed.pathname);
  if (!relative || !isMediaPath(relative)) return "";

  const binding = scope === "p" ? `${relative}?${canonicalQuery(parsed.searchParams)}` : "";
  const expected = Buffer.from(hmac(scope, clientId, exp, binding));
  const presented = Buffer.from(String(mac));
  if (expected.length !== presented.length || !crypto.timingSafeEqual(expected, presented)) return "";
  return clientId;
}

function getPresentedMediaSignature(request) {
  const value = request?.query?.[MEDIA_SIGNATURE_PARAM];
  if (typeof value === "string" && value.trim()) return value.trim();
  return readMediaCookie(request);
}

module.exports = {
  MAX_SIGN_BATCH,
  MEDIA_COOKIE_NAME,
  MEDIA_SIGNATURE_PARAM,
  clearMediaCookie,
  createMediaToken,
  getPresentedMediaSignature,
  isMediaPath,
  readMediaCookie,
  resolveCacheEpochSeconds,
  resolveTtlSeconds,
  setMediaCookie,
  signMediaUrl,
  toApiRelativePath,
  verifyMediaSignature
};
