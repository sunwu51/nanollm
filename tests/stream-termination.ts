import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import { createSSEConverter, createUsageCollector, formatDone, formatSSE, SSEParser } from "../src/converters/streams.js";

type Json = Record<string, any>;
type Format = "openai-chat" | "openai-responses" | "anthropic";

const sse = (event: Json) => formatSSE(event, event.type);
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const chatChunk = (delta: Json, finish_reason: string | null = null) => sse({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] });
const chatUsage = sse({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage });
const anthropicStart = [
  { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
].map(sse);
const responsesStart = [{ type: "response.created", response: { id: "r", model: "m", created_at: 1 } }].map(sse);

/** Streams that fail after they started, as each protocol reports it. */
const FAILED: Record<Format, string[]> = {
  "anthropic": [...anthropicStart, sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })],
  "openai-responses": [...responsesStart, sse({ type: "response.failed", response: { id: "r", status: "failed", error: { code: "rate_limit_exceeded", message: "Slow down" } } })],
  "openai-chat": [chatChunk({ content: "partial" }), sse({ error: { type: "server_error", message: "Provider disconnected" } }), formatDone()],
};
const COMPLETED: Record<string, string[]> = {
  "anthropic": [...anthropicStart, ...[{ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, { type: "message_stop" }].map(sse)],
  "openai-chat": [chatChunk({ content: "partial" }), chatChunk({}, "stop"), chatUsage, formatDone()],
};

/** Streams that fail after the finish reason or usage, when success is announced but not confirmed. */
const FAILED_LATE: Record<"openai-chat" | "anthropic", string[]> = {
  "openai-chat": [chatChunk({ content: "partial" }), chatChunk({}, "stop"), chatUsage, ...FAILED["openai-chat"].slice(1)],
  "anthropic": [...COMPLETED["anthropic"].slice(0, -1), FAILED["anthropic"].at(-1)!],
};

function events(text: string): Json[] {
  const parser = new SSEParser();
  return [...parser.push(text), ...parser.flush()].map((event) => JSON.parse(event.data));
}

function assertFailed(target: Format, text: string, message: string, type?: string) {
  const all = events(text), last = all.at(-1)!;
  const error = target === "openai-responses" ? last.response?.error : last.error;
  assert.equal(error?.message, message, text);
  if (target === "openai-responses") { assert.equal(last.type, "response.failed"); assert.equal(last.response.status, "failed"); }
  if (target === "anthropic") assert.equal(last.type, "error");
  if (type) assert.equal(error.code ?? error.type, type);
  assert.doesNotMatch(text, /\[DONE\]|"finish_reason":"|response\.completed|message_delta|message_stop/, "a failed stream must not look finished");
}

test("an upstream error is converted to the target protocol's own error event", () => {
  const cases: [Format, Format, string, string][] = [
    ["anthropic", "openai-chat", "Overloaded", "overloaded_error"],
    ["anthropic", "openai-responses", "Overloaded", "server_error"],
    ["openai-responses", "openai-chat", "Slow down", "rate_limit_exceeded"],
    ["openai-responses", "anthropic", "Slow down", "rate_limit_error"],
    ["openai-chat", "openai-responses", "Provider disconnected", "server_error"],
    ["openai-chat", "anthropic", "Provider disconnected", "api_error"],
  ];
  for (const [from, to, message, type] of cases) {
    const converter = createSSEConverter(from, to), collector = createUsageCollector(from);
    let out = "";
    for (const chunk of FAILED[from]) { out += converter.push(chunk).join(""); collector.push(chunk); }
    out += converter.flush().join("");
    collector.finish();
    assertFailed(to, out, message, type);
    assert.equal(collector.hasFailed(), true, from);
    assert.equal(collector.hasCompleted(), false, from);
  }
});

test("an error after the finish reason or usage is not preceded by a successful end", () => {
  const cases: [keyof typeof FAILED_LATE, Format, string][] = [
    ["openai-chat", "openai-responses", "Provider disconnected"],
    ["openai-chat", "anthropic", "Provider disconnected"],
    ["anthropic", "openai-chat", "Overloaded"],
    ["anthropic", "openai-responses", "Overloaded"],
  ];
  for (const [from, to, message] of cases) {
    const converter = createSSEConverter(from, to), collector = createUsageCollector(from);
    let out = "";
    for (const chunk of FAILED_LATE[from]) { out += converter.push(chunk).join(""); collector.push(chunk); }
    assertFailed(to, out + converter.flush().join(""), message);
    assert.equal(collector.hasFailed(), true);
    assert.equal(collector.hasCompleted(), false);
  }
});

test("several message_delta events produce one end with the cumulative usage", () => {
  const deltas = [
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { input_tokens: 7, output_tokens: 2 } },
    { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
  ].map(sse);
  // With message_stop, and with an upstream that closes without it.
  for (const tail of [sse({ type: "message_stop" }), ""]) {
    const text = [...anthropicStart, ...deltas, tail].join("");
    const responses = createSSEConverter("anthropic", "openai-responses");
    const ends = events([...responses.push(text), ...responses.flush()].join("")).filter((event) => event.type === "response.completed");
    assert.equal(ends.length, 1);
    assert.deepEqual([ends[0].response.usage.input_tokens, ends[0].response.usage.output_tokens], [7, 5]);
    const chat = createSSEConverter("anthropic", "openai-chat");
    const reasons = events([...chat.push(text), ...chat.flush()].join("")).map((event) => event.choices[0].finish_reason).filter(Boolean);
    assert.deepEqual(reasons, ["length"]);
  }
});

test("an error without details still ends the stream as failed", () => {
  const converter = createSSEConverter("openai-responses", "openai-chat");
  const out = [...converter.push(responsesStart.join("") + sse({ type: "response.failed", response: { id: "r", status: "failed", error: null } })), ...converter.flush()].join("");
  assertFailed("openai-chat", out, "Upstream stream reported an error", "server_error");
});

test("a chat stream is complete only after the whole [DONE] frame", () => {
  const done = formatDone();
  for (const tail of [chatUsage, ""]) {
    for (let cut = 0; cut < done.length; cut++) {
      const collector = createUsageCollector("openai-chat");
      collector.push(chatChunk({ content: "ok" }) + chatChunk({}, "stop") + tail + done.slice(0, cut));
      assert.equal(collector.hasCompleted(), false, `premature close at offset ${cut}`);
      collector.push(done.slice(cut));
      assert.equal(collector.hasCompleted(), true);
      assert.equal(collector.getLatestUsage()?.outputTokens, tail ? 1 : undefined);
    }
  }
});

test("the gateway delivers [DONE] and mid-stream errors, and counts the errors as failures", { timeout: 90000 }, async t => {
  // Each event is a separate network write. "open" streams stay open, so the gateway has to close them by itself.
  const scripts: Record<string, { provider: Format; chunks: string[]; open?: boolean; reset?: boolean }> = {
    "claude-ok": { provider: "anthropic", chunks: COMPLETED["anthropic"], open: true },
    "chat-ok": { provider: "openai-chat", chunks: COMPLETED["openai-chat"], open: true },
    "chat-no-done": { provider: "openai-chat", chunks: COMPLETED["openai-chat"].slice(0, -1) },
    "claude-error": { provider: "anthropic", chunks: FAILED["anthropic"] },
    "responses-error": { provider: "openai-responses", chunks: FAILED["openai-responses"] },
    "claude-late-error": { provider: "anthropic", chunks: FAILED_LATE["anthropic"], open: true },
    "chat-late-error": { provider: "openai-chat", chunks: FAILED_LATE["openai-chat"] },
    "claude-error-reset": { provider: "anthropic", chunks: FAILED["anthropic"], open: true, reset: true },
    // Both error events of the Responses protocol, in separate writes.
    "responses-two-errors": { provider: "openai-responses", chunks: [...responsesStart, sse({ type: "error", code: "rate_limit_exceeded", message: "Slow down" }), FAILED["openai-responses"].at(-1)!], open: true },
  };
  let resetUpstream: (() => void) | undefined;
  const upstream = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const script = scripts[JSON.parse(raw).model];
    if (script.reset) resetUpstream = () => res.destroy();
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of script.chunks) { res.write(chunk); await new Promise(resolve => setTimeout(resolve, 30)); }
    if (!script.open) res.end();
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening"); t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const base_url = `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}/v1`;
  const probe = http.createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = (probe.address() as import("node:net").AddressInfo).port; await new Promise(resolve => probe.close(resolve));

  const dir = mkdtempSync(join(tmpdir(), "nanollm-stream-termination-"));
  writeFileSync(join(dir, "config.yaml"), stringify({ models: Object.entries(scripts).map(([name, { provider }]) => ({ name, provider, base_url, api_key: "k", model: name })) }));
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts", "--config", join(dir, "config.yaml"), "--storage", "memory"],
    { cwd: process.cwd(), env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; child.stdout.on("data", d => { log += d; }); child.stderr.on("data", d => { log += d; });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 30000; ;) {
    if (child.exitCode !== null) assert.fail("server exited:\n" + log);
    if (await fetch(base + "/health").then(r => r.ok, () => false)) break;
    if (Date.now() > deadline) assert.fail("server did not start:\n" + log);
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  const PATHS: Record<Format, [string, Json]> = {
    "openai-chat": ["/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }],
    "openai-responses": ["/v1/responses", { input: "hi" }],
    "anthropic": ["/v1/messages", { max_tokens: 9, messages: [{ role: "user", content: "hi" }] }],
  };
  const open = async (model: string, format: Format) => {
    const [path, body] = PATHS[format];
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, stream: true, ...body }), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    return response;
  };
  const stream = async (model: string, format: Format) => (await open(model, format)).text();

  for (const model of ["claude-ok", "chat-ok"]) {
    const text = await stream(model, "openai-chat");
    assert.match(text, /"finish_reason":"stop"/, model);
    assert.ok(text.endsWith(formatDone()), `${model}: ${text}`);
    assert.equal(text.split("[DONE]").length, 2, `${model}: one [DONE]`);
  }
  assert.match(await stream("chat-ok", "anthropic"), /message_stop/);
  assert.match(await stream("chat-no-done", "openai-chat"), /"total_tokens":2/, "an upstream without [DONE] still ends at EOF");

  assertFailed("openai-chat", await stream("claude-error", "openai-chat"), "Overloaded");
  assertFailed("openai-responses", await stream("claude-error", "openai-responses"), "Overloaded");
  assertFailed("anthropic", await stream("claude-error", "anthropic"), "Overloaded");
  assertFailed("openai-chat", await stream("responses-error", "openai-chat"), "Slow down");
  assertFailed("openai-responses", await stream("responses-error", "openai-responses"), "Slow down");

  assertFailed("openai-responses", await stream("claude-late-error", "openai-responses"), "Overloaded");
  assertFailed("openai-responses", await stream("chat-late-error", "openai-responses"), "Provider disconnected");
  // The upstream connection breaks once the client has the error event.
  for (const format of ["openai-chat", "openai-responses", "anthropic"] as const) {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of (await open("claude-error-reset", format)).body!) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("Overloaded")) resetUpstream?.();
    }
    assertFailed(format, text, "Overloaded");
  }
  const both = await stream("responses-two-errors", "openai-responses");
  assert.deepEqual(events(both).map((event) => event.type), ["response.created", "error", "response.failed"]);

  const status = await fetch(base + "/status/data").then(r => r.json()) as any;
  const totals = (name: string) => {
    const series = status.models.find((entry: any) => entry.name === name).series as Json[];
    return [series.reduce((sum, bucket) => sum + bucket.totalRequests, 0), series.reduce((sum, bucket) => sum + bucket.successRequests, 0)];
  };
  assert.deepEqual(totals("claude-ok"), [1, 1]);
  assert.deepEqual(totals("chat-ok"), [2, 2]);
  assert.deepEqual(totals("claude-error"), [3, 0]);
  assert.deepEqual(totals("responses-error"), [2, 0]);
  assert.deepEqual(totals("claude-error-reset"), [3, 0]);
  for (const name of ["claude-late-error", "chat-late-error", "responses-two-errors"]) assert.deepEqual(totals(name), [1, 0], name);
});
