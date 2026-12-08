/* Regression tests for the auth release:
 *  - C1: POST /auth/verify never returns an API key for an already-verified account.
 *  - H1: the email dev fallback (devCode in responses) is off by default and in production.
 *  - H2: captcha tokens are single-use and do not carry the answer or a hash of it. */
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  createIsolatedApi,
  createAuthTestApp,
  listen,
  request,
  solvePrompt
} = require("./helpers/isolated-api");

const ENV_KEYS = [
  "NODE_ENV",
  "KABBAK_EMAIL_DEV_FALLBACK",
  "KABBAK_RUNTIME_SETTINGS_PATH",
  "KABBAK_MAIL_TRANSPORT",
  "KABBAK_MAIL_FROM",
  "KABBAK_SMTP_URL",
  "KABBAK_SMTP_HOST",
  "KABBAK_RESEND_API_KEY",
  "KABBAK_RESEND_API_URL"
];
const savedEnv = {};

let isolated;
let accounts;
let mail;
let captcha;
let server;
let base;

before(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  isolated = createIsolatedApi();
  process.env.KABBAK_RUNTIME_SETTINGS_PATH = `${isolated.root}/storage/config/runtime-settings.json`;

  accounts = isolated.load("services/account-service");
  mail = isolated.load("services/mail-service");
  captcha = isolated.load("services/captcha-service");

  const { app, base: authBase } = createAuthTestApp(isolated);
  base = authBase;
  server = await listen(app);
});

after(async () => {
  await server?.close();
  isolated?.cleanup();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  delete process.env.NODE_ENV;
  delete process.env.KABBAK_EMAIL_DEV_FALLBACK;
});

async function newCaptcha() {
  const result = await request("POST", `${server.url}${base}/challenge`);
  assert.equal(result.status, 200);
  return result.body.data;
}

async function signup(username) {
  const challenge = await newCaptcha();
  return request("POST", `${server.url}${base}/signup`, {
    username,
    email: `${username}@example.com`,
    password: "correct horse battery",
    captchaToken: challenge.token,
    captchaAnswer: String(solvePrompt(challenge.prompt))
  });
}

function decodeTokenPayload(token) {
  const encoded = String(token).slice(0, String(token).lastIndexOf("."));
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

describe("C1: POST /auth/verify for an already-verified account", () => {
  test("returns 409 already_verified and no API key, with or without a code", async () => {
    process.env.KABBAK_EMAIL_DEV_FALLBACK = "1";
    const created = await signup("verifieduser");
    assert.equal(created.status, 201);
    const code = created.body.data.devCode;
    assert.match(String(code), /^\d{6}$/);

    // Genuine first verification with the emailed code still returns the trial key.
    const verified = await request("POST", `${server.url}${base}/verify`, { username: "verifieduser", code });
    assert.equal(verified.status, 200);
    const issuedKey = verified.body.data.apiKey;
    assert.ok(issuedKey, "first verification should issue a trial key");

    for (const body of [
      { username: "verifieduser" },
      { username: "verifieduser", code: "" },
      { username: "verifieduser", code },
      { username: "verifieduser", code: "000000" },
      { identifier: "verifieduser@example.com" }
    ]) {
      const replay = await request("POST", `${server.url}${base}/verify`, body);
      assert.equal(replay.status, 409, JSON.stringify(body));
      assert.equal(replay.body.error, "already_verified");
      assert.equal(replay.body.data, undefined);
      assert.ok(!replay.text.includes(issuedKey), "response must not contain the API key");
      assert.ok(!/"apiKey"/.test(replay.text), "response must not contain an apiKey field");
    }

    // The owner can still get the key by signing in with the password.
    const login = await request("POST", `${server.url}${base}/login`, {
      username: "verifieduser",
      password: "correct horse battery"
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.apiKey, issuedKey);
  });

  test("service: verifyEmail rejects verified accounts without touching the trial", () => {
    const signedUp = accounts.signUp({
      username: "svcverified",
      email: "svcverified@example.com",
      password: "correct horse battery"
    });
    accounts.verifyEmail({ username: "svcverified", code: signedUp.code });

    assert.throws(
      () => accounts.verifyEmail({ username: "svcverified" }),
      (error) => error.status === 409 && error.code === "already_verified"
    );
  });
});

describe("H1: email dev fallback", () => {
  test("is off by default", async () => {
    assert.equal(mail.isDevFallbackEnabled(), false);

    const providers = await request("GET", `${server.url}${base}/providers`);
    assert.equal(providers.status, 200);
    assert.equal(providers.body.data.emailVerification.devFallback, false);
    assert.equal(providers.body.data.emailAvailable, false);

    const created = await signup("nodevcode");
    assert.equal(created.status, 403);
    assert.equal(created.body.error, "email_not_configured");
    assert.ok(!created.text.includes("devCode"));
  });

  test("is on only with an explicit opt-in outside production", async () => {
    process.env.KABBAK_EMAIL_DEV_FALLBACK = "1";
    assert.equal(mail.isDevFallbackEnabled(), true);

    const created = await signup("withdevcode");
    assert.equal(created.status, 201);
    assert.match(String(created.body.data.devCode), /^\d{6}$/);

    const resent = await request("POST", `${server.url}${base}/resend`, { username: "withdevcode" });
    assert.equal(resent.status, 200);
    assert.match(String(resent.body.data.devCode), /^\d{6}$/);
  });

  test("explicit opt-in values other than truthy stay off", () => {
    for (const value of ["0", "false", "no", "off", ""]) {
      process.env.KABBAK_EMAIL_DEV_FALLBACK = value;
      assert.equal(mail.isDevFallbackEnabled(), false, `value=${JSON.stringify(value)}`);
    }
  });

  test("no devCode is returned when email is configured but delivery fails", async () => {
    const http = require("node:http");
    const stub = http.createServer((_req, res) => { res.statusCode = 500; res.end("nope"); });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    process.env.KABBAK_MAIL_TRANSPORT = "resend";
    process.env.KABBAK_RESEND_API_KEY = "re_test";
    process.env.KABBAK_MAIL_FROM = "KABBAK <no-reply@example.com>";
    process.env.KABBAK_RESEND_API_URL = `http://127.0.0.1:${stub.address().port}/emails`;
    try {
      assert.equal(mail.isMailConfigured(), true);
      assert.equal(mail.isDevFallbackEnabled(), false);

      const created = await signup("deliveryfails");
      assert.equal(created.status, 201);
      assert.equal(created.body.data.emailDelivered, false);
      assert.ok(!created.text.includes("devCode"));

      const resent = await request("POST", `${server.url}${base}/resend`, { username: "deliveryfails" });
      assert.equal(resent.status, 200);
      assert.ok(!resent.text.includes("devCode"));

      const challenge = await newCaptcha();
      const forgot = await request("POST", `${server.url}${base}/forgot`, {
        identifier: "deliveryfails",
        captchaToken: challenge.token,
        captchaAnswer: String(solvePrompt(challenge.prompt))
      });
      assert.equal(forgot.status, 200);
      assert.deepEqual(forgot.body.data, { sent: true });
    } finally {
      for (const key of ["KABBAK_MAIL_TRANSPORT", "KABBAK_RESEND_API_KEY", "KABBAK_MAIL_FROM", "KABBAK_RESEND_API_URL"]) {
        delete process.env[key];
      }
      await new Promise((resolve) => stub.close(resolve));
    }
  });

  test("is always off in production, even when opted in", async () => {
    process.env.NODE_ENV = "production";
    process.env.KABBAK_EMAIL_DEV_FALLBACK = "1";
    assert.equal(mail.isDevFallbackEnabled(), false);

    const providers = await request("GET", `${server.url}${base}/providers`);
    assert.equal(providers.body.data.emailVerification.devFallback, false);

    const resent = await request("POST", `${server.url}${base}/resend`, { username: "withdevcode" });
    assert.equal(resent.status, 403);
    assert.ok(!resent.text.includes("devCode"));
  });
});

describe("H2: captcha", () => {
  test("token does not contain the answer or any hash of it", async () => {
    const challenge = await newCaptcha();
    const payload = decodeTokenPayload(challenge.token);
    assert.equal(payload.purpose, "captcha");
    assert.deepEqual(Object.keys(payload).sort(), ["exp", "id", "purpose"]);

    const answer = solvePrompt(challenge.prompt);
    const decoded = Buffer.from(challenge.token.split(".")[0], "base64url").toString("utf8");
    const hashes = [String(answer), `${payload.id}:${answer}`, `captcha:${payload.id}:${answer}`]
      .flatMap((value) => [
        crypto.createHash("sha256").update(value).digest("hex"),
        crypto.createHash("sha256").update(value).digest("base64url")
      ]);
    for (const hash of hashes) {
      assert.ok(!decoded.includes(hash), "token payload must not embed a hash of the answer");
    }
    assert.ok(!Object.values(payload).includes(answer), "token payload must not embed the answer");
  });

  test("choices do not reveal the answer (it is not always the largest)", () => {
    let answerWasNotMax = 0;
    let usedSubtraction = 0;
    for (let index = 0; index < 200; index += 1) {
      const challenge = captcha.createChallenge();
      const answer = solvePrompt(challenge.prompt);
      assert.ok(challenge.choices.includes(answer));
      if (Math.max(...challenge.choices) !== answer) answerWasNotMax += 1;
      if (/[−-]/.test(challenge.prompt)) usedSubtraction += 1;
    }
    assert.ok(answerWasNotMax > 20, "answer should not always be the largest choice");
    assert.ok(usedSubtraction > 20, "subtraction prompts should be generated");
  });

  test("a correct answer works once and the token cannot be replayed", () => {
    const challenge = captcha.createChallenge();
    const answer = solvePrompt(challenge.prompt);
    assert.equal(captcha.verifyChallenge({ token: challenge.token, answer }), true);
    assert.equal(captcha.verifyChallenge({ token: challenge.token, answer }), false);
  });

  test("a wrong attempt consumes the challenge", () => {
    const challenge = captcha.createChallenge();
    const answer = solvePrompt(challenge.prompt);
    assert.equal(captcha.verifyChallenge({ token: challenge.token, answer: answer + 100 }), false);
    assert.equal(captcha.verifyChallenge({ token: challenge.token, answer }), false);
  });

  test("expired challenges are rejected", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const challenge = captcha.createChallenge();
    const answer = solvePrompt(challenge.prompt);
    t.mock.timers.tick(captcha.CHALLENGE_TTL_MS + 1000);
    assert.equal(captcha.verifyChallenge({ token: challenge.token, answer }), false);
  });

  test("tampered or foreign tokens are rejected over HTTP", async () => {
    process.env.KABBAK_EMAIL_DEV_FALLBACK = "1";
    const challenge = await newCaptcha();
    const answer = String(solvePrompt(challenge.prompt));
    const tampered = `${challenge.token.slice(0, -2)}xx`;
    const bad = await request("POST", `${server.url}${base}/signup`, {
      username: "tampered",
      email: "tampered@example.com",
      password: "correct horse battery",
      captchaToken: tampered,
      captchaAnswer: answer
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "captcha_failed");

    // Replaying a solved challenge through signup fails the second time.
    process.env.KABBAK_EMAIL_DEV_FALLBACK = "1";
    const body = {
      username: "replayone",
      email: "replayone@example.com",
      password: "correct horse battery",
      captchaToken: challenge.token,
      captchaAnswer: answer
    };
    const first = await request("POST", `${server.url}${base}/signup`, body);
    assert.equal(first.status, 201);
    const second = await request("POST", `${server.url}${base}/signup`, {
      ...body,
      username: "replaytwo",
      email: "replaytwo@example.com"
    });
    assert.equal(second.status, 400);
    assert.equal(second.body.error, "captcha_failed");
  });
});
