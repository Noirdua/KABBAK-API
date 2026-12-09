const { createApiRouter } = require("../lib/create-api-router");
const { createHttpError } = require("../lib/http-errors");
const { createLogWriter } = require("../lib/logger-utils");
const { readPluginConfig } = require("../services/dlc-catalog");
const { apiBasePath } = require("../config/service");
const { signMediaUrl } = require("../services/media-signing");

const URANTIA_ORIGIN = "https://api.urantia.dev";
const HYDRUS_PLUGIN_NAME = "hydrus-network";
const HYDRUS_DEFAULT_ORIGIN = "http://localhost:45869";

// Never forward KABBAK credentials (query-string API key, media signature) to
// an upstream service.
const CREDENTIAL_QUERY_PARAMS = ["apiKey", "api_key", "x-api-key", "ms"];

function stripCredentialParams(url) {
  for (const name of [...url.searchParams.keys()]) {
    if (CREDENTIAL_QUERY_PARAMS.some((param) => param.toLowerCase() === name.toLowerCase())) {
      url.searchParams.delete(name);
    }
  }
  return url;
}

function resolveHydrusSettings() {
  const config = readPluginConfig(HYDRUS_PLUGIN_NAME) || {};
  const originRaw = String(process.env.KABBAK_HYDRUS_ORIGIN || config.origin || HYDRUS_DEFAULT_ORIGIN).trim();
  const apiKey = String(process.env.KABBAK_HYDRUS_API_KEY || config.apiKey || "").trim();
  if (!apiKey) {
    throw createHttpError(503, "hydrus_misconfigured", "Hydrus API key is not configured.");
  }
  let parsed;
  try {
    parsed = new URL(originRaw);
  } catch {
    throw createHttpError(500, "hydrus_misconfigured", "Hydrus origin is invalid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createHttpError(500, "hydrus_misconfigured", "Hydrus origin must be http or https.");
  }
  return { origin: parsed.origin, apiKey };
}

const HYDRUS_SESSION_TTL_MS = 20 * 60 * 60 * 1000;
const hydrusSessionCache = new Map();

function hydrusSessionCacheKey(origin, apiKey) {
  return `${origin}|${apiKey}`;
}

async function fetchHydrusSessionKey(origin, apiKey) {
  let upstream;
  try {
    upstream = await fetch(`${origin}/session_key`, {
      headers: { "Hydrus-Client-API-Access-Key": apiKey }
    });
  } catch (error) {
    throw createHttpError(502, "hydrus_unreachable", error.message || "Could not reach the Hydrus Network client API.");
  }
  if (!upstream.ok) {
    throw createHttpError(502, "hydrus_session_failed", "Could not obtain a Hydrus session key.");
  }
  let payload = {};
  try {
    payload = await upstream.json();
  } catch (_error) {
    payload = {};
  }
  const key = String(payload?.session_key || "").trim();
  if (!key) {
    throw createHttpError(502, "hydrus_session_failed", "Could not obtain a Hydrus session key.");
  }
  return key;
}

async function resolveHydrusSessionKey(origin, apiKey, { refresh = false } = {}) {
  const cacheKey = hydrusSessionCacheKey(origin, apiKey);
  if (!refresh) {
    const cached = hydrusSessionCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) return cached.key;
  }
  const key = await fetchHydrusSessionKey(origin, apiKey);
  hydrusSessionCache.set(cacheKey, { key, expiresAtMs: Date.now() + HYDRUS_SESSION_TTL_MS });
  return key;
}

function emitIntegrationLog(request, level, payload) {
  const logger = request.app?.locals?.logger || console;
  const write = typeof logger?.[level] === "function"
    ? logger[level].bind(logger)
    : createLogWriter(logger);
  if (!write) return;
  write(JSON.stringify({
    timestamp: new Date().toISOString(),
    ...payload
  }));
}

async function proxyToOrigin(request, response, origin, extraHeaders, errorCode, errorMessage) {
  const target = new URL(request.url || "/", `${origin}/`);
  if (target.origin !== origin) {
    throw createHttpError(400, "invalid_integration_url", "Invalid integration request path.");
  }
  stripCredentialParams(target);
  const headers = {
    Accept: request.get("accept") || "application/json",
    ...extraHeaders
  };
  if (request.get("content-type")) {
    headers["Content-Type"] = request.get("content-type");
  }
  const init = {
    method: request.method,
    headers
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body != null) {
    init.body = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
  }
  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (error) {
    emitIntegrationLog(request, "error", {
      event: "api_integration_error",
      integration: errorCode,
      path: target.pathname,
      message: error.message || errorMessage
    });
    throw createHttpError(502, errorCode, error.message || errorMessage);
  }
  const contentType = upstream.headers.get("content-type") || "application/json";
  const payload = await upstream.arrayBuffer();
  if (upstream.status >= 400) {
    let detail = errorMessage;
    try {
      detail = Buffer.from(payload).toString("utf8").slice(0, 300) || errorMessage;
    } catch (_error) {
      detail = errorMessage;
    }
    emitIntegrationLog(request, upstream.status >= 500 ? "error" : "warn", {
      event: "api_integration_error",
      integration: errorCode,
      path: target.pathname,
      status: upstream.status,
      message: detail
    });
  }
  response.status(upstream.status);
  response.set("Content-Type", contentType);
  response.send(Buffer.from(payload));
}

const router = createApiRouter();

router.use("/integrations/urantia", async (request, response) => {
  await proxyToOrigin(
    request,
    response,
    URANTIA_ORIGIN,
    {},
    "urantia_unreachable",
    "Could not reach the Urantia API."
  );
});

async function proxyHydrusRequest(request, response, origin, apiKey) {
  if (!apiKey) {
    emitIntegrationLog(request, "error", {
      event: "api_integration_error",
      integration: "hydrus_misconfigured",
      message: "Hydrus API key is not set."
    });
    throw createHttpError(502, "hydrus_misconfigured", "Hydrus API key is not set.");
  }

  let sessionKey = await resolveHydrusSessionKey(origin, apiKey);

  const send = async () => {
    const target = assertHydrusProxyTarget(request.url, origin);
    const headers = {
      Accept: request.get("accept") || "application/json",
      "Hydrus-Client-API-Session-Key": sessionKey
    };
    if (request.get("content-type")) {
      headers["Content-Type"] = request.get("content-type");
    }
    const init = { method: request.method, headers };
    if (request.method !== "GET" && request.method !== "HEAD" && request.body != null) {
      init.body = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
    }
    let upstream;
    try {
      upstream = await fetch(target, init);
    } catch (error) {
      emitIntegrationLog(request, "error", {
        event: "api_integration_error",
        integration: "hydrus_unreachable",
        path: target.pathname,
        message: error.message || "Could not reach the Hydrus Network client API."
      });
      throw createHttpError(502, "hydrus_unreachable", error.message || "Could not reach the Hydrus Network client API.");
    }
    const contentType = upstream.headers.get("content-type") || "application/json";
    const payload = await upstream.arrayBuffer();
    return { upstream, contentType, payload };
  };

  let result = await send();
  if (result.upstream.status === 419) {
    sessionKey = await resolveHydrusSessionKey(origin, apiKey, { refresh: true });
    result = await send();
  }

  if (result.upstream.status >= 400) {
    let detail = "Hydrus request failed.";
    try {
      detail = Buffer.from(result.payload).toString("utf8").slice(0, 300) || detail;
    } catch (_error) {
      // keep generic detail
    }
    emitIntegrationLog(request, result.upstream.status >= 500 ? "error" : "warn", {
      event: "api_integration_error",
      integration: "hydrus_request",
      path: String(request.url || "/").split("?")[0],
      status: result.upstream.status,
      message: detail
    });
  }

  response.status(result.upstream.status);
  response.set("Content-Type", result.contentType);
  response.send(Buffer.from(result.payload));
}

// Returns a URL the browser can open in a new tab. It points at this API's own
// Hydrus proxy (which adds the Hydrus session key server-side) and is signed
// for a few minutes, so neither the Hydrus access key nor the caller's API key
// ever appears in it.
router.get("/integrations/hydrus-network/_web-url", async (request, response) => {
  resolveHydrusSettings();
  const fileId = String(request.query?.file_id || "").trim();
  if (!/^\d+$/.test(fileId)) {
    throw createHttpError(400, "invalid_web_url", "A numeric file_id is required.");
  }
  const auth = response.locals?.auth || request.auth || {};
  const path = `${apiBasePath}/integrations/hydrus-network/get_files/file?file_id=${encodeURIComponent(fileId)}`;
  const absolute = `${request.protocol}://${request.get("host")}${path}`;
  if (!auth.clientId) {
    // Auth disabled (KABBAK_NO_AUTH): the proxy URL works as-is.
    response.apiSuccess({ url: absolute, expiresAt: "" });
    return;
  }
  const signed = signMediaUrl(absolute, auth.clientId);
  response.apiSuccess({ url: signed.url, expiresAt: signed.expiresAt });
});

// Hydrus endpoints that would hand out credentials through the proxy.
const HYDRUS_BLOCKED_PATHS = new Set(["/session_key", "/request_new_permissions", "/verify_access_key"]);

// Express leaves `%2e%2e` and `..` in the mounted path; `new URL` then resolves
// them. Block the path the proxy will actually fetch, not the raw request path.
function resolvedHydrusPath(requestUrl) {
  try {
    return new URL(requestUrl || "/", "http://placeholder.invalid/").pathname.replace(/\/+$/, "") || "/";
  } catch (_error) {
    return null;
  }
}

function assertHydrusProxyTarget(requestUrl, origin) {
  const resolved = resolvedHydrusPath(requestUrl);
  if (!resolved || HYDRUS_BLOCKED_PATHS.has(resolved.toLowerCase())) {
    throw createHttpError(403, "hydrus_path_blocked", "That Hydrus endpoint is not available through the proxy.");
  }
  let target;
  try {
    target = new URL(requestUrl || "/", `${origin}/`);
  } catch (_error) {
    throw createHttpError(400, "invalid_integration_url", "Invalid integration request path.");
  }
  if (target.origin !== origin) {
    throw createHttpError(400, "invalid_integration_url", "Invalid integration request path.");
  }
  stripCredentialParams(target);
  return target;
}

router.use("/integrations/hydrus-network", async (request, response) => {
  assertHydrusProxyTarget(request.url, "http://placeholder.invalid");
  const { origin, apiKey } = resolveHydrusSettings();
  await proxyHydrusRequest(request, response, origin, apiKey);
});

module.exports = router;
