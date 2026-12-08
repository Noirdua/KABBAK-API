/* captcha-service.js — lightweight custom captcha.
 * Challenges are kept server-side in memory, keyed by a random id. The client
 * token is that id signed with the auth secret; it never contains the answer or
 * any hash of it. Each challenge is single-use: the first verification attempt
 * (correct or not) consumes it, and unused challenges expire after the TTL.
 * Email verification plus rate limiting are the primary abuse controls; this
 * just makes scripted signup a little harder. */
const crypto = require("node:crypto");

const { getAuthSecret, signToken, verifyToken } = require("./auth-secret");

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

// id -> { answerMac, expiresAt }. In-memory only: a restart just means the
// client fetches a new challenge (the GUI already refreshes on captcha_failed).
const challenges = new Map();
const MAX_PENDING_CHALLENGES = 10000;

function answerMac(id, answer) {
  return crypto
    .createHmac("sha256", getAuthSecret())
    .update(`captcha:${id}:${String(answer ?? "").trim()}`, "utf8")
    .digest();
}

function pruneExpiredChallenges(now = Date.now()) {
  for (const [id, entry] of challenges) {
    if (entry.expiresAt <= now) {
      challenges.delete(id);
    }
  }
}

function storeChallenge(id, answer, expiresAt) {
  pruneExpiredChallenges();
  // Bound memory if someone floods POST /auth/challenge: drop the oldest.
  while (challenges.size >= MAX_PENDING_CHALLENGES) {
    const oldest = challenges.keys().next().value;
    challenges.delete(oldest);
  }
  challenges.set(id, { answerMac: answerMac(id, answer), expiresAt });
}

function randomInt(min, max) {
  return crypto.randomInt(min, max + 1);
}

function buildChoices(answer) {
  const choices = new Set([answer]);
  let guard = 0;
  while (choices.size < 4 && guard < 40) {
    guard += 1;
    const candidate = answer + randomInt(1, 9) * (crypto.randomInt(0, 2) === 0 ? -1 : 1);
    if (candidate >= 0) {
      choices.add(candidate);
    }
  }

  const list = [...choices];
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = randomInt(0, index);
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

function createChallenge() {
  let left = randomInt(2, 19);
  let right = randomInt(2, 19);
  let answer = left + right;
  let prompt = `What is ${left} + ${right}?`;

  if (crypto.randomInt(0, 2) === 1) {
    if (right > left) {
      [left, right] = [right, left];
    }
    answer = left - right;
    prompt = `What is ${left} − ${right}?`;
  }

  const id = crypto.randomBytes(16).toString("hex");
  storeChallenge(id, answer, Date.now() + CHALLENGE_TTL_MS);
  const token = signToken({ id, purpose: "captcha" }, { ttlMs: CHALLENGE_TTL_MS });

  return {
    id,
    prompt,
    choices: buildChoices(answer),
    token,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS).toISOString()
  };
}

function verifyChallenge({ token, answer } = {}) {
  const payload = verifyToken(token);
  if (!payload || payload.purpose !== "captcha" || typeof payload.id !== "string" || !payload.id) {
    return false;
  }

  const entry = challenges.get(payload.id);
  // Single use: consume on any attempt, right or wrong.
  challenges.delete(payload.id);
  if (!entry || entry.expiresAt <= Date.now()) {
    return false;
  }

  return crypto.timingSafeEqual(entry.answerMac, answerMac(payload.id, answer));
}

module.exports = {
  CHALLENGE_TTL_MS,
  createChallenge,
  verifyChallenge
};
