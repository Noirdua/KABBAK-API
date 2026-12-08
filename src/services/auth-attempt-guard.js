/* auth-attempt-guard.js — brute-force guard for login and emailed-code entry.
 *
 * Tracks failed attempts per account identifier and per client IP in memory.
 * After MAX_FAILURES failures inside FAILURE_WINDOW_MS the key is locked with
 * exponential backoff (BASE_LOCK_MS, doubling per extra failure, capped at
 * MAX_LOCK_MS). While locked, the guarded routes answer 429 too_many_attempts
 * with Retry-After. Maps are bounded (MAX_ENTRIES) and pruned by TTL.
 *
 * Tuning (env): KABBAK_AUTH_LOCKOUT_MAX_FAILURES, KABBAK_AUTH_LOCKOUT_BASE_MS,
 * KABBAK_AUTH_LOCKOUT_MAX_MS. */
const { getClientIp } = require("../lib/proxy-settings");
const { createHttpError } = require("../lib/http-errors");

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 10000;
const PRUNE_INTERVAL_MS = 60 * 1000;

function readPositiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function getPolicy() {
  const baseLockMs = readPositiveInt("KABBAK_AUTH_LOCKOUT_BASE_MS", 60 * 1000);
  return {
    maxFailures: readPositiveInt("KABBAK_AUTH_LOCKOUT_MAX_FAILURES", 5),
    baseLockMs,
    maxLockMs: Math.max(baseLockMs, readPositiveInt("KABBAK_AUTH_LOCKOUT_MAX_MS", 15 * 60 * 1000))
  };
}

// scope -> Map(key -> { failures, windowStartAt, lockedUntil, updatedAt })
const stores = {
  account: new Map(),
  ip: new Map()
};

function pruneStore(store, now) {
  for (const [key, entry] of store) {
    const expired = entry.lockedUntil <= now && entry.windowStartAt + FAILURE_WINDOW_MS <= now;
    if (expired) {
      store.delete(key);
    }
  }
  // Bound memory: drop the least recently updated entries.
  if (store.size > MAX_ENTRIES) {
    const ordered = [...store.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of ordered.slice(0, store.size - MAX_ENTRIES)) {
      store.delete(key);
    }
  }
}

const pruneTimer = setInterval(() => {
  const now = Date.now();
  pruneStore(stores.account, now);
  pruneStore(stores.ip, now);
}, PRUNE_INTERVAL_MS);
pruneTimer.unref();

function normalizeAccountKey(identifier) {
  return String(identifier || "").trim().toLowerCase();
}

function keysFor(request, identifier) {
  const keys = [];
  const account = normalizeAccountKey(identifier);
  if (account) {
    keys.push(["account", account]);
  }
  const ip = getClientIp(request);
  if (ip) {
    keys.push(["ip", ip]);
  }
  return keys;
}

function lockedSeconds(scope, key, now = Date.now()) {
  const entry = stores[scope].get(key);
  if (!entry || entry.lockedUntil <= now) {
    return 0;
  }
  return Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
}

function createLockedError(retryAfterSeconds) {
  const error = createHttpError(
    429,
    "too_many_attempts",
    "Too many failed attempts. Wait a bit and try again."
  );
  error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

// Throws 429 when the account or the client IP is locked.
function assertNotLocked(request, identifier) {
  const now = Date.now();
  let retryAfterSeconds = 0;
  for (const [scope, key] of keysFor(request, identifier)) {
    retryAfterSeconds = Math.max(retryAfterSeconds, lockedSeconds(scope, key, now));
  }
  if (retryAfterSeconds > 0) {
    throw createLockedError(retryAfterSeconds);
  }
}

function recordFailureForKey(scope, key, now) {
  const policy = getPolicy();
  const store = stores[scope];
  let entry = store.get(key);
  if (!entry || (entry.lockedUntil <= now && entry.windowStartAt + FAILURE_WINDOW_MS <= now)) {
    entry = { failures: 0, windowStartAt: now, lockedUntil: 0, updatedAt: now };
  }
  entry.failures += 1;
  entry.updatedAt = now;
  if (entry.failures >= policy.maxFailures) {
    const exponent = Math.min(entry.failures - policy.maxFailures, 20);
    const lockMs = Math.min(policy.baseLockMs * 2 ** exponent, policy.maxLockMs);
    entry.lockedUntil = Math.max(entry.lockedUntil, now + lockMs);
  }
  store.set(key, entry);
  if (store.size > MAX_ENTRIES) {
    pruneStore(store, now);
  }
}

function recordFailure(request, identifier) {
  const now = Date.now();
  for (const [scope, key] of keysFor(request, identifier)) {
    recordFailureForKey(scope, key, now);
  }
}

// A successful login/verify/reset clears the account counter. The IP counter is
// kept so an attacker cannot reset it by signing in to their own account.
function recordSuccess(request, identifier) {
  const account = normalizeAccountKey(identifier);
  if (account) {
    stores.account.delete(account);
  }
}

function resetAll() {
  stores.account.clear();
  stores.ip.clear();
}

// Failure codes that mean "wrong secret" (password or emailed code).
const CREDENTIAL_FAILURE_CODES = new Set([
  "invalid_credentials",
  "invalid_code",
  "invalid_reset_code",
  "account_not_found"
]);

function isCredentialFailure(error) {
  const status = Number(error?.status);
  if (status === 401) {
    return true;
  }
  return CREDENTIAL_FAILURE_CODES.has(String(error?.code || ""));
}

// Wrap a guarded auth action: refuse when locked, count credential failures,
// clear the account counter on success.
function guardAuthAttempt(request, identifier, action) {
  assertNotLocked(request, identifier);
  try {
    const result = action();
    recordSuccess(request, identifier);
    return result;
  } catch (error) {
    if (isCredentialFailure(error)) {
      recordFailure(request, identifier);
      // Surface the lock immediately once this failure trips it.
      try {
        assertNotLocked(request, identifier);
      } catch (lockedError) {
        throw lockedError;
      }
    }
    throw error;
  }
}

module.exports = {
  FAILURE_WINDOW_MS,
  MAX_ENTRIES,
  assertNotLocked,
  getPolicy,
  guardAuthAttempt,
  recordFailure,
  recordSuccess,
  resetAll
};
