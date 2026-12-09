import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AUTH_TOKEN_ENV, getEnvAuthToken, parseConfigText } from "../src/core/config.js";
import { ConfigManager } from "../src/core/config-manager.js";
import { findAvailablePort } from "../src/core/port.js";

const MODEL = "  - name: m1\n    provider: openai-chat\n    base_url: http://127.0.0.1:9/v1\n    model: m1\n    api_key: k\n";
const configWithToken = (token: string, port = 3000) => `server:\n  port: ${port}\n  auth:\n    token: ${token}\nmodels:\n${MODEL}`;

/** Runs `fn` with NANOLLM_AUTH_TOKEN set to `value` (or removed), restoring the previous value afterwards. */
function withEnvToken<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env[AUTH_TOKEN_ENV];
  if (value === undefined) delete process.env[AUTH_TOKEN_ENV];
  else process.env[AUTH_TOKEN_ENV] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[AUTH_TOKEN_ENV];
    else process.env[AUTH_TOKEN_ENV] = previous;
  }
}

test("NANOLLM_AUTH_TOKEN replaces server.auth.token from the file", () => {
  withEnvToken("from-env", () => {
    assert.equal(parseConfigText(configWithToken("from-file")).auth?.token, "from-env");
    assert.equal(parseConfigText("models: []\n").auth?.token, "from-env", "also applies when the file has no token");
  });
});

test("an unset or blank NANOLLM_AUTH_TOKEN keeps the file's token", () => {
  withEnvToken(undefined, () => assert.equal(parseConfigText(configWithToken("from-file")).auth?.token, "from-file"));
  withEnvToken("   ", () => {
    assert.equal(getEnvAuthToken(), undefined);
    assert.equal(parseConfigText(configWithToken("from-file")).auth?.token, "from-file");
  });
});

test("a client token may not reuse the admin token from NANOLLM_AUTH_TOKEN", () => {
  withEnvToken("from-env", () => {
    assert.throws(
      () => parseConfigText(`${configWithToken("from-file")}tokens:\n  - name: client\n    value: from-env\n`),
      /same value as 'server\.auth\.token'/,
    );
  });
});

test("editing server.auth.token in the file while NANOLLM_AUTH_TOKEN is set changes nothing and needs no restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nanollm-auth-env-"));
  const configPath = join(dir, "config.yaml");
  writeFileSync(configPath, configWithToken("file-one"));
  withEnvToken("from-env", () => {
    const manager = new ConfigManager(configPath);
    t.after(() => { manager.dispose(); rmSync(dir, { recursive: true, force: true }); });
    assert.equal(manager.getActiveSnapshot().effectiveConfig.auth?.token, "from-env");
    const result = manager.applyText(configWithToken("file-two"), "ui");
    assert.equal(result.snapshot.effectiveConfig.auth?.token, "from-env");
    assert.deepEqual(result.requiresRestartFields, []);
  });
});

test("the gateway warns at startup and only accepts the token from NANOLLM_AUTH_TOKEN", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nanollm-auth-env-"));
  const port = await findAvailablePort(4600);
  const configPath = join(dir, "config.yaml");
  writeFileSync(configPath, configWithToken("from-file", port));
  const env: NodeJS.ProcessEnv = { ...process.env, [AUTH_TOKEN_ENV]: "from-env" };
  delete env.PORT;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("server.ts"), "--config", configPath, "--storage", "memory"],
    { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, "close"); child.kill(); await closed; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const base = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 30000; ;) {
    if (child.exitCode !== null) assert.fail("server exited:\n" + log);
    if (await fetch(base + "/health").then((r) => r.ok, () => false)) break;
    if (Date.now() > deadline) assert.fail("server did not start:\n" + log);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  assert.match(log, /\[CONFIG\] admin token is read from the NANOLLM_AUTH_TOKEN environment variable; server\.auth\.token in .*config\.yaml is ignored/);
  const modelNames = async (token: string) => {
    const response = await fetch(base + "/v1/models", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) return [];
    return ((await response.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
  };
  assert.deepEqual(await modelNames("from-env"), ["m1"]);
  assert.deepEqual(await modelNames("from-file"), [], "the file's token no longer grants access");
});
