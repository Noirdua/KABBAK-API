const crypto = require("node:crypto");
const fs = require("node:fs");
const { parseBooleanEnv } = require("../config/app-env");
const { DEFAULT_CLIENT_ACCESS_LEVEL } = require("../config/api-access");
const { managedApiClientsPath } = require("../config/paths");
const {
  cloneConfiguredClients,
  isClientExpired,
  onManagedApiClientsWritten,
  parseConfiguredApiClients,
  parseConfiguredApiKeys,
  readManagedApiClients
} = require("../services/api-client-registry");
const { touchPresence } = require("../services/user-registry");
const { getPresentedMediaSignature, verifyMediaSignature } = require("../services/media-signing");

// ?apiKey= (and ?api_key= / ?x-api-key=) is deprecated: URLs end up in access
// logs, browser history and Referer headers. It keeps working; each client is
// warned at most once per QUERY_KEY_WARN_INTERVAL_MS (bounded map).
const QUERY_KEY_WARN_INTERVAL_MS = 60 * 60 * 1000;
const QUERY_KEY_WARN_MAX_ENTRIES = 1000;
const queryKeyWarnings = new Map();

function noteDeprecatedQueryKey(request, response, clientId) {
  response.set("Deprecation", "true");
  response.set("Warning", '299 kabbak "API keys in the query string are deprecated; send x-api-key or use signed media URLs (POST /api/v1/media/sign or /media/token)"');
  const id = String(clientId || "unknown");
  const now = Date.now();
  const last = queryKeyWarnings.get(id);
  if (last && now - last < QUERY_KEY_WARN_INTERVAL_MS) {
    return;
  }
  queryKeyWarnings.delete(id);
  queryKeyWarnings.set(id, now);
  while (queryKeyWarnings.size > QUERY_KEY_WARN_MAX_ENTRIES) {
    queryKeyWarnings.delete(queryKeyWarnings.keys().next().value);
  }
  const logger = request.app?.locals?.logger || console;
  const path = String(request.originalUrl || request.url || "").split("?")[0];
  (logger.warn || logger.log || console.warn).call(
    logger,
    `[api] DEPRECATED: client ${id} sent its API key in the query string (${request.method} ${path}). Send x-api-key, or use signed media URLs.`
  );
}

function resetQueryKeyWarnings() {
  queryKeyWarnings.clear();
}

function invalidateManagedClientCache() {
  managedClientCache.checkedAtMs = 0;
  managedClientCache.mtimeMs = -1;
}

const managedClientCache = {
  exists: false,
  mtimeMs: -1,
  checkedAtMs: 0,
  clients: Object.freeze([]),
  clientsByKeyHash: new Map()
};

const envClientCache = {
  signature: "",
  clients: Object.freeze([]),
  clientsByKeyHash: new Map()
};

onManagedApiClientsWritten(invalidateManagedClientCache);

function hashApiKey(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function buildClientKeyHashMap(clients) {
  const map = new Map();
  (Array.isArray(clients) ? clients : []).forEach((client) => {
    const key = String(client?.key || "");
    if (!key) {
      return;
    }
    map.set(hashApiKey(key), client);
  });
  return map;
}

function createConfiguredClientSummary(client) {
  return {
    id: client.id,
    name: client.name,
    accountId: client.accountId,
    accessLevel: client.accessLevel,
    roles: [...client.roles],
    scopes: [...client.scopes]
  };
}

function freezeConfiguredClients(clients) {
  return Object.freeze(clients.map((client) => Object.freeze({
    ...client,
    roles: Object.freeze([...client.roles]),
    scopes: Object.freeze([...client.scopes])
  })));
}

function loadManagedApiClients() {
  const nowMs = Date.now();

  // Stat on every call so edits and deletions made outside the app (a different
  // process, an operator, or a test) are seen immediately. Only the file parse
  // is cached, keyed on mtime; the stat itself is cheap next to key hashing.
  let stats;
  try {
    stats = fs.statSync(managedApiClientsPath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      managedClientCache.exists = false;
      managedClientCache.mtimeMs = -1;
      managedClientCache.checkedAtMs = nowMs;
      managedClientCache.clients = Object.freeze([]);
      managedClientCache.clientsByKeyHash = new Map();
      return managedClientCache.clients;
    }

    throw error;
  }

  if (managedClientCache.exists && managedClientCache.mtimeMs === stats.mtimeMs) {
    managedClientCache.checkedAtMs = nowMs;
    return managedClientCache.clients;
  }

  const nextClients = freezeConfiguredClients(readManagedApiClients({
    filePath: managedApiClientsPath
  }));
  managedClientCache.exists = true;
  managedClientCache.mtimeMs = stats.mtimeMs;
  managedClientCache.checkedAtMs = nowMs;
  managedClientCache.clients = nextClients;
  managedClientCache.clientsByKeyHash = buildClientKeyHashMap(nextClients);
  return managedClientCache.clients;
}

function createLegacyConfiguredClients() {
  const configuredKeys = parseConfiguredApiKeys(process.env.KABBAK_API_KEYS);
  if (configuredKeys.length > 0) {
    return freezeConfiguredClients(configuredKeys.map((key, index) => ({
      id: `client-${index + 1}`,
      key,
      name: "",
      accountId: "",
      accessLevel: DEFAULT_CLIENT_ACCESS_LEVEL,
      roles: [],
      scopes: []
    })));
  }

  const singleKey = String(process.env.KABBAK_API_KEY || "").trim();
  return singleKey ? freezeConfiguredClients([{
    id: "default",
    key: singleKey,
    name: "",
    accountId: "",
    accessLevel: DEFAULT_CLIENT_ACCESS_LEVEL,
    roles: [],
    scopes: []
  }]) : Object.freeze([]);
}

function getConfiguredApiKeys() {
  return getConfiguredApiClients().map((client) => client.key);
}

function ensureEnvConfiguredClients() {
  const envSignature = [
    String(process.env.KABBAK_API_CLIENTS || ""),
    String(process.env.KABBAK_API_KEYS || ""),
    String(process.env.KABBAK_API_KEY || "")
  ].join("\u0000");

  if (envClientCache.signature === envSignature) {
    return envClientCache.clients;
  }

  const configuredClients = freezeConfiguredClients(parseConfiguredApiClients(process.env.KABBAK_API_CLIENTS));
  const nextClients = configuredClients.length > 0
    ? configuredClients
    : createLegacyConfiguredClients();

  envClientCache.signature = envSignature;
  envClientCache.clients = nextClients;
  envClientCache.clientsByKeyHash = buildClientKeyHashMap(nextClients);
  return nextClients;
}

function getConfiguredApiClients() {
  const managedClients = loadManagedApiClients();
  if (managedClients.length > 0) {
    return managedClients;
  }

  return ensureEnvConfiguredClients();
}

function getConfiguredClientLookupMap() {
  const managedClients = loadManagedApiClients();
  if (managedClients.length > 0) {
    return managedClientCache.clientsByKeyHash;
  }

  // Ensure env cache is warm.
  ensureEnvConfiguredClients();
  return envClientCache.clientsByKeyHash;
}

function getConfiguredApiKey() {
  return getConfiguredApiClients()[0]?.key || "";
}

function getConfiguredApiClientSummaries() {
  return getConfiguredApiClients().map((client) => createConfiguredClientSummary(client));
}

function isProductionEnvironment() {
  return String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
}

function readAuthDisableFlag() {
  // KABBAK_NO_AUTH is the legacy name for KABBAK_AUTH_DISABLED.
  for (const name of ["KABBAK_AUTH_DISABLED", "KABBAK_NO_AUTH"]) {
    try {
      if (parseBooleanEnv(name, false)) {
        return name;
      }
    } catch (_error) {}
  }
  return "";
}

// Auth is only ever off when the operator asks for it explicitly, and never in
// production. Having no keys configured does NOT open the API (fail closed).
function isAuthExplicitlyDisabled() {
  return Boolean(readAuthDisableFlag()) && !isProductionEnvironment();
}

function isApiKeyProtectionEnabled() {
  return !isAuthExplicitlyDisabled();
}

// For the startup log: { mode: "disabled" | "disabled-ignored" | "unconfigured" | "enforced", flag, clientCount }
function describeAuthState() {
  const flag = readAuthDisableFlag();
  const clientCount = getConfiguredApiClients().length;
  if (flag && isProductionEnvironment()) {
    return { mode: "disabled-ignored", flag, clientCount };
  }
  if (flag) {
    return { mode: "disabled", flag, clientCount };
  }
  return { mode: clientCount ? "enforced" : "unconfigured", flag: "", clientCount };
}

function isQueryApiKey(request) {
  const headerKey = String(request.get("x-api-key") || "").trim();
  const authorizationHeader = String(request.get("authorization") || "").trim();
  return !headerKey && !/^Bearer\s+\S/i.test(authorizationHeader) && Boolean(getQueryApiKey(request));
}

function getQueryApiKey(request) {
  return String(
    request.query?.apiKey
    || request.query?.api_key
    || request.query?.["x-api-key"]
    || ""
  ).trim();
}

function getPresentedApiKey(request) {
  const headerKey = String(request.get("x-api-key") || "").trim();
  if (headerKey) {
    return headerKey;
  }

  const authorizationHeader = String(request.get("authorization") || "").trim();
  const bearerMatch = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) {
    return String(bearerMatch[1] || "").trim();
  }

  const queryKey = getQueryApiKey(request);
  if (queryKey) {
    return queryKey;
  }

  return "";
}

function apiKeysMatch(expectedKey, presentedKey) {
  const expectedBuffer = Buffer.from(String(expectedKey || ""), "utf8");
  const presentedBuffer = Buffer.from(String(presentedKey || ""), "utf8");

  if (!expectedBuffer.length || !presentedBuffer.length) {
    return false;
  }

  if (expectedBuffer.length !== presentedBuffer.length) {
    const maxLength = Math.max(expectedBuffer.length, presentedBuffer.length);
    const paddedExpected = Buffer.alloc(maxLength, 0);
    const paddedPresented = Buffer.alloc(maxLength, 0);
    expectedBuffer.copy(paddedExpected, 0);
    presentedBuffer.copy(paddedPresented, 0);
    return crypto.timingSafeEqual(paddedExpected, paddedPresented);
  }

  return crypto.timingSafeEqual(expectedBuffer, presentedBuffer);
}

function findConfiguredClientByApiKey(presentedKey) {
  const presented = String(presentedKey || "");
  if (!presented) {
    return null;
  }

  const hashed = hashApiKey(presented);
  const mappedClient = getConfiguredClientLookupMap().get(hashed) || null;
  if (mappedClient && apiKeysMatch(mappedClient.key, presented)) {
    return presentClient(mappedClient);
  }

  // Managed clients take precedence, but operator-provided env keys must keep
  // working alongside them (e.g. a shared bot key configured in .env). Without
  // this, creating any managed client silently disables KABBAK_API_KEY(S).
  const envClients = ensureEnvConfiguredClients();
  if (envClients.length) {
    const envClient = envClientCache.clientsByKeyHash.get(hashed) || null;
    if (envClient && apiKeysMatch(envClient.key, presented)) {
      return presentClient(envClient);
    }
  }

  // Fallback for rare hash collisions / legacy mismatched encodings.
  const fallback = [...getConfiguredApiClients(), ...envClients]
    .find((configuredClient) => apiKeysMatch(configuredClient.key, presented)) || null;
  return presentClient(fallback);
}

function presentClient(client) {
  const active = activeClientOrNull(client);
  if (!active || active.kind !== "app") {
    return active;
  }
  const parent = readManagedApiClients().find((entry) => entry.id === active.parentClientId) || null;
  if (!parent || parent.kind === "app" || isClientExpired(parent)) {
    return null;
  }
  return {
    ...parent,
    roles: (parent.roles || []).filter((role) => role !== "admin"),
    scopes: (parent.scopes || []).filter((scope) => scope !== "api:admin")
  };
}

function findConfiguredClientById(clientId) {
  const id = String(clientId || "").trim();
  if (!id) {
    return null;
  }
  const client = [...getConfiguredApiClients(), ...ensureEnvConfiguredClients()]
    .find((configuredClient) => configuredClient.id === id) || null;
  return activeClientOrNull(client);
}

// A signed media URL (?ms=) authenticates as the client it was issued to, for
// GET/HEAD on media paths only, and never carries admin rights.
function resolveMediaSignatureClient(request) {
  const signature = getPresentedMediaSignature(request);
  if (!signature) {
    return null;
  }
  const clientId = verifyMediaSignature({
    method: request.method,
    originalUrl: request.originalUrl || request.url,
    signature
  });
  const client = clientId ? findConfiguredClientById(clientId) : null;
  if (!client || client.kind === "app") {
    return null;
  }
  return {
    ...client,
    roles: (client.roles || []).filter((role) => role !== "admin"),
    scopes: (client.scopes || []).filter((scope) => scope !== "api:admin"),
    viaMediaSignature: true
  };
}

// Expired clients (e.g. trial demo accounts) stop authenticating.
function activeClientOrNull(client) {
  if (!client) {
    return null;
  }
  return isClientExpired(client) ? null : client;
}

function createRequestAuthState(client) {
  if (!client) {
    return {
      authenticated: false,
      type: "anonymous",
      clientId: "",
      accountId: "",
      name: "",
      accessLevel: "",
      roles: [],
      scopes: []
    };
  }

  const grants = require("../services/api-roles").resolveClientGrants(client);
  return {
    authenticated: true,
    type: client.viaMediaSignature ? "media-signature" : "api-key",
    clientId: client.id,
    accountId: client.accountId,
    name: String(client?.name || "").trim(),
    accessLevel: grants.accessLevel || client.accessLevel,
    roles: [...client.roles],
    scopes: [...client.scopes],
    capabilities: grants.capabilities
  };
}

function resolveRequestAuthState(request) {
  const configuredApiClients = getConfiguredApiClients();
  if (!configuredApiClients.length) {
    return createRequestAuthState(null);
  }

  const presentedApiKey = getPresentedApiKey(request);
  if (!presentedApiKey) {
    return createRequestAuthState(resolveMediaSignatureClient(request));
  }

  return createRequestAuthState(findConfiguredClientByApiKey(presentedApiKey));
}

function requireApiKey(request, response, next) {
  if (request.method === "OPTIONS") {
    next();
    return;
  }

  // KABBAK_AUTH_DISABLED=1 (outside production) opens the API, but a presented
  // key is still resolved so per-client features (profiles) keep working.
  if (!isApiKeyProtectionEnabled()) {
    const authState = resolveRequestAuthState(request);
    request.auth = authState;
    response.locals.auth = authState;
    if (authState.clientId) {
      touchPresence(authState.clientId);
    }
    next();
    return;
  }

  // Fail closed: with no keys or clients configured nothing can authenticate,
  // so refuse instead of serving openly. Public routes (health, /auth signup)
  // are mounted before this middleware and keep working, and the operator can
  // create the first key offline with `npm run clients -- add`.
  if (!getConfiguredApiClients().length) {
    response.set("Retry-After", "60");
    response.status(503).json({
      error: "auth_not_configured",
      message: "This server has no API keys or clients configured, so protected routes are closed.",
      requestId: response.locals?.requestId || request.id || "",
      hint: "Operator: create a key with `npm run clients -- add --name <name>` (or set KABBAK_API_KEY / KABBAK_API_KEYS / KABBAK_API_CLIENTS), or enable trial signup. For local development only, set KABBAK_AUTH_DISABLED=1 (ignored when NODE_ENV=production)."
    });
    return;
  }

  const presentedApiKey = getPresentedApiKey(request);
  const configuredClient = presentedApiKey
    ? findConfiguredClientByApiKey(presentedApiKey)
    : resolveMediaSignatureClient(request);
  if (configuredClient) {
    const authState = createRequestAuthState(configuredClient);
    request.auth = authState;
    response.locals.auth = authState;
    if (presentedApiKey && isQueryApiKey(request)) {
      noteDeprecatedQueryKey(request, response, authState.clientId);
    }
    if (!configuredClient.viaMediaSignature) {
      touchPresence(authState.clientId);
    }
    next();
    return;
  }

  response.status(401).json({
    error: "unauthorized",
    message: "A valid API key is required for this route.",
    requestId: response.locals?.requestId || request.id || "",
    hint: "Send x-api-key or Authorization: Bearer <key>. Media tags can use signed URLs (POST /api/v1/media/sign or /media/token)."
  });
}

module.exports = {
  getConfiguredApiKey,
  getConfiguredApiClientSummaries,
  getConfiguredApiClients: () => cloneConfiguredClients(getConfiguredApiClients()),
  getConfiguredApiKeys: () => getConfiguredApiClients().map((client) => client.key),
  describeAuthState,
  isApiKeyProtectionEnabled,
  isAuthExplicitlyDisabled,
  resolveRequestAuthState,
  requireApiKey,
  resetQueryKeyWarnings
};