/* isolated-api.js — run the API against a throwaway copy of src/.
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

async function request(method, url, { body, headers = {} } = {}) {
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

module.exports = {
  createIsolatedApi,
  listen,
  request
};
