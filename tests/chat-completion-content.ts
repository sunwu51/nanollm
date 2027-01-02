import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";

test("Chat Completions flattens only pure text arrays at the HTTP response boundary", { timeout: 60000 }, async t => {
  const text = (s: string) => ({ type: "text", text: s });
  const variants = [
    [text('{"ok":'), text("true}")],
    [text("hello "), text("world")],
    "existing",
    null,
    [text("caption"), { type: "image_url", image_url: { url: "https://example.invalid/image.png" } }],
    [text("audio"), { type: "audio", data: "abc" }],
    [text("warning"), { type: "refusal", refusal: "no" }],
    [{ ...text("annotated"), annotations: [{ type: "citation" }] }],
    [text(""), text("")],
    [],
  ];
  const chat = {
    id: "chatcmpl_test", object: "chat.completion", created: 1, model: "chat",
    choices: variants.map((content, index) => ({
      index, message: { role: "assistant", content, refusal: null }, finish_reason: "stop", logprobs: null,
    })),
    usage: { prompt_tokens: 35, completion_tokens: 12, total_tokens: 47 },
  };
  const responses = {
    id: "resp_test", object: "response", created_at: 1, model: "luna", status: "completed",
    output: [{ id: "msg_test", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: '{"ok":', annotations: [] }, { type: "output_text", text: "true}", annotations: [] }] }],
    usage: { input_tokens: 35, output_tokens: 12, total_tokens: 47 },
  };
  const anthropic = {
    id: "msg_test", type: "message", role: "assistant", model: "claude", stop_reason: "end_turn",
    content: [text("hello "), text("world")], usage: { input_tokens: 35, output_tokens: 12 },
  };
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url?.endsWith("/responses") ? responses : req.url?.endsWith("/messages") ? anthropic : chat));
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}/v1`;
  const probe = http.createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = (probe.address() as import("node:net").AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  const dir = mkdtempSync(join(tmpdir(), "nanollm-chat-content-"));
  const configPath = join(dir, "config.yaml");
  writeFileSync(configPath, stringify({ models: [
    { name: "chat", provider: "openai-chat", base_url: upstreamBase, api_key: "k", model: "chat" },
    { name: "luna", provider: "openai-responses", base_url: upstreamBase, api_key: "k", model: "luna" },
    { name: "claude", provider: "anthropic", base_url: upstreamBase, api_key: "k", model: "claude" },
  ] }));
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts", "--config", configPath, "--storage", "memory"],
    { cwd: process.cwd(), env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", d => { log += d; }); child.stderr.on("data", d => { log += d; });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 30000; ;) {
    if (child.exitCode !== null) assert.fail("server exited:\n" + log);
    if (await fetch(base + "/health").then(r => r.ok, () => false)) break;
    if (Date.now() > deadline) assert.fail("server did not start:\n" + log);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const post = async (path: string, body: unknown): Promise<any> => {
    const response = await fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, log);
    return response.json();
  };
  const request = (model: string) => ({
    model, stream: false, messages: [{ role: "user", content: "Reply briefly" }], max_tokens: 32,
  });
  const direct = await post("/v1/chat/completions", request("chat"));
  assert.deepEqual(direct.choices.map((choice: any) => choice.message.content),
    ['{"ok":true}', "hello world", ...variants.slice(2, 8), "", []]);
  assert.deepEqual(direct.usage, chat.usage);
  assert.deepEqual(direct.choices.map((choice: any) => choice.finish_reason), variants.map(() => "stop"));
  const converted = await post("/v1/chat/completions", request("luna"));
  assert.equal(converted.choices[0].message.content, '{"ok":true}');
  assert.equal(converted.choices[0].finish_reason, "stop");
  assert.equal((await post("/v1/chat/completions", request("claude"))).choices[0].message.content, "hello world");
  // Native protocol output remains in its original block format.
  assert.deepEqual((await post("/v1/responses", { model: "luna", input: "hi", stream: false })).output, responses.output);
  assert.deepEqual((await post("/v1/messages", request("claude"))).content, anthropic.content);
});
