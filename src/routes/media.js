/* media.js — short-lived signed media URLs (see services/media-signing.js).
 *
 *   POST /media/token   → { param: "ms", token, expiresAt, ttlSeconds }
 *                         append `ms=<token>` to any media URL (GET/HEAD only)
 *   POST /media/sign    { urls: [...] } → { urls: [{ input, url | error }], expiresAt }
 *                         one signature per URL, bound to its path and query
 *
 * Both need an authenticated client (x-api-key / Bearer). They replace putting
 * the long-lived API key in media URLs (`?apiKey=`, deprecated). */
const { createApiRouter } = require("../lib/create-api-router");
const { createHttpError } = require("../lib/http-errors");
const { isApiKeyProtectionEnabled } = require("../middleware/api-key");
const {
  MAX_SIGN_BATCH,
  MEDIA_SIGNATURE_PARAM,
  createMediaToken,
  resolveTtlSeconds,
  setMediaCookie,
  signMediaUrl
} = require("../services/media-signing");

const router = createApiRouter();

function signingClientId(request, response) {
  const auth = response.locals?.auth || request.auth || {};
  if (auth.type === "media-signature") {
    throw createHttpError(403, "media_sign_forbidden", "A signed media URL cannot mint more signatures.");
  }
  return String(auth.clientId || "").trim();
}

router.post("/media/token", (request, response) => {
  const clientId = signingClientId(request, response);
  response.set("Cache-Control", "no-store");
  if (!clientId) {
    if (!isApiKeyProtectionEnabled()) {
      response.apiSuccess({ param: MEDIA_SIGNATURE_PARAM, token: "", expiresAt: "", ttlSeconds: resolveTtlSeconds(), authRequired: false });
      return;
    }
    throw createHttpError(401, "unauthorized", "A valid API key is required for this route.");
  }
  const minted = createMediaToken(clientId);
  const cookieSameSite = setMediaCookie(response, request, minted.token, minted.ttlSeconds);
  response.apiSuccess({ ...minted, authRequired: true, cookie: true, cookieSameSite });
});

// Proves the media cookie will be sent on later <img> loads. No API key: a 204
// means the cookie alone authenticated this GET.
router.get("/media/session", (request, response) => {
  const auth = response.locals?.auth || request.auth || {};
  if (!auth.authenticated || auth.type !== "media-signature") {
    throw createHttpError(401, "media_cookie_missing", "No media cookie.");
  }
  response.status(204).end();
});



router.post("/media/sign", (request, response) => {
  const clientId = signingClientId(request, response);
  const body = request.body && typeof request.body === "object" ? request.body : {};
  const inputs = Array.isArray(body.urls) ? body.urls : (body.url ? [body.url] : []);
  if (!inputs.length) {
    throw createHttpError(400, "invalid_media_sign_request", "Send { urls: [\"/api/v1/assets/…\", …] }.");
  }
  if (inputs.length > MAX_SIGN_BATCH) {
    throw createHttpError(400, "invalid_media_sign_request", `At most ${MAX_SIGN_BATCH} URLs per request.`);
  }
  response.set("Cache-Control", "no-store");
  if (!clientId) {
    if (!isApiKeyProtectionEnabled()) {
      response.apiSuccess({ urls: inputs.map((input) => ({ input: String(input || ""), url: String(input || "") })), expiresAt: "", authRequired: false });
      return;
    }
    throw createHttpError(401, "unauthorized", "A valid API key is required for this route.");
  }
  let expiresAt = "";
  const urls = inputs.map((input) => {
    try {
      const signed = signMediaUrl(input, clientId);
      expiresAt = signed.expiresAt;
      return { input: String(input || ""), url: signed.url };
    } catch (error) {
      return { input: String(input || ""), url: null, error: error.code || "invalid_media_url", message: error.message };
    }
  });
  response.apiSuccess({ urls, expiresAt, param: MEDIA_SIGNATURE_PARAM, authRequired: true });
});

module.exports = router;
