/* mail-service.js — outbound email for verification codes and password resets.
 *
 * Pick a transport with KABBAK_MAIL_TRANSPORT=auto|resend|smtp (default auto):
 *
 *   Resend (https://resend.com)
 *     KABBAK_RESEND_API_KEY=re_...
 *     KABBAK_RESEND_API_URL=https://api.resend.com/emails   (optional)
 *
 *   SMTP (nodemailer)
 *     KABBAK_SMTP_URL=smtp://user:pass@host:587
 *     or KABBAK_SMTP_HOST, KABBAK_SMTP_PORT, KABBAK_SMTP_USER, KABBAK_SMTP_PASS,
 *        KABBAK_SMTP_SECURE=1
 *
 * Both need KABBAK_MAIL_FROM="KABBAK <no-reply@example.com>". `auto` prefers
 * Resend when its key is set, otherwise SMTP.
 *
 * When no transport is configured the message is logged instead. Account
 * verification only surfaces the code in the API response (`devCode`) when
 * KABBAK_EMAIL_DEV_FALLBACK=1 is set explicitly (default: off), and never when
 * NODE_ENV=production.
 */
const RESEND_DEFAULT_URL = "https://api.resend.com/emails";

let cachedTransporter = null;
let cachedTransporterKey = "";

function normalizeList(value) {
  return String(value || "")
    .split(/[\r\n,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Admin panel edits are stored in runtime-settings and win over the env vars, so
// changing email in the GUI applies without a restart.
function runtimeValue(key) {
  try {
    return require("./runtime-settings").getRuntimeSettingValue(key);
  } catch (_error) {
    return undefined;
  }
}

function pickRuntime(runtimeKey, envVar, fallback = "") {
  const runtime = runtimeValue(runtimeKey);
  if (runtime !== undefined && runtime !== null) {
    return runtime;
  }
  return process.env[envVar] !== undefined ? process.env[envVar] : fallback;
}

function getMailConfig() {
  const transportRaw = String(pickRuntime("mailTransport", "KABBAK_MAIL_TRANSPORT", "auto")).trim().toLowerCase();
  const secureRaw = String(pickRuntime("smtpSecure", "KABBAK_SMTP_SECURE", "")).trim().toLowerCase();
  const portRaw = Number(String(pickRuntime("smtpPort", "KABBAK_SMTP_PORT", "587")).trim());
  return {
    transport: ["auto", "resend", "smtp"].includes(transportRaw) ? transportRaw : "auto",
    smtpUrl: String(pickRuntime("smtpUrl", "KABBAK_SMTP_URL")).trim(),
    host: String(pickRuntime("smtpHost", "KABBAK_SMTP_HOST")).trim(),
    port: Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 587,
    user: String(pickRuntime("smtpUser", "KABBAK_SMTP_USER")).trim(),
    pass: String(pickRuntime("smtpPass", "KABBAK_SMTP_PASS")),
    secure: secureRaw === "1" || secureRaw === "true" || secureRaw === "yes",
    resendApiKey: String(pickRuntime("resendApiKey", "KABBAK_RESEND_API_KEY")).trim(),
    resendApiUrl: String(pickRuntime("resendApiUrl", "KABBAK_RESEND_API_URL")).trim() || RESEND_DEFAULT_URL,
    from: String(pickRuntime("mailFrom", "KABBAK_MAIL_FROM")).trim()
  };
}

// auto -> Resend when its key is present, else SMTP.
function resolveTransport(config = getMailConfig()) {
  if (config.transport === "resend" || config.transport === "smtp") {
    return config.transport;
  }
  if (config.resendApiKey) {
    return "resend";
  }
  if (config.smtpUrl || config.host) {
    return "smtp";
  }
  return "";
}

function isMailConfigured() {
  const config = getMailConfig();
  if (!config.from) {
    return false;
  }
  const transport = resolveTransport(config);
  if (transport === "resend") {
    return Boolean(config.resendApiKey);
  }
  if (transport === "smtp") {
    return Boolean(config.smtpUrl || config.host);
  }
  return false;
}

// The dev fallback returns verification/reset codes in HTTP responses, so it is
// off unless explicitly enabled with KABBAK_EMAIL_DEV_FALLBACK=1 (or the Admin
// panel toggle), and it is always off in production.
function isProductionEnvironment() {
  return String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
}

function isDevFallbackEnabled() {
  if (isProductionEnvironment()) {
    return false;
  }
  // Admin override (true/false) wins; null/"auto" keeps the built-in default (off).
  const explicit = runtimeValue("emailDevFallback");
  if (typeof explicit === "boolean") {
    return explicit;
  }
  const raw = String(process.env.KABBAK_EMAIL_DEV_FALLBACK ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

function getTransporter() {
  const config = getMailConfig();
  const key = JSON.stringify(config);
  if (cachedTransporter && cachedTransporterKey === key) {
    return cachedTransporter;
  }

  const nodemailer = require("nodemailer");
  cachedTransporter = config.smtpUrl
    ? nodemailer.createTransport(config.smtpUrl)
    : nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.user ? { user: config.user, pass: config.pass } : undefined
      });
  cachedTransporterKey = key;
  return cachedTransporter;
}

async function sendViaResend(config, { recipients, subject, text, html }) {
  if (typeof fetch !== "function") {
    throw new Error("the Resend transport needs a runtime with fetch (Node 18+)");
  }
  const response = await fetch(config.resendApiUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.resendApiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      from: config.from,
      to: recipients,
      subject,
      text: text || undefined,
      html: html || undefined
    })
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = String(await response.text()).slice(0, 500);
    } catch (_error) {}
    // 403/422 here usually means the sender/recipient is not allowed yet: Resend
    // only delivers to the account owner's own address until a domain is verified.
    const hint = response.status === 403 || response.status === 422
      ? " (verify a domain in Resend and set that sender in Admin → Server → Email)"
      : "";
    const error = new Error(`Resend responded ${response.status}${detail ? `: ${detail}` : ""}${hint}`);
    error.status = response.status;
    throw error;
  }
  return true;
}

async function sendMail({ to, subject, text, html } = {}) {
  const recipients = normalizeList(to);
  if (!recipients.length) {
    return { delivered: false, reason: "no_recipient" };
  }

  if (!isMailConfigured()) {
    console.warn(`[mail] Email is not configured; would send "${subject}" to ${recipients.join(", ")}\n${text || ""}`);
    return { delivered: false, reason: "not_configured" };
  }

  const config = getMailConfig();
  const transport = resolveTransport(config);
  try {
    if (transport === "resend") {
      await sendViaResend(config, { recipients, subject, text, html });
    } else {
      await getTransporter().sendMail({
        from: config.from,
        to: recipients.join(", "),
        subject,
        text: text || "",
        html: html || undefined
      });
    }
    return { delivered: true, transport };
  } catch (error) {
    console.error(`[mail] Failed to send "${subject}" via ${transport}: ${error?.message || error}`);
    return {
      delivered: false,
      reason: "send_failed",
      transport,
      ...(Number.isFinite(error?.status) ? { status: error.status } : {})
    };
  }
}

module.exports = {
  getMailConfig,
  isMailConfigured,
  isDevFallbackEnabled,
  resolveTransport,
  sendMail
};
