import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createSSEConverter } from "../src/converters/index.js";
import { normalizeOpenAIChatRequest, normalizeOpenAIResponsesRequest } from "../src/converters/requests.js";
import { formatSSE, SSEParser } from "../src/converters/streams.js";
import { forwardRequest, forwardStreamRequest } from "../src/proxy/proxy.js";
import { continuePausedAnthropicStream, mergePausedResponses, sumUsage } from "../src/proxy/pause-turn.js";

type Json = Record<string, any>;

const SEARCH_CALL = { type: "server_tool_use", id: "srvtoolu_01abc", name: "web_search", input: { query: "nobel 2026" } };
const SEARCH_RESULT = {
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_01abc",
  content: [{ type: "web_search_result", url: "https://nobelprize.org/2026", title: "Nobel 2026", encrypted_content: "ENC_A", page_age: null }],
};

/** Rounds the mock upstream answers in order; each is a full message, or an SSE stream when the request asks for one. */
type PauseTerminal = "stop" | "eof" | "error";

function mockRounds(rounds: Json[][], usage = { input_tokens: 10, output_tokens: 4 }, pauseLast = false, pauseTerminal: PauseTerminal = "stop") {
  const requests: Json[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const round = requests.length - 1;
    const content = rounds[round];
    const last = round === rounds.length - 1 && !pauseLast;
    const message = { id: `msg_${round}`, type: "message", role: "assistant", model: "m", content, stop_reason: last ? "end_turn" : "pause_turn", stop_sequence: null, usage };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: Json) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens, output_tokens: 0 } } });
    content.forEach((block, index) => {
      if (block.type === "text") {
        send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        send({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
      } else if (block.type === "server_tool_use") {
        send({ type: "content_block_start", index, content_block: { ...block, input: {} } });
        send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      } else {
        send({ type: "content_block_start", index, content_block: block });
      }
      send({ type: "content_block_stop", index });
    });
    send({ type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: { output_tokens: usage.output_tokens } });
    if (!last && pauseTerminal !== "stop") send({ type: "message_delta", delta: {}, usage: { output_tokens: usage.output_tokens + 1 } });
    if (last || pauseTerminal === "stop") send({ type: "message_stop" });
    else if (pauseTerminal === "error") send({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
    res.end();
  });
  return { server, requests };
}

async function withMock(rounds: Json[][], fn: (baseURL: string, requests: Json[]) => Promise<void>, pauseLast = false, pauseTerminal: PauseTerminal = "stop") {
  const { server, requests } = mockRounds(rounds, undefined, pauseLast, pauseTerminal);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const config = (baseURL: string) => ({ name: "claude", provider: "anthropic" as const, base_url: baseURL, api_key: "k", model: "m" });
const request = () => normalizeOpenAIResponsesRequest({ model: "claude", input: "Who won?", tools: [{ type: "web_search" }] } as any);

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

function sseEvents(text: string): Json[] {
  const parser = new SSEParser();
  return [...parser.push(text), ...parser.flush()].map((event) => JSON.parse(event.data));
}

test("a paused turn is resumed and returned as one response with summed usage", async () => {
  await withMock([[SEARCH_CALL], [SEARCH_RESULT, { type: "text", text: "Halzen won." }]], async (baseURL, requests) => {
    const { normalizedResponse, usage } = await forwardRequest(config(baseURL), request());

    // The second round carries the paused content back as the trailing assistant message, unchanged.
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].messages.at(-1), { role: "assistant", content: [SEARCH_CALL] });
    assert.deepEqual(requests[1].messages.slice(0, -1), requests[0].messages);

    const parts = normalizedResponse.message.parts;
    assert.deepEqual(parts.map((part) => part.type), ["web_search", "text"]);
    const search = parts[0] as Json;
    assert.equal(search.status, "completed");
    assert.deepEqual(search.sources.map((source: Json) => source.url), ["https://nobelprize.org/2026"]);
    assert.equal(normalizedResponse.finishReason, "end_turn");
    assert.equal(usage?.outputTokens, 8);
  });
});

test("a turn that pauses again is resumed again with everything so far, up to the limit", async () => {
  const rounds = [[SEARCH_CALL], [SEARCH_RESULT], [{ type: "text", text: "Done." }]];
  await withMock(rounds, async (baseURL, requests) => {
    const { normalizedResponse } = await forwardRequest(config(baseURL), request());
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].messages.at(-1).content, [SEARCH_CALL, SEARCH_RESULT]);
    assert.deepEqual(normalizedResponse.message.parts.map((part) => part.type), ["web_search", "text"]);
  });

  // An upstream that never stops pausing ends after the limit and returns what it has.
  const endless = Array.from({ length: 8 }, () => [{ type: "text", text: "." }]);
  const { server, requests } = mockRounds(endless.slice(0, 7));
  server.removeAllListeners("request");
  server.on("request", async (req, res) => {
    for await (const _ of req);
    requests.push({});
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "." }], stop_reason: "pause_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const { normalizedResponse } = await forwardRequest(config(`http://127.0.0.1:${(server.address() as { port: number }).port}`), request());
    assert.equal(requests.length, 6);
    assert.equal(normalizedResponse.finishReason, "pause_turn");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an anthropic client's paused turn is left to the client", async () => {
  // Same-format requests are passthrough and never reach forwardRequest; the stop reason is only
  // resumed for converted requests, so a request already in Anthropic form is not touched.
  await withMock([[SEARCH_CALL]], async (baseURL, requests) => {
    const { normalizedResponse } = await forwardRequest(config(baseURL), { ...request(), sourceFormat: "anthropic" });
    assert.equal(requests.length, 1);
    assert.equal(normalizedResponse.finishReason, "pause_turn");
  }, true);
});

test("a paused stream is spliced into one stream with continuous blocks and summed usage", async () => {
  await withMock([[{ type: "text", text: "Searching. " }, SEARCH_CALL], [SEARCH_RESULT, { type: "text", text: "Halzen won." }]], async (baseURL, requests) => {
    const { body, upstreamFormat } = await forwardStreamRequest(config(baseURL), request());
    assert.equal(upstreamFormat, "anthropic");
    const events = sseEvents(await readText(body));

    assert.equal(requests.length, 2);
    // The continuation carries the first round's blocks, with the streamed query parsed back into input.
    assert.deepEqual(requests[1].messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Searching. " }, SEARCH_CALL] });

    assert.deepEqual(events.map((event) => event.type).filter((type) => type !== "content_block_delta"), [
      "message_start",
      "content_block_start", "content_block_stop",
      "content_block_start", "content_block_stop",
      "content_block_start", "content_block_stop",
      "content_block_start", "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    assert.deepEqual(events.filter((event) => event.type === "content_block_start").map((event) => event.index), [0, 1, 2, 3]);
    const end = events.find((event) => event.type === "message_delta");
    assert.equal(end?.delta.stop_reason, "end_turn");
    assert.equal(end?.usage.output_tokens, 8);
  });
});

test("a spliced stream converts to one responses stream with the search finished by the resumed round", async () => {
  await withMock([[SEARCH_CALL], [SEARCH_RESULT, { type: "text", text: "Halzen won." }]], async (baseURL) => {
    const { body } = await forwardStreamRequest(config(baseURL), request());
    const converter = createSSEConverter("anthropic", "openai-responses");
    const out = [...converter.push(await readText(body)), ...converter.flush()].join("");
    const events = sseEvents(out);
    const completed = events.find((event) => event.type === "response.completed");
    assert.deepEqual(completed?.response.output.map((item: Json) => item.type), ["web_search_call", "reasoning", "message"]);
    assert.equal(completed?.response.output[0].status, "completed");
    assert.equal(completed?.response.output[2].content[0].text, "Halzen won.");
  });
});

test("pause handling helpers", () => {
  assert.deepEqual(sumUsage({ input_tokens: 1, server_tool_use: { web_search_requests: 1 } }, { input_tokens: 2, server_tool_use: { web_search_requests: 2 }, service_tier: "standard" }), {
    input_tokens: 3,
    server_tool_use: { web_search_requests: 3 },
    service_tier: "standard",
  });
  const merged = mergePausedResponses([
    { id: "msg_1", content: [{ type: "text", text: "a" }], stop_reason: "pause_turn", usage: { output_tokens: 1 } },
    { id: "msg_2", content: [{ type: "text", text: "b" }], stop_reason: "end_turn", usage: { output_tokens: 2 } },
  ]);
  assert.deepEqual(merged, { id: "msg_1", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], stop_reason: "end_turn", usage: { output_tokens: 3 } });
});

test("a failing continuation errors the stream instead of ending it as finished", async () => {
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", usage: {} } })}\n\n`));
      controller.enqueue(encoder.encode(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 1 } })}\n\n`));
      controller.enqueue(encoder.encode(formatSSE({ type: "message_stop" }, "message_stop")));
      controller.close();
    },
  });
  const stream = continuePausedAnthropicStream(first, async () => {
    throw new Error("resume failed");
  });
  await assert.rejects(readText(stream), /resume failed/);
});

// Force the terminal frame into separate reads: the source is not allowed to prefetch.
test("a paused stream waits for the complete message_stop frame before resuming", async () => {
  const encoder = new TextEncoder();
  const event = (data: Json) => formatSSE(data, data.type);
  const stop = event({ type: "message_stop" });
  let terminalRead = false;
  let cancelled = false;
  let reads = 0;
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(event({ type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 4 } })));
    },
    pull(controller) {
      if (++reads === 1) {
        controller.enqueue(encoder.encode(stop.slice(0, -1)));
      } else {
        terminalRead = true;
        controller.enqueue(encoder.encode(stop.slice(-1)));
        // Leave the upstream open. Completion must not depend on EOF.
      }
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  let resumed = 0;
  const stream = continuePausedAnthropicStream(first, async () => {
    assert.ok(terminalRead, "must not resume before reading the entire terminal frame");
    resumed++;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }) + stop));
        controller.close();
      },
    });
  });
  const events = sseEvents(await readText(stream));
  assert.equal(resumed, 1);
  assert.equal(cancelled, true);
  assert.deepEqual(events.map(e => e.type), ["message_delta", "message_stop"]);
  assert.equal(events[0].usage.output_tokens, 9);
});

test("truncated message_stop JSON at EOF does not resume the paused turn", async () => {
  const encoder = new TextEncoder();
  let resumed = 0;
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: "pause_turn" } })));
      controller.enqueue(encoder.encode(formatSSE({ type: "message_stop" }).trimEnd().slice(0, -1)));
      controller.close();
    },
  });
  const stream = continuePausedAnthropicStream(first, async () => {
    resumed++;
    throw new Error("unexpected continuation");
  });
  await assert.rejects(readText(stream), /message_stop/);
  assert.equal(resumed, 0);
});

for (const format of ["openai-chat", "openai-responses"] as const) {
  for (const terminal of ["eof", "error"] as const) {
    test("a paused " + format + " stream with " + terminal + " does not resume or emit success", async () => {
      const rejectsAtEof = (read: () => Promise<void>) => terminal === "eof" ? assert.rejects(read, /message_stop/) : read();
      await withMock([[{ type: "text", text: "Searching." }], [{ type: "text", text: "Unexpected success" }]], async (baseURL, requests) => {
        const input = format === "openai-chat"
          ? normalizeOpenAIChatRequest({ model: "claude", messages: [{ role: "user", content: "Who won?" }] })
          : request();
        const { body } = await forwardStreamRequest(config(baseURL), input);
        const converter = createSSEConverter("anthropic", format);
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let out = "";
        await rejectsAtEof(async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            out += converter.push(decoder.decode(value, { stream: true })).join("");
          }
          out += converter.flush().join("");
        });
        if (terminal === "error") {
          const last = sseEvents(out).at(-1)!;
          assert.equal((format === "openai-chat" ? last.error : last.response.error).message, "Overloaded");
        }
        assert.equal(requests.length, 1);
        assert.doesNotMatch(out, /response\.completed|"finish_reason"\s*:\s*"stop"|Unexpected success|\[DONE\]/);
      }, false, terminal);
    });
  }
}

test("an incomplete pause still fails with the continuation limit reached", async () => {
  const encoder = new TextEncoder();
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: "pause_turn" } })));
      controller.close();
    },
  });
  const stream = continuePausedAnthropicStream(first, async () => {
    assert.fail("must not resume at the continuation limit");
  }, 0);
  await assert.rejects(readText(stream), /message_stop/);
});

test("a completed pause at the continuation limit preserves its final events", async () => {
  const encoder = new TextEncoder();
  const pause = { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 3 } };
  const stop = { type: "message_stop" };
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(formatSSE(pause) + formatSSE(stop)));
      controller.close();
    },
  });
  const stream = continuePausedAnthropicStream(first, async () => {
    assert.fail("must not resume at the continuation limit");
  }, 0);
  assert.deepEqual(sseEvents(await readText(stream)), [pause, stop]);
});

test("usage-only deltas during a pending pause are held and update cumulative usage", async () => {
  const encoder = new TextEncoder();
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { input_tokens: 10, output_tokens: 4 } })));
      controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: {}, usage: { output_tokens: 6 } })));
      controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 8 } })));
      controller.enqueue(encoder.encode(formatSSE({ type: "message_stop" })));
      controller.close();
    },
  });
  let resumed = 0;
  const stream = continuePausedAnthropicStream(first, async () => {
    resumed++;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 12, output_tokens: 5 } }) + formatSSE({ type: "message_stop" })));
        controller.close();
      },
    });
  });
  const events = sseEvents(await readText(stream));
  assert.equal(resumed, 1);
  assert.deepEqual(events, [
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 22, output_tokens: 13 } },
    { type: "message_stop" },
  ]);
});

test("a complete message_stop JSON at clean EOF is accepted without the final blank line", async () => {
  const encoder = new TextEncoder();
  const pause = formatSSE({ type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 4 } });
  const stop = formatSSE({ type: "message_stop" });
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(pause + stop.slice(0, -1)));
      controller.close();
    },
  });
  let resumed = 0;
  const stream = continuePausedAnthropicStream(first, async () => {
    resumed++;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(formatSSE({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }) + stop));
        controller.close();
      },
    });
  });
  assert.deepEqual(sseEvents(await readText(stream)), [
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ]);
  assert.equal(resumed, 1);
});

test("usage counts every message_delta of every round once, wherever the pause reason is", async () => {
  const encoder = new TextEncoder();
  const delta = (stop_reason: string | undefined, usage: Json) => ({ type: "message_delta", delta: stop_reason ? { stop_reason } : {}, usage });
  const source = (events: Json[]) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of [{ type: "message_start", message: { id: "m", model: "claude", usage: {} } }, ...events]) controller.enqueue(encoder.encode(formatSSE(event, event.type)));
      controller.close();
    },
  });
  const stop = { type: "message_stop" };
  const paused = [delta(undefined, { input_tokens: 10, output_tokens: 3 }), delta("pause_turn", { output_tokens: 4 }), stop];
  const finals = {
    "one delta": [delta("end_turn", { input_tokens: 12, output_tokens: 5 }), stop],
    "usage first": [delta(undefined, { input_tokens: 12, output_tokens: 2 }), delta("end_turn", { output_tokens: 5 }), stop],
    "usage last": [delta("end_turn", { input_tokens: 12, output_tokens: 2 }), delta(undefined, { output_tokens: 5 }), stop],
    "no message_stop": [delta(undefined, { input_tokens: 12, output_tokens: 2 }), delta("end_turn", { output_tokens: 5 })],
  };
  for (const [label, final] of Object.entries(finals)) {
    const text = await readText(continuePausedAnthropicStream(source(paused), async () => source(final)));
    for (const format of ["openai-chat", "openai-responses"] as const) {
      const converter = createSSEConverter("anthropic", format);
      const events = sseEvents([...converter.push(text), ...converter.flush()].join("").replace("data: [DONE]\n\n", ""));
      const usages = events.map((event) => event.usage ?? event.response?.usage).filter(Boolean);
      assert.equal(usages.length, 1, `${label}, ${format}`);
      const { prompt_tokens, completion_tokens, input_tokens = prompt_tokens, output_tokens = completion_tokens, total_tokens } = usages[0];
      assert.deepEqual([input_tokens, output_tokens, total_tokens], [22, 9, 31], `${label}, ${format}`);
    }
  }
});
