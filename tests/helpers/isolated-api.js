/* isolated-api.js — run the API (or just its auth routes) against a throwaway copy of src/.
 *
 * Storage paths (accounts, managed clients, auth secret) resolve relative to the
 * project root, so tests copy src/ into a temp dir and load the modules from
 * there. The real storage/ directory is never touched. */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..", "..");

function createIsolatedApi() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kabbak-api-test-"));
  fs.cpSync(path.join(projectRoot, "src"), path.join(root, "src"), { recursive: true });
  fs.copyFileSync(path.join(projectRoot, "package.json"), path.join(root, "package.json"));
  fs.symlinkSync(path.join(projectRoot, "node_modules"), path.join(root, "node_modules"), "dir");
  fs.mkdirSync(path.join(root, "storage", "config"), { recursive: true });

  return {
    root,
    load: (relative) => require(path.join(root, "src", relative)),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

// Minimal app with just the public /auth routes, wired like src/app.js (request
// context helpers + JSON error envelope) but without rate limiting.
function createAuthTestApp(isolated) {
  const express = require("express");
  const { attachRequestContext } = isolated.load("middleware/request-context");
  const { createApiErrorHandler } = isolated.load("middleware/error-handler");
  const { createAuthRoutes } = isolated.load("routes/auth");
  const { apiBasePath } = isolated.load("config/service");

  const app = express();
  app.use(express.json());
  app.use(attachRequestContext);
  app.use(`${apiBasePath}/auth`, createAuthRoutes());
  app.use(createApiErrorHandler({ logger: { error() {}, warn() {}, log() {} } }));
  return { app, base: `${apiBasePath}/auth` };
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

// Two call styles are supported:
//   request(method, url, body)                  — auth tests (body sent as JSON)
//   request(method, url, { body, headers })     — proxy/IP tests (extra request headers)
function isRequestOptions(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => key === "body" || key === "headers")
    && (Object.prototype.hasOwnProperty.call(value, "body") || Object.prototype.hasOwnProperty.call(value, "headers"));
}

async function request(method, url, bodyOrOptions) {
  const options = isRequestOptions(bodyOrOptions) ? bodyOrOptions : { body: bodyOrOptions };
  const { body, headers = {} } = options;
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_error) {}
  return { status: response.status, body: json, text, headers: response.headers };
}

// Solve a captcha prompt the way a real client does: read the arithmetic.
function solvePrompt(prompt) {
  const match = /(\d+)\s*([+−-])\s*(\d+)/.exec(prompt);
  if (!match) throw new Error(`Unrecognised captcha prompt: ${prompt}`);
  const left = Number(match[1]);
  const right = Number(match[3]);
  return match[2] === "+" ? left + right : left - right;
}

module.exports = {
  createIsolatedApi,
  createAuthTestApp,
  listen,
  request,
  solvePrompt
};
