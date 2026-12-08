/* account-service.js — self-serve trial accounts.
 *
 * KABBAK identity stays the API key. An account exists so a person can sign up
 * with a public username, a private email (for verification), and a password;
 * once the email is verified the account receives one trial API key and can sign
 * back in to retrieve it. Each account owns exactly one trial client, minted as
 * a hidden managed client with `expiresAt` so the trial ends on its own.
 *
 * Accounts live at storage/config/accounts.json as a JSON array. Passwords are
 * scrypt hashed. The raw verification code is never persisted (HMAC only) and
 * the raw API key is never stored here (it lives in the managed-client registry).
 */
const crypto = require("node:crypto");
const fs = require("node:fs");

const { accountsPath } = require("../config/paths");
const {
  getDefaultCapabilitiesForAccessLevel,
  normalizeAccessLevel
} = require("../config/api-access");
const { createHttpError } = require("../lib/http-errors");
const { writeFileAtomicSync } = require("../lib/atomic-file");
const { getAuthSecret, signToken, verifyToken } = require("./auth-secret");
const {
  generateManagedApiClientId,
  generateManagedApiClientKey,
  readManagedApiClients,
  removeManagedApiClient,
  rotateManagedApiClientKey,
  upsertManagedApiClient
} = require("./api-client-registry");

const ACCOUNT_ID_PREFIX = "acc_";
const ACCOUNT_ID_BYTES = 8;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,24}$/;
const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "system", "kabbak", "support", "help",
  "moderator", "mod", "guest", "anonymous", "user", "null", "undefined", "me"
]);
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;
const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const TRIAL_DEFAULTS = Object.freeze({ days: 30, accessLevel: "premium" });
const VERIFICATION_TTL_MS = 30 * 60 * 1000;
const VERIFICATION_MAX_ATTEMPTS = 5;
const VERIFICATION_LINK_TTL_MS = 24 * 60 * 60 * 1000;

// Admin panel edits are stored in runtime-settings and win over the env vars.
function runtimeValue(key) {
  try {
    return require("./runtime-settings").getRuntimeSettingValue(key);
  } catch (_error) {
    return undefined;
  }
}

function isSignupEnabled() {
  const runtime = runtimeValue("signupEnabled");
  if (typeof runtime === "boolean") {
    return runtime;
  }
  const raw = String(process.env.KABBAK_SIGNUP_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !["0", "false", "off", "no"].includes(raw);
}

function getTrialPolicy() {
  const runtimeDays = Number(runtimeValue("trialDays"));
  const daysRaw = Number.isFinite(runtimeDays) && runtimeDays > 0
    ? runtimeDays
    : Number(String(process.env.KABBAK_TRIAL_DAYS ?? "").trim());
  const days = Number.isFinite(daysRaw) && daysRaw > 0
    ? Math.min(365, Math.floor(daysRaw))
    : TRIAL_DEFAULTS.days;

  let accessLevel = TRIAL_DEFAULTS.accessLevel;
  try {
    accessLevel = normalizeAccessLevel(
      runtimeValue("trialAccessLevel") || process.env.KABBAK_TRIAL_ACCESS_LEVEL || TRIAL_DEFAULTS.accessLevel
    );
  } catch (_error) {}

  return { days, accessLevel };
}

function trialSupportContact() {
  let email = "";
  let phone = "";
  try {
    const config = require("./dlc-catalog").readPluginConfig("demo-users");
    email = String(config?.supportEmail || "").trim();
    phone = String(config?.supportPhone || "").trim();
  } catch (_error) {}
  return {
    email: email || String(process.env.KABBAK_TRIAL_SUPPORT_EMAIL || "").trim(),
    phone: phone || String(process.env.KABBAK_TRIAL_SUPPORT_PHONE || "").trim()
  };
}

function trialExpiredMessage(contact = null) {
  const source = contact && typeof contact === "object" ? contact : trialSupportContact();
  const email = String(source.email || "").trim();
  const phone = String(source.phone || "").trim();
  if (email && phone) {
    return `This trial has ended. Contact the operator at ${email} or ${phone} to continue.`;
  }
  if (email) {
    return `This trial has ended. Contact the operator at ${email} to continue.`;
  }
  if (phone) {
    return `This trial has ended. Contact the operator at ${phone} to continue.`;
  }
  return "This trial has ended. Contact the operator to continue.";
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function assertEmail(value) {
  const email = normalizeEmail(value);
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw createHttpError(400, "invalid_email", "Enter a valid email address.");
  }
  return email;
}

function assertUsername(value) {
  const username = String(value || "").trim();
  if (!USERNAME_PATTERN.test(username)) {
    throw createHttpError(400, "invalid_username", "Username must be 3-24 letters, numbers, or underscores.");
  }
  if (RESERVED_USERNAMES.has(normalizeUsername(username))) {
    throw createHttpError(400, "invalid_username", "That username is reserved. Choose another.");
  }
  return username;
}

function assertPassword(value) {
  const password = String(value || "");
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw createHttpError(400, "weak_password", `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw createHttpError(400, "weak_password", "Password is too long.");
  }
  return password;
}

function scryptHash(password, salt, params = SCRYPT_PARAMS) {
  const N = Number(params?.N) || SCRYPT_PARAMS.N;
  const r = Number(params?.r) || SCRYPT_PARAMS.r;
  const p = Number(params?.p) || SCRYPT_PARAMS.p;
  const keylen = Number(params?.keylen) || SCRYPT_KEYLEN;
  return crypto.scryptSync(Buffer.from(String(password), "utf8"), salt, keylen, {
    N,
    r,
    p,
    maxmem: 256 * N * r
  });
}

function createPasswordRecord(password) {
  const salt = crypto.randomBytes(16);
  const hash = scryptHash(password, salt, { ...SCRYPT_PARAMS, keylen: SCRYPT_KEYLEN });
  return {
    algo: "scrypt",
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keylen: SCRYPT_KEYLEN,
    salt: salt.toString("hex"),
    hash: hash.toString("hex")
  };
}

function verifyPasswordRecord(record, password) {
  if (!record || record.algo !== "scrypt" || !record.salt || !record.hash) {
    return false;
  }
  const expected = Buffer.from(String(record.hash), "hex");
  const actual = scryptHash(password, Buffer.from(String(record.salt), "hex"), record);
  if (expected.length !== actual.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

function timingSafeEqualHex(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hashVerificationCode(accountId, code) {
  return crypto
    .createHmac("sha256", getAuthSecret())
    .update(`${accountId}:${String(code || "").trim()}`, "utf8")
    .digest("hex");
}

function generateVerificationCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

function createVerificationRecord(accountId, code) {
  const now = Date.now();
  return {
    codeHash: hashVerificationCode(accountId, code),
    sentAt: new Date(now).toISOString(),
    expiresAt: new Date(now + VERIFICATION_TTL_MS).toISOString(),
    attempts: 0
  };
}

function createVerificationLinkToken(accountId) {
  return signToken({ purpose: "email-verify", accountId }, { ttlMs: VERIFICATION_LINK_TTL_MS });
}

// Accounts created before usernames existed derive one from the email local
// part and count as verified, so they keep working.
function normalizeAccountRecord(account) {
  const next = { ...account };
  if (!next.username) {
    const local = String(next.email || "").split("@")[0].replace(/[^A-Za-z0-9_]/g, "").slice(0, 20);
    next.username = local || `user${String(next.id || "").slice(-6)}`;
  }
  next.usernameNormalized = normalizeUsername(next.usernameNormalized || next.username);
  if (typeof next.emailVerified !== "boolean") {
    next.emailVerified = true;
  }
  if (!next.status) {
    next.status = next.emailVerified ? "active" : "pending";
  }
  return next;
}

function readAccounts({ filePath = accountsPath } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((account) => account && typeof account === "object").map(normalizeAccountRecord)
      : [];
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function writeAccounts(accounts, { filePath = accountsPath } = {}) {
  writeFileAtomicSync(filePath, `${JSON.stringify(accounts, null, 2)}\n`);
  return accounts;
}

function generateAccountId(existingAccounts = []) {
  const taken = new Set(
    (Array.isArray(existingAccounts) ? existingAccounts : []).map((account) => account?.id).filter(Boolean)
  );
  let accountId = "";
  do {
    accountId = `${ACCOUNT_ID_PREFIX}${crypto.randomBytes(ACCOUNT_ID_BYTES).toString("hex")}`;
  } while (taken.has(accountId));
  return accountId;
}

// Public shape: never expose the email to clients.
function publicAccount(account) {
  if (!account) return null;
  return {
    id: account.id,
    username: account.username,
    status: account.status || "active",
    emailVerified: account.emailVerified === true,
    createdAt: account.createdAt || "",
    lastLoginAt: account.lastLoginAt || "",
    trial: account.trial || null
  };
}

function findAccountByUsername(username, { filePath = accountsPath } = {}) {
  const normalizedUsername = normalizeUsername(username);
  return readAccounts({ filePath }).find((account) => account.usernameNormalized === normalizedUsername) || null;
}

function findAccountByEmail(email, { filePath = accountsPath } = {}) {
  const normalizedEmail = normalizeEmail(email);
  return readAccounts({ filePath }).find((account) => account.emailNormalized === normalizedEmail) || null;
}

// The trial client id is the public clientId, so this maps a caller back to the
// account that owns it (used to show the owner their own username/email).
function findAccountByClientId(clientId, { filePath = accountsPath } = {}) {
  const id = String(clientId || "").trim();
  if (!id) {
    return null;
  }
  return readAccounts({ filePath }).find((account) => account.trial?.clientId === id) || null;
}

function findAccountByIdentifier(identifier, { filePath = accountsPath } = {}) {
  const value = String(identifier || "").trim();
  if (!value) {
    return null;
  }
  return value.includes("@")
    ? findAccountByEmail(value, { filePath })
    : findAccountByUsername(value, { filePath });
}

function getAccountById(accountId, { filePath = accountsPath } = {}) {
  return readAccounts({ filePath }).find((account) => account.id === accountId) || null;
}

function updateAccount(accountId, patch, { filePath = accountsPath } = {}) {
  const accounts = readAccounts({ filePath });
  const index = accounts.findIndex((account) => account.id === accountId);
  if (index < 0) {
    return null;
  }
  const nextAccount = {
    ...accounts[index],
    ...patch,
    id: accounts[index].id,
    updatedAt: new Date().toISOString()
  };
  accounts[index] = nextAccount;
  writeAccounts(accounts, { filePath });
  return nextAccount;
}

function issueTrial(account, { filePath = accountsPath, clientsFilePath } = {}) {
  const policy = getTrialPolicy();
  const nowMs = Date.now();
  const existingClientId = account?.trial?.clientId || "";

  if (existingClientId) {
    const clients = readManagedApiClients({ filePath: clientsFilePath });
    const existingClient = clients.find((client) => client.id === existingClientId) || null;
    if (existingClient) {
      const expiresMs = Date.parse(existingClient.expiresAt || "");
      const expired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
      return {
        clientId: existingClient.id,
        apiKey: existingClient.key,
        accessLevel: existingClient.accessLevel,
        expiresAt: existingClient.expiresAt || "",
        active: !expired,
        reused: true
      };
    }
  }

  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const clientId = generateManagedApiClientId(clients);
  const apiKey = generateManagedApiClientKey(clients);
  const expiresAt = new Date(nowMs + policy.days * MS_PER_DAY).toISOString();
  const capabilities = getDefaultCapabilitiesForAccessLevel(policy.accessLevel);

  upsertManagedApiClient({
    id: clientId,
    key: apiKey,
    name: account.username || account.id,
    accountId: account.id,
    accessLevel: policy.accessLevel,
    roles: capabilities.roles,
    scopes: capabilities.scopes,
    hidden: true,
    expiresAt
  }, { filePath: clientsFilePath });

  const trial = {
    clientId,
    accessLevel: policy.accessLevel,
    days: policy.days,
    startsAt: new Date(nowMs).toISOString(),
    expiresAt,
    issuedAt: new Date(nowMs).toISOString()
  };
  updateAccount(account.id, { trial }, { filePath });

  return {
    clientId,
    apiKey,
    accessLevel: policy.accessLevel,
    expiresAt,
    active: true,
    reused: false
  };
}

function signUp({ username, email, password, filePath = accountsPath } = {}) {
  const validUsername = assertUsername(username);
  const normalizedEmail = assertEmail(email);
  const validPassword = assertPassword(password);
  const normalizedUsername = normalizeUsername(validUsername);

  const accounts = readAccounts({ filePath });
  if (accounts.some((account) => account.usernameNormalized === normalizedUsername)) {
    throw createHttpError(409, "username_taken", "That username is taken. Try another.");
  }
  if (accounts.some((account) => account.emailNormalized === normalizedEmail)) {
    throw createHttpError(409, "email_taken", "An account already exists for that email. Try signing in instead.");
  }

  const now = new Date().toISOString();
  const accountId = generateAccountId(accounts);
  const code = generateVerificationCode();
  const account = {
    id: accountId,
    username: validUsername,
    usernameNormalized: normalizedUsername,
    email: String(email || "").trim(),
    emailNormalized: normalizedEmail,
    password: createPasswordRecord(validPassword),
    status: "pending",
    emailVerified: false,
    verification: createVerificationRecord(accountId, code),
    createdAt: now,
    updatedAt: now,
    lastLoginAt: "",
    trial: null
  };

  accounts.push(account);
  writeAccounts(accounts, { filePath });

  return {
    account: publicAccount(account),
    email: account.email,
    code,
    expiresAt: account.verification.expiresAt
  };
}

function resendVerification({ username, filePath = accountsPath } = {}) {
  const accounts = readAccounts({ filePath });
  const value = String(username || "").trim();
  const emailLookup = value.includes("@");
  const normalizedUsername = normalizeUsername(value);
  const normalizedEmail = normalizeEmail(value);
  const index = accounts.findIndex((account) => (
    emailLookup
      ? account.emailNormalized === normalizedEmail
      : account.usernameNormalized === normalizedUsername
  ));
  if (index < 0) {
    throw createHttpError(404, "account_not_found", "No account with that username or email.");
  }
  if (accounts[index].emailVerified) {
    throw createHttpError(409, "already_verified", "That account is already verified. Just sign in.");
  }

  const code = generateVerificationCode();
  accounts[index] = {
    ...accounts[index],
    verification: createVerificationRecord(accounts[index].id, code),
    updatedAt: new Date().toISOString()
  };
  writeAccounts(accounts, { filePath });

  return {
    account: publicAccount(accounts[index]),
    email: accounts[index].email,
    code,
    expiresAt: accounts[index].verification.expiresAt
  };
}

// Forgot password: always report "sent" to avoid account enumeration; only an
// existing account actually gets a code.
function invalidResetCode() {
  return createHttpError(400, "invalid_code", "That code is not correct.");
}

// Operator/admin reset: set a new password without the emailed code. The caller
// is responsible for rotating the account's API key if it should be invalidated.
function provisionAccount({
  username,
  email,
  password,
  admin = false,
  accessLevel,
  linkClientId = "",
  filePath = accountsPath,
  clientsFilePath
} = {}) {
  const validUsername = assertUsername(String(username || "").replace(/^@/, ""));
  const validPassword = assertPassword(password);
  const normalizedUsername = normalizeUsername(validUsername);
  const accounts = readAccounts({ filePath });
  const now = new Date().toISOString();
  let account = accounts.find((entry) => entry.usernameNormalized === normalizedUsername) || null;
  const created = !account;

  if (!account) {
    const emailValue = String(email || "").trim() || `${normalizedUsername}@accounts.kabbak`;
    const normalizedEmail = assertEmail(emailValue);
    if (accounts.some((entry) => entry.emailNormalized === normalizedEmail)) {
      throw createHttpError(409, "email_taken", "An account already exists for that email.");
    }
    account = {
      id: generateAccountId(accounts),
      username: validUsername,
      usernameNormalized: normalizedUsername,
      email: emailValue,
      emailNormalized: normalizedEmail,
      password: createPasswordRecord(validPassword),
      status: "active",
      emailVerified: true,
      verification: null,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: "",
      trial: null
    };
    accounts.push(account);
    writeAccounts(accounts, { filePath });
  } else {
    account = updateAccount(account.id, {
      password: createPasswordRecord(validPassword),
      emailVerified: true,
      status: "active",
      ...(email ? { email: String(email).trim(), emailNormalized: assertEmail(email) } : {})
    }, { filePath });
  }

  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const linkedId = String(linkClientId || account.trial?.clientId || "").trim();
  let client = linkedId ? clients.find((entry) => entry.id === linkedId) || null : null;
  if (!client) {
    client = clients.find((entry) => entry.kind !== "app" && normalizeUsername(entry.name) === normalizedUsername) || null;
  }

  const level = String(accessLevel || client?.accessLevel || "premium").trim() || "premium";
  const capabilities = getDefaultCapabilitiesForAccessLevel(level);
  const roles = Array.from(new Set([...(client?.roles || capabilities.roles || []), ...(admin ? ["admin"] : [])]));
  const scopes = Array.from(new Set([...(client?.scopes || capabilities.scopes || []), ...(admin ? ["api:admin"] : [])]));

  if (!client) {
    const nextClients = readManagedApiClients({ filePath: clientsFilePath });
    const clientId = generateManagedApiClientId(nextClients);
    const apiKey = generateManagedApiClientKey(nextClients);
    upsertManagedApiClient({
      id: clientId,
      key: apiKey,
      name: validUsername,
      accountId: account.id,
      accessLevel: level,
      roles,
      scopes,
      hidden: true,
      expiresAt: ""
    }, { filePath: clientsFilePath });
    client = { id: clientId };
  } else {
    upsertManagedApiClient({
      ...client,
      name: client.name || validUsername,
      accountId: account.id,
      accessLevel: level,
      roles,
      scopes,
      expiresAt: ""
    }, { filePath: clientsFilePath });
  }

  updateAccount(account.id, {
    trial: {
      clientId: client.id,
      accessLevel: level,
      days: 0,
      startsAt: account.trial?.startsAt || now,
      expiresAt: "",
      issuedAt: now
    }
  }, { filePath });

  return {
    created,
    account: publicAccount(getAccountById(account.id, { filePath }) || account),
    clientId: client.id,
    admin: roles.includes("admin")
  };
}

// Operator: give an existing API client a password login. The client name stays
// the profile label; the username is only what they type at the gate.
function attachPasswordLogin({
  clientId,
  username,
  email,
  password,
  filePath = accountsPath,
  clientsFilePath
} = {}) {
  const validUsername = assertUsername(String(username || "").replace(/^@/, ""));
  const validPassword = assertPassword(password);
  const id = String(clientId || "").trim();
  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const client = clients.find((entry) => entry.id === id) || null;
  if (!client) {
    throw createHttpError(404, "client_not_found", "No client with that id.");
  }
  if (client.kind === "app") {
    throw createHttpError(409, "not_a_login", "App keys cannot be password logins.");
  }

  const accounts = readAccounts({ filePath });
  const already = accounts.find((entry) => entry.trial?.clientId === client.id || entry.id === client.accountId) || null;
  if (already) {
    throw createHttpError(409, "account_exists", `That client already signs in as @${already.username}.`);
  }

  const normalizedUsername = normalizeUsername(validUsername);
  if (accounts.some((entry) => entry.usernameNormalized === normalizedUsername)) {
    throw createHttpError(409, "username_taken", "That username is already a login.");
  }

  const emailValue = String(email || "").trim() || `${normalizedUsername}@accounts.kabbak`;
  const normalizedEmail = assertEmail(emailValue);
  if (accounts.some((entry) => entry.emailNormalized === normalizedEmail)) {
    throw createHttpError(409, "email_taken", "An account already exists for that email.");
  }

  const now = new Date().toISOString();
  const account = {
    id: generateAccountId(accounts),
    username: validUsername,
    usernameNormalized: normalizedUsername,
    email: emailValue,
    emailNormalized: normalizedEmail,
    password: createPasswordRecord(validPassword),
    status: "active",
    emailVerified: true,
    verification: null,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: "",
    trial: {
      clientId: client.id,
      accessLevel: client.accessLevel || "premium",
      days: 0,
      startsAt: now,
      expiresAt: client.expiresAt || "",
      issuedAt: now
    }
  };
  accounts.push(account);
  writeAccounts(accounts, { filePath });
  upsertManagedApiClient({
    ...client,
    accountId: account.id
  }, { filePath: clientsFilePath });

  return {
    created: true,
    account: publicAccount(getAccountById(account.id, { filePath }) || account),
    clientId: client.id,
    clientName: client.name || ""
  };
}

function setAccountPassword(accountId, password, { filePath = accountsPath } = {}) {
  const account = getAccountById(accountId, { filePath });
  if (!account) {
    return { updated: false };
  }
  const validPassword = assertPassword(password);
  updateAccount(accountId, {
    password: createPasswordRecord(validPassword),
    passwordReset: null
  }, { filePath });
  return {
    updated: true,
    account: publicAccount(getAccountById(accountId, { filePath }) || account)
  };
}

function requestPasswordReset({ identifier, filePath = accountsPath } = {}) {
  const account = findAccountByIdentifier(identifier, { filePath });
  if (!account) {
    return { found: false };
  }

  const existing = account.passwordReset;
  if (existing?.codeHash && Date.parse(existing.expiresAt || "") > Date.now()) {
    return { found: true, throttled: true };
  }

  const code = generateVerificationCode();
  updateAccount(account.id, {
    passwordReset: createVerificationRecord(account.id, code)
  }, { filePath });

  const updated = getAccountById(account.id, { filePath }) || account;
  return {
    found: true,
    account: publicAccount(updated),
    email: account.email,
    code,
    expiresAt: updated.passwordReset.expiresAt
  };
}

function resetPassword({ identifier, code, password, filePath = accountsPath, clientsFilePath } = {}) {
  const validPassword = assertPassword(password);
  const account = findAccountByIdentifier(identifier, { filePath });
  if (!account) {
    throw invalidResetCode();
  }

  const record = account.passwordReset;
  if (!record || !record.codeHash || Date.parse(record.expiresAt || "") <= Date.now()) {
    throw invalidResetCode();
  }
  if (Number(record.attempts || 0) >= VERIFICATION_MAX_ATTEMPTS) {
    throw createHttpError(429, "too_many_attempts", "Too many incorrect codes. Request a new one.");
  }

  const provided = hashVerificationCode(account.id, code);
  if (!timingSafeEqualHex(record.codeHash, provided)) {
    updateAccount(account.id, {
      passwordReset: { ...record, attempts: Number(record.attempts || 0) + 1 }
    }, { filePath });
    throw invalidResetCode();
  }

  let rotated = false;
  if (account.trial?.clientId) {
    rotateManagedApiClientKey(account.trial.clientId, { filePath: clientsFilePath });
    rotated = true;
  }

  updateAccount(account.id, {
    password: createPasswordRecord(validPassword),
    emailVerified: true,
    status: "active",
    passwordReset: null,
    verification: null
  }, { filePath });

  const updated = getAccountById(account.id, { filePath }) || account;
  const trial = issueTrial(updated, { filePath, clientsFilePath });
  return {
    account: publicAccount(getAccountById(account.id, { filePath }) || updated),
    trial,
    rotated
  };
}

function completeVerification(account, { filePath, clientsFilePath } = {}) {
  updateAccount(account.id, { emailVerified: true, status: "active", verification: null }, { filePath });
  const verified = getAccountById(account.id, { filePath }) || account;
  const trial = issueTrial(verified, { filePath, clientsFilePath });
  if (!trial.active) {
    throw createHttpError(403, "trial_expired", trialExpiredMessage());
  }
  return {
    account: publicAccount(getAccountById(account.id, { filePath }) || verified),
    trial
  };
}

// Operator-only: verify an account without the emailed code (delivery may not
// be configured yet) and issue its trial key.
function verifyAccountManually(accountId, { filePath = accountsPath, clientsFilePath } = {}) {
  const id = String(accountId || "").trim();
  const account = id ? getAccountById(id, { filePath }) : null;
  if (!account) {
    throw createHttpError(404, "account_not_found", "No account with that id.");
  }
  return completeVerification(account, { filePath, clientsFilePath });
}

function verifyEmail({ username, code, filePath = accountsPath, clientsFilePath } = {}) {
  const account = findAccountByIdentifier(username, { filePath });
  if (!account) {
    throw createHttpError(404, "account_not_found", "No account with that username or email.");
  }

  // Already verified: never hand out the trial key without proof of ownership.
  // The caller must sign in with the password (POST /auth/login) instead.
  if (account.emailVerified) {
    throw createHttpError(
      409,
      "already_verified",
      "This account is already verified. Sign in with your username or email and password."
    );
  }

  const record = account.verification;
  if (!record || !record.codeHash) {
    throw createHttpError(400, "verification_expired", "Request a new verification code.");
  }
  if (Date.parse(record.expiresAt || "") <= Date.now()) {
    throw createHttpError(400, "verification_expired", "That code has expired. Request a new one.");
  }
  if (Number(record.attempts || 0) >= VERIFICATION_MAX_ATTEMPTS) {
    throw createHttpError(429, "too_many_attempts", "Too many incorrect codes. Request a new one.");
  }

  const provided = hashVerificationCode(account.id, code);
  if (!timingSafeEqualHex(record.codeHash, provided)) {
    updateAccount(account.id, {
      verification: { ...record, attempts: Number(record.attempts || 0) + 1 }
    }, { filePath });
    throw createHttpError(400, "invalid_code", "That code is not correct.");
  }

  return completeVerification(account, { filePath, clientsFilePath });
}

function verifyEmailByToken({ token, filePath = accountsPath, clientsFilePath } = {}) {
  const payload = verifyToken(token);
  if (!payload || payload.purpose !== "email-verify" || !payload.accountId) {
    throw createHttpError(400, "invalid_token", "This verification link is not valid.");
  }
  const account = getAccountById(payload.accountId, { filePath });
  if (!account) {
    throw createHttpError(404, "account_not_found", "This verification link is not valid.");
  }
  return completeVerification(account, { filePath, clientsFilePath });
}

function authenticate({ username, password, filePath = accountsPath } = {}) {
  const account = findAccountByIdentifier(username, { filePath });
  if (!account || !verifyPasswordRecord(account.password, String(password || ""))) {
    throw createHttpError(401, "invalid_credentials", "Username/email or password is incorrect.");
  }
  return account;
}

function login({ username, password, filePath = accountsPath, clientsFilePath } = {}) {
  const account = authenticate({ username, password, filePath });
  if (!account.emailVerified) {
    throw createHttpError(403, "email_not_verified", "Verify your email before signing in.");
  }

  const trial = issueTrial(account, { filePath, clientsFilePath });
  updateAccount(account.id, { lastLoginAt: new Date().toISOString() }, { filePath });

  if (!trial.active) {
    throw createHttpError(403, "trial_expired", trialExpiredMessage());
  }

  return {
    account: publicAccount(getAccountById(account.id, { filePath }) || account),
    trial
  };
}

function trialPayload(result) {
  return {
    account: result.account,
    apiKey: result.trial.apiKey,
    clientId: result.trial.clientId,
    accessLevel: result.trial.accessLevel,
    expiresAt: result.trial.expiresAt
  };
}

function listAccounts({ filePath = accountsPath, clientsFilePath } = {}) {
  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const clientsById = new Map(clients.map((client) => [client.id, client]));
  const nowMs = Date.now();

  return readAccounts({ filePath }).map((account) => {
    const client = account.trial?.clientId ? clientsById.get(account.trial.clientId) || null : null;
    const expiresMs = Date.parse(client?.expiresAt || "");
    return {
      ...publicAccount(account),
      email: account.email,
      trialActive: Boolean(client) && (!Number.isFinite(expiresMs) || expiresMs > nowMs),
      keyPresent: Boolean(client)
    };
  });
}

function extendAccountTrial(accountId, { days, expiresAt, filePath = accountsPath, clientsFilePath } = {}) {
  const id = String(accountId || "").trim();
  const account = id ? getAccountById(id, { filePath }) : null;
  if (!account) {
    throw createHttpError(404, "account_not_found", "No account with that id.");
  }
  const clientId = String(account.trial?.clientId || "").trim();
  if (!clientId) {
    throw createHttpError(409, "trial_not_issued", "Verify the account before extending its trial.");
  }
  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const client = clients.find((entry) => entry.id === clientId) || null;
  if (!client) {
    throw createHttpError(404, "api_client_not_found", "That trial key is missing.");
  }

  let nextExpires = "";
  if (expiresAt != null && String(expiresAt).trim()) {
    const parsed = Date.parse(String(expiresAt));
    if (!Number.isFinite(parsed)) {
      throw createHttpError(400, "invalid_expiry", "expiresAt must be a valid date.");
    }
    nextExpires = new Date(parsed).toISOString();
  } else {
    const addDays = Number(days);
    if (!Number.isFinite(addDays) || addDays <= 0) {
      throw createHttpError(400, "invalid_expiry", "days must be a positive number.");
    }
    const current = Date.parse(client.expiresAt || "");
    const base = Number.isFinite(current) && current > Date.now() ? current : Date.now();
    nextExpires = new Date(base + addDays * MS_PER_DAY).toISOString();
  }

  upsertManagedApiClient({
    ...client,
    hidden: true,
    expiresAt: nextExpires
  }, { filePath: clientsFilePath });
  readManagedApiClients({ filePath: clientsFilePath })
    .filter((entry) => entry.kind === "app" && entry.accountId === account.id)
    .forEach((entry) => {
      upsertManagedApiClient({ ...entry, expiresAt: nextExpires }, { filePath: clientsFilePath });
    });
  updateAccount(account.id, {
    trial: { ...(account.trial || {}), expiresAt: nextExpires }
  }, { filePath });

  return {
    accountId: account.id,
    clientId,
    expiresAt: nextExpires
  };
}

const MAX_APP_KEYS = 8;

function appKeysForParent(parentClientId, clients) {
  const parentId = String(parentClientId || "").trim();
  return clients.filter((client) => client.kind === "app" && client.parentClientId === parentId);
}

function listAppKeys(parentClientId, { clientsFilePath } = {}) {
  return appKeysForParent(parentClientId, readManagedApiClients({ filePath: clientsFilePath }))
    .map((client) => ({
      id: client.id,
      name: client.name,
      createdAt: client.createdAt || "",
      expiresAt: client.expiresAt || ""
    }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

function createAppKey(parentClientId, name, { clientsFilePath } = {}) {
  const parentId = String(parentClientId || "").trim();
  const label = String(name || "").trim().slice(0, 40);
  if (!parentId) {
    throw createHttpError(401, "unauthorized", "Sign in before creating an app key.");
  }
  if (!label) {
    throw createHttpError(400, "invalid_name", "Name the key so you can tell your apps apart.");
  }
  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const parent = clients.find((client) => client.id === parentId && client.kind !== "app") || null;
  if (!parent) {
    throw createHttpError(404, "api_client_not_found", "No account session to attach this key to.");
  }
  if (appKeysForParent(parentId, clients).length >= MAX_APP_KEYS) {
    throw createHttpError(409, "app_key_limit", `You can keep up to ${MAX_APP_KEYS} app keys.`);
  }
  const id = `app_${crypto.randomBytes(8).toString("hex")}`;
  const apiKey = `kabbak_app_${crypto.randomBytes(32).toString("base64url")}`;
  const createdAt = new Date().toISOString();
  upsertManagedApiClient({
    id,
    key: apiKey,
    name: label,
    accountId: parent.accountId || "",
    parentClientId: parentId,
    kind: "app",
    hidden: true,
    accessLevel: parent.accessLevel,
    roles: (parent.roles || []).filter((role) => role !== "admin"),
    scopes: (parent.scopes || []).filter((scope) => scope !== "api:admin"),
    expiresAt: parent.expiresAt || "",
    createdAt
  }, { filePath: clientsFilePath, mergeExisting: false });
  return {
    id,
    name: label,
    apiKey,
    createdAt,
    expiresAt: parent.expiresAt || ""
  };
}

function deleteAppKey(parentClientId, keyId, { clientsFilePath } = {}) {
  const parentId = String(parentClientId || "").trim();
  const id = String(keyId || "").trim();
  const clients = readManagedApiClients({ filePath: clientsFilePath });
  const existing = clients.find((client) => client.id === id && client.kind === "app" && client.parentClientId === parentId) || null;
  if (!existing) {
    throw createHttpError(404, "app_key_not_found", "That app key was not found.");
  }
  removeManagedApiClient(id, { filePath: clientsFilePath });
  return { removed: true, id };
}

function removeAccount(accountId, { filePath = accountsPath, clientsFilePath } = {}) {
  const accounts = readAccounts({ filePath });
  const account = accounts.find((entry) => entry.id === accountId) || null;
  if (!account) {
    return { removed: false };
  }

  if (account.trial?.clientId) {
    try {
      removeManagedApiClient(account.trial.clientId, { filePath: clientsFilePath });
    } catch (_error) {}
  }
  readManagedApiClients({ filePath: clientsFilePath })
    .filter((client) => client.kind === "app" && (client.accountId === account.id || client.parentClientId === account.trial?.clientId))
    .forEach((client) => {
      try {
        removeManagedApiClient(client.id, { filePath: clientsFilePath });
      } catch (_error) {}
    });

  writeAccounts(accounts.filter((entry) => entry.id !== accountId), { filePath });
  return { removed: true, account: publicAccount(account) };
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  VERIFICATION_TTL_MS,
  getTrialPolicy,
  isSignupEnabled,
  trialExpiredMessage,
  normalizeEmail,
  normalizeUsername,
  createVerificationLinkToken,
  trialPayload,
  readAccounts,
  signUp,
  resendVerification,
  verifyEmail,
  verifyEmailByToken,
  requestPasswordReset,
  resetPassword,
  setAccountPassword,
  provisionAccount,
  attachPasswordLogin,
  login,
  authenticate,
  issueTrial,
  findAccountByUsername,
  findAccountByEmail,
  verifyAccountManually,
  findAccountByClientId,
  findAccountByIdentifier,
  getAccountById,
  listAccounts,
  extendAccountTrial,
  listAppKeys,
  createAppKey,
  deleteAppKey,
  removeAccount,
  publicAccount,
  verifyPasswordRecord
};
