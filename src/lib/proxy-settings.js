/* proxy-settings.js — reverse-proxy and rate-limit allowlist configuration.
 *
 * KABBAK_TRUST_PROXY (Express "trust proxy" values):
 *   unset / 0 / false / off   -> do not trust X-Forwarded-* (default)
 *   1 / true                  -> trust the first proxy hop (legacy behaviour)
 *   <n>                       -> trust n proxy hops
 *   loopback                  -> trust proxies on loopback (same-host nginx/Caddy)
 *   loopback, uniquelocal, linklocal, IPs and CIDRs (comma separated)
 *
 * KABBAK_RATE_LIMIT_ALLOWLIST (comma separated IPs/CIDRs/loopback/uniquelocal/
 * linklocal): client IPs that skip the rate limiters and IP ban gate. Empty by
 * default — loopback and private addresses are no longer exempt automatically. */
const proxyAddr = require("proxy-addr");

const { normalizeIp } = require("./ip-utils");

const NAMED_SUBNETS = new Set(["loopback", "linklocal", "uniquelocal"]);

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function readTrustProxyRaw() {
  return String(process.env.KABBAK_TRUST_PROXY ?? "").trim();
}

// Returns the value to pass to app.set("trust proxy", value).
function resolveTrustProxySetting(raw = readTrustProxyRaw()) {
  const value = String(raw || "").trim();
  const lowered = value.toLowerCase();
  if (!value || ["0", "false", "off", "no"].includes(lowered)) {
    return false;
  }
  if (["1", "true", "yes", "on"].includes(lowered)) {
    return 1;
  }
  if (/^\d+$/.test(value)) {
    return Number(value);
  }
  const entries = splitList(value);
  const valid = entries.filter((entry) => {
    if (NAMED_SUBNETS.has(entry.toLowerCase())) return true;
    try {
      proxyAddr.compile(entry);
      return true;
    } catch (_error) {
      console.warn(`[api] Ignoring invalid KABBAK_TRUST_PROXY entry: ${entry}`);
      return false;
    }
  });
  return valid.length ? valid : false;
}

function isTrustProxyEnabled(raw = readTrustProxyRaw()) {
  return resolveTrustProxySetting(raw) !== false;
}

function compileMatcher(entries) {
  const valid = [];
  for (const entry of entries) {
    const lowered = entry.toLowerCase();
    if (NAMED_SUBNETS.has(lowered)) {
      valid.push(lowered);
      continue;
    }
    try {
      proxyAddr.compile(entry);
      valid.push(entry);
    } catch (_error) {
      console.warn(`[api] Ignoring invalid IP/CIDR in allowlist or trust proxy setting: ${entry}`);
    }
  }
  if (!valid.length) {
    return null;
  }
  return proxyAddr.compile(valid);
}

let cachedAllowlistRaw = null;
let cachedAllowlistMatcher = null;

function getRateLimitAllowlistMatcher() {
  const raw = String(process.env.KABBAK_RATE_LIMIT_ALLOWLIST ?? "").trim();
  if (raw !== cachedAllowlistRaw) {
    cachedAllowlistRaw = raw;
    cachedAllowlistMatcher = raw ? compileMatcher(splitList(raw)) : null;
  }
  return cachedAllowlistMatcher;
}

// The real client IP as Express resolves it (honours trust proxy), IPv4-mapped
// IPv6 normalised to IPv4.
function getClientIp(request) {
  return normalizeIp(request?.ip || request?.socket?.remoteAddress || "");
}

function isRateLimitAllowlisted(request) {
  const matcher = getRateLimitAllowlistMatcher();
  if (!matcher) {
    return false;
  }
  const ip = getClientIp(request);
  if (!ip) {
    return false;
  }
  try {
    return matcher(ip, 0);
  } catch (_error) {
    return false;
  }
}

// True when the direct peer sent proxy headers but trust proxy is off, so
// req.ip is the proxy rather than the visitor.
function hasUntrustedForwardedHeaders(request) {
  if (isTrustProxyEnabled()) {
    return false;
  }
  return Boolean(
    request?.headers?.["x-forwarded-for"]
    || request?.headers?.["x-real-ip"]
    || request?.headers?.forwarded
  );
}

module.exports = {
  getClientIp,
  getRateLimitAllowlistMatcher,
  hasUntrustedForwardedHeaders,
  isRateLimitAllowlisted,
  isTrustProxyEnabled,
  resolveTrustProxySetting
};
