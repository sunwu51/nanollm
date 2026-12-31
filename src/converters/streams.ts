import type { OpenAIChatStreamChunk as ChatCompletionChunk } from "./shared.js";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages/messages";
import { decodeReasoningCarrier, denormalizeUsageToAnthropic, denormalizeUsageToOpenAIChat, denormalizeUsageToOpenAIResponses, encodeReasoningCarrier, encodeRedactedReasoningCarrier, isReasoningCarrier, normalizeUsage, qualifyOpenAIResponsesToolName, sanitizeAnthropicToolId, splitQualifiedOpenAIResponsesToolName, unwrapResponsesCustomToolInput, type NormalizedUsage } from "./shared.js";
import { isResponsesCustomToolName, } from "../core/request-context.js";
import {
  attachAnthropicWebSearchResult,
  denormalizeResponsesAction,
  normalizeAnthropicCitations,
  normalizeResponsesWebSearch,
  responsesAnnotations,
  startAnthropicWebSearch,
  toAnthropicWebSearchId,
  toResponsesWebSearchId,
  webSearchQueryText,
  webSearchToAnthropicBlocks,
  webSearchToResponsesItems,
  WEB_SEARCH_MARKER,
  WEB_SEARCH_TOOL_NAME,
  type AnthropicSearchIndex,
} from "./web-search.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export type StreamFormat = "openai-chat" | "openai-responses" | "anthropic" | "openai-image";

type WebSearchStreamAction = import("./shared.js").NormalizedWebSearchAction;

export type NormalizedStreamEvent =
  | { type: "start"; id: string; model: string; createdAt: number }
  | { type: "content_start"; index: number; contentType: "text" | "refusal" | "thinking" | "redacted_thinking"; data?: string; origin?: "anthropic" | "openai-responses"; reasoningId?: string }
  | { type: "content_delta"; index: number; delta: string }
  | { type: "signature_delta"; index: number; delta: string }
  | { type: "reasoning_metadata"; index: number; id?: string; encryptedContent: string }
  | { type: "content_done"; index: number }
  | { type: "tool_start"; index: number; id: string; name: string; kind: "function" | "custom" }
  | { type: "tool_delta"; index: number; delta: string }
  | { type: "tool_done"; index: number }
  // A web search began (action is known when the source streams it before running the search).
  | { type: "web_search_start"; index: number; id: string; origin: "anthropic" | "openai-responses"; action?: WebSearchStreamAction }
  // A web search finished (or, with status "in_progress", ended unresolved behind a client tool call).
  | { type: "web_search_done"; index: number; search: import("./shared.js").NormalizedWebSearch }
  // A web citation on the text block `index` (a range when the source gives one).
  | { type: "citation"; index: number; citation: import("./shared.js").NormalizedCitation }
  // finishReason "error" means the upstream failed mid-stream; `error` has the details when it sent any.
  | { type: "end"; finishReason: string | null; usage?: import("./shared.js").NormalizedUsage; error?: NormalizedStreamError };

type NormalizedStreamEnd = Extract<NormalizedStreamEvent, { type: "end" }>;

/** `type` is the upstream's own error type or code; emitters map it to one their protocol knows. */
export type NormalizedStreamError = { type: string; message: string };

type ParsedSSE = { event?: string; data: string };

type ChatDelta = ChatCompletionChunk["choices"][number]["delta"] & {
  thinking?: string;
  reasoning?: string;
  reasoning_content?: string;
};
type ChatFinishReason = ChatCompletionChunk["choices"][number]["finish_reason"];
/** How OpenAI-compatible servers report a failure after the stream has started; OpenAI SDKs throw on it. */
type ChatStreamError = { error: { message: string; type: string; param: null; code: null } };

// ─── SSE Utilities ───────────────────────────────────────────────────────────

export class SSEParser {
  private buffer = "";
  constructor(private includeDone = false) {}

  hasBufferedRealData(): boolean {
    if (!this.buffer.trim()) return false;

    const parts = this.buffer.split(/\r?\n\r?\n/);
    const pending = parts[parts.length - 1] || "";
    if (!pending.trim()) return false;

    let event: string | undefined;
    for (const line of pending.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
        continue;
      }

      if (!line.startsWith("data:")) continue;
      if (event === "ping") continue;

      const data = line.slice(5).trimStart();
      if (!data || "[DONE]".startsWith(data) || data === "[DONE]") continue;
      return true;
    }

    return false;
  }

  push(chunk: string): ParsedSSE[] {
    this.buffer += chunk;
    const results: ParsedSSE[] = [];
    const parts = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = parts.pop() || "";

    for (const part of parts) {
      if (!part.trim()) continue;
      const lines = part.split(/\r?\n/);
      let event: string | undefined;
      const dataLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }

      const data = dataLines.join("\n");
      if (!data || (!this.includeDone && data === "[DONE]")) continue;
      if (event === "ping") continue;

      results.push({ event, data });
    }
    return results;
  }

  flush(): ParsedSSE[] {
    if (!this.buffer.trim()) return [];
    const pending = this.buffer;
    this.buffer = "";
    return this.push(pending + "\n\n");
  }
}

export function formatSSE(data: unknown, event?: string): string {
  const lines: string[] = [];
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  lines.push("", "");
  return lines.join("\n");
}

export function formatDone(): string {
  return "data: [DONE]\n\n";
}

// ─── Parser Interface ────────────────────────────────────────────────────────

interface StreamParser {
  /**
   * A finish the source has announced but not confirmed. The `end` event is emitted once, with the
   * protocol's last event: until then an error can still follow, and more usage can arrive.
   */
  readonly pendingEnd?: NormalizedStreamEnd;
  parse(event: unknown): NormalizedStreamEvent[];
  /** No more input: EOF, or [DONE] in a Chat stream. */
  finish(): NormalizedStreamEvent[];
}

interface StreamEmitter {
  emit(event: NormalizedStreamEvent): unknown[];
  finish(): unknown[];
}

// ─── OpenAI Chat Parser ─────────────────────────────────────────────────────

export class OpenAIChatStreamParser implements StreamParser {
  private started = false;
  private ended = false;
  private textBlockIndex: number | null = null;
  private refusalBlockIndex: number | null = null;
  private thinkingBlockIndex: number | null = null;
  private toolCallMap = new Map<number, number>();
  private openContentBlocks = new Set<number>();
  private closedToolCalls = new Set<number>();
  private nextIndex = 0;
  pendingEnd?: NormalizedStreamEnd;

  private closeOpenBlocks(out: NormalizedStreamEvent[]) {
    for (const idx of this.openContentBlocks) {
      out.push({ type: "content_done", index: idx });
    }
    this.openContentBlocks.clear();
    for (const [, idx] of this.toolCallMap) {
      if (!this.closedToolCalls.has(idx)) {
        out.push({ type: "tool_done", index: idx });
        this.closedToolCalls.add(idx);
      }
    }
  }

  private holdEnd(finishReason: string | null, usage?: ChatCompletionChunk["usage"]) {
    this.pendingEnd = {
      type: "end",
      finishReason: finishReason ?? this.pendingEnd?.finishReason ?? null,
      usage: usage ? normalizeUsage(usage) : this.pendingEnd?.usage,
    };
  }

  parse(chunk: ChatCompletionChunk): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];

    const error = (chunk as { error?: unknown }).error;
    if (error) {
      if (!this.ended) {
        this.closeOpenBlocks(out);
        this.ended = true;
        out.push({ type: "end", finishReason: "error", error: normalizeStreamError(error) });
      }
      return out;
    }

    if (!this.started) {
      out.push({ type: "start", id: chunk.id, model: chunk.model, createdAt: chunk.created });
      this.started = true;
    }

    const choice = chunk.choices?.[0];
    if (!choice) {
      if (chunk.usage) this.holdEnd(null, chunk.usage);
      return out;
    }

    const { delta, finish_reason } = choice;

    if (delta?.content != null && delta.content !== "") {
      if (this.textBlockIndex == null) {
        this.textBlockIndex = this.nextIndex++;
        this.openContentBlocks.add(this.textBlockIndex);
        out.push({ type: "content_start", index: this.textBlockIndex, contentType: "text" });
      }
      out.push({ type: "content_delta", index: this.textBlockIndex, delta: delta.content });
    }

    if (delta?.refusal != null && delta.refusal !== "") {
      if (this.refusalBlockIndex == null) {
        this.refusalBlockIndex = this.nextIndex++;
        this.openContentBlocks.add(this.refusalBlockIndex);
        out.push({ type: "content_start", index: this.refusalBlockIndex, contentType: "refusal" });
      }
      out.push({ type: "content_delta", index: this.refusalBlockIndex, delta: delta.refusal });
    }

    const reasoningDelta =
      typeof (delta as any)?.reasoning === "string" && (delta as any).reasoning !== ""
        ? (delta as any).reasoning
        : typeof (delta as any)?.reasoning_content === "string" && (delta as any).reasoning_content !== ""
          ? (delta as any).reasoning_content
          : typeof (delta as any)?.thinking === "string" && (delta as any).thinking !== ""
            ? (delta as any).thinking
            : null;

    if (reasoningDelta != null) {
      if (this.thinkingBlockIndex == null) {
        this.thinkingBlockIndex = this.nextIndex++;
        this.openContentBlocks.add(this.thinkingBlockIndex);
        out.push({ type: "content_start", index: this.thinkingBlockIndex, contentType: "thinking" });
      }
      out.push({ type: "content_delta", index: this.thinkingBlockIndex, delta: reasoningDelta });
    }

    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        if (!this.toolCallMap.has(tc.index)) {
          const idx = this.nextIndex++;
          this.toolCallMap.set(tc.index, idx);
          out.push({
            type: "tool_start",
            index: idx,
            id: tc.id || `call_${tc.index}`,
            name: tc.function?.name || "",
            kind: "function",
          });
        }
        const blockIdx = this.toolCallMap.get(tc.index)!;
        if (tc.function?.arguments) {
          out.push({ type: "tool_delta", index: blockIdx, delta: tc.function.arguments });
        }
      }
    }

    if (finish_reason != null && !this.ended) {
      this.closeOpenBlocks(out);
      this.holdEnd(finish_reason, chunk.usage);
    }

    return out;
  }

  finish(): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];
    const hasToolCalls = this.toolCallMap.size > 0;
    if (!this.ended && (this.pendingEnd || this.openContentBlocks.size > 0 || hasToolCalls)) {
      this.closeOpenBlocks(out);
      this.ended = true;
      const reason = this.pendingEnd?.finishReason ?? "stop";
      out.push({ type: "end", finishReason: reason === "stop" && hasToolCalls ? "tool_calls" : reason, usage: this.pendingEnd?.usage });
    }
    return out;
  }
}

// ─── OpenAI Responses Parser ────────────────────────────────────────────────

export class ResponsesStreamParser implements StreamParser {
  private blockMapping = new Map<string, number>();
  private blockTypes = new Map<string, "text" | "refusal" | "thinking">();
  private nextIndex = 0;
  private seenToolCall = false;
  private reasoningSources = new Map<number, "summary" | "content">();
  private openThinkingBlocks = new Map<string, number>();
  private thinkingTexts = new Map<string, string>();
  private thinkingBlockOffsets = new Map<string, number>();
  private firstThinkingBlocks = new Map<number, number>();
  private reasoningItems = new Map<number, any>();
  private reasoningItemIndexes = new Map<string, number>();
  private emittedReasoningMetadata = new Set<number>();
  private ended = false;
  // web_search_call output index -> normalized block index, and the ones already finished.
  private searchBlocks = new Map<number, number>();
  private finishedSearches = new Set<number>();

  parse(event: ResponseStreamEvent): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];
    if (this.ended) return out;
    if (event.type.startsWith("response.reasoning_") && "item_id" in event && "output_index" in event) {
      this.reasoningItemIndexes.set(event.item_id, event.output_index);
    }

    switch (event.type) {
      case "response.created": {
        const r = event.response;
        out.push({ type: "start", id: r.id, model: r.model, createdAt: r.created_at });
        break;
      }

      case "response.in_progress":
        break;

      case "response.output_item.added": {
        const item = event.item;
        if (item.type === "reasoning") {
          this.rememberReasoningItem(event.output_index, item, false);
          break;
        }
        this.finishReasoningItems(out);
        if (item.type === "web_search_call") {
          const idx = this.nextIndex++;
          this.searchBlocks.set(event.output_index, idx);
          out.push({ type: "web_search_start", index: idx, id: item.id, origin: "openai-responses" });
          break;
        }
        if (item.type === "function_call" || item.type === "custom_tool_call") {
          this.seenToolCall = true;
          const idx = this.nextIndex++;
          const key = `tool_${event.output_index}`;
          this.blockMapping.set(key, idx);
          out.push({
            type: "tool_start",
            index: idx,
            id: item.call_id,
            name: qualifyOpenAIResponsesToolName(item.name, item.namespace),
            kind: item.type === "custom_tool_call" ? "custom" : "function",
          });
        }
        break;
      }

      case "response.content_part.added": {
        const key = `${event.output_index}_${event.content_index}`;
        const partType = event.part?.type;
        if (partType === "output_text") {
          this.finishReasoningItems(out);
          const idx = this.nextIndex++;
          this.blockMapping.set(key, idx);
          this.blockTypes.set(key, "text");
          out.push({ type: "content_start", index: idx, contentType: "text" });
        } else if (partType === "refusal") {
          this.finishReasoningItems(out);
          const idx = this.nextIndex++;
          this.blockMapping.set(key, idx);
          this.blockTypes.set(key, "refusal");
          out.push({ type: "content_start", index: idx, contentType: "refusal" });
        }
        break;
      }

      case "response.output_text.delta": {
        const key = `${event.output_index}_${event.content_index}`;
        const idx = this.blockMapping.get(key);
        if (idx != null) out.push({ type: "content_delta", index: idx, delta: event.delta });
        break;
      }

      case "response.refusal.delta": {
        const key = `${event.output_index}_${event.content_index}`;
        const idx = this.blockMapping.get(key);
        if (idx != null) out.push({ type: "content_delta", index: idx, delta: event.delta });
        break;
      }

      case "response.function_call_arguments.delta": {
        const key = `tool_${event.output_index}`;
        const idx = this.blockMapping.get(key);
        if (idx != null) out.push({ type: "tool_delta", index: idx, delta: event.delta });
        break;
      }

      case "response.custom_tool_call_input.delta": {
        const key = `tool_${event.output_index}`;
        if (!this.blockMapping.has(key)) {
          this.finishReasoningItems(out);
          const idx = this.nextIndex++;
          this.blockMapping.set(key, idx);
          this.seenToolCall = true;
          out.push({ type: "tool_start", index: idx, id: event.item_id || "", name: "", kind: "custom" });
        }
        const idx = this.blockMapping.get(key)!;
        out.push({ type: "tool_delta", index: idx, delta: event.delta });
        break;
      }

      case "response.reasoning_summary_text.delta": {
        this.pushThinkingDelta(out, event.output_index, "summary", event.summary_index, event.delta);
        break;
      }

      case "response.reasoning_summary_part.added":
        break;

      case "response.reasoning_summary_part.done": {
        this.replayThinkingText(out, event.output_index, "summary", event.summary_index, event.part?.text);
        break;
      }

      case "response.reasoning_summary_text.done": {
        this.replayThinkingText(out, event.output_index, "summary", event.summary_index, event.text);
        break;
      }

      // Raw reasoning (gpt-oss and compatible backends) streams as reasoning_text
      // instead of a summary. It is plaintext, unlike encrypted_content.
      case "response.reasoning_text.delta": {
        this.pushThinkingDelta(out, event.output_index, "content", event.content_index, event.delta);
        break;
      }

      case "response.reasoning_text.done": {
        this.replayThinkingText(out, event.output_index, "content", event.content_index, event.text);
        break;
      }

      case "response.output_item.done": {
        if (event.item.type === "reasoning") {
          const item = this.rememberReasoningItem(event.output_index, event.item, true);
          this.finishReasoningItem(out, event.output_index, item);
        } else if (event.item.type === "web_search_call") {
          this.finishSearch(out, event.output_index, event.item);
        }
        break;
      }

      // Citations arrive after the text they cover, with a range into it.
      case "response.output_text.annotation.added": {
        const annotation = event.annotation as any;
        const idx = this.blockMapping.get(`${event.output_index}_${event.content_index}`);
        if (idx != null && annotation?.type === "url_citation" && typeof annotation.url === "string") {
          out.push({ type: "citation", index: idx, citation: { url: annotation.url, title: annotation.title ?? null, startIndex: annotation.start_index, endIndex: annotation.end_index } });
        }
        break;
      }

      case "response.output_text.done":
      case "response.refusal.done":
        break;

      case "response.content_part.done": {
        const key = `${event.output_index}_${event.content_index}`;
        const idx = this.blockMapping.get(key);
        if (idx != null) out.push({ type: "content_done", index: idx });
        break;
      }

      case "response.function_call_arguments.done":
      case "response.custom_tool_call_input.done": {
        const key = `tool_${event.output_index}`;
        const idx = this.blockMapping.get(key);
        if (idx != null) out.push({ type: "tool_done", index: idx });
        break;
      }

      case "response.completed":
      case "response.incomplete": {
        const r = event.response;
        this.finishResponseReasoning(out, r);
        // A search whose done event never arrived is still in the final output.
        r.output?.forEach((item: any, outputIndex: number) => {
          if (item.type === "web_search_call") this.finishSearch(out, outputIndex, item);
        });
        // Some providers return an empty output array in response.completed even when
        // tool calls were streamed earlier via response.output_item.added events.
        // Fall back to seenToolCall to avoid incorrectly emitting finishReason "stop".
        const hasToolCalls = this.seenToolCall || r.output?.some((item: any) => item.type === "function_call" || item.type === "custom_tool_call");
        const finishReason = event.type === "response.incomplete" || r.status === "incomplete" ? "length" : hasToolCalls ? "tool_calls" : "stop";
        this.ended = true;
        out.push({ type: "end", finishReason, usage: normalizeUsage(r.usage) });
        break;
      }

      case "response.failed": {
        this.finishResponseReasoning(out, event.response);
        this.ended = true;
        out.push({ type: "end", finishReason: "error", error: normalizeStreamError(event.response?.error) });
        break;
      }

      case "error": {
        this.closeThinkingBlocks(out);
        this.ended = true;
        // The documented event is flat; some providers nest the details under `error`.
        out.push({ type: "end", finishReason: "error", error: normalizeStreamError((event as { error?: unknown }).error ?? { code: event.code, message: event.message }) });
        break;
      }
    }

    return out;
  }

  finish(): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];
    if (!this.ended) this.finishReasoningItems(out);
    this.ended = true;
    return out;
  }

  private finishSearch(out: NormalizedStreamEvent[], outputIndex: number, item: any) {
    if (this.finishedSearches.has(outputIndex)) return;
    this.finishedSearches.add(outputIndex);
    let idx = this.searchBlocks.get(outputIndex);
    if (idx == null) {
      idx = this.nextIndex++;
      this.searchBlocks.set(outputIndex, idx);
      out.push({ type: "web_search_start", index: idx, id: item.id, origin: "openai-responses" });
    }
    out.push({ type: "web_search_done", index: idx, search: normalizeResponsesWebSearch(item) });
  }

  // An upstream may stream both a summary and raw reasoning text for the same
  // item; the first source seen wins so the client gets a single copy.
  private pushThinkingDelta(out: NormalizedStreamEvent[], outputIndex: number, source: "summary" | "content", partIndex: number, delta: string) {
    if (!delta) return;
    const chosen = this.reasoningSources.get(outputIndex);
    if (chosen && chosen !== source) return;
    this.reasoningSources.set(outputIndex, source);
    const key = `${source === "summary" ? "thinking" : "reasoning"}_${outputIndex}_${partIndex}`;
    const idx = this.startThinkingBlock(out, outputIndex, source, partIndex);
    this.thinkingTexts.set(key, (this.thinkingTexts.get(key) ?? "") + delta);
    out.push({ type: "content_delta", index: idx, delta });
  }

  private startThinkingBlock(out: NormalizedStreamEvent[], outputIndex: number, source: "summary" | "content", partIndex: number) {
    const key = `${source === "summary" ? "thinking" : "reasoning"}_${outputIndex}_${partIndex}`;
    for (const openKey of this.openThinkingBlocks.keys()) {
      if (openKey !== key) this.closeThinkingBlock(out, openKey);
    }
    let idx = this.blockMapping.get(key);
    if (idx == null || !this.openThinkingBlocks.has(key)) {
      idx = this.nextIndex++;
      this.blockMapping.set(key, idx);
      this.blockTypes.set(key, "thinking");
      this.openThinkingBlocks.set(key, outputIndex);
      this.thinkingBlockOffsets.set(key, this.thinkingTexts.get(key)?.length ?? 0);
      if (!this.firstThinkingBlocks.has(outputIndex)) this.firstThinkingBlocks.set(outputIndex, idx);
      const reasoningId = this.reasoningItems.get(outputIndex)?.id ?? [...this.reasoningItemIndexes].find(([, index]) => index === outputIndex)?.[0];
      out.push({ type: "content_start", index: idx, contentType: "thinking", ...(reasoningId ? { reasoningId } : {}) });
    }
    return idx;
  }

  private replayThinkingText(out: NormalizedStreamEvent[], outputIndex: number, source: "summary" | "content", partIndex: number, value: unknown) {
    if (typeof value !== "string" || !value) return;
    const key = `${source === "summary" ? "thinking" : "reasoning"}_${outputIndex}_${partIndex}`;
    const emitted = this.thinkingTexts.get(key) ?? "";
    // Text already sent downstream cannot be replaced. Only append a verified tail.
    if (value.startsWith(emitted)) this.pushThinkingDelta(out, outputIndex, source, partIndex, value.slice(emitted.length));
  }

  private closeThinkingBlock(out: NormalizedStreamEvent[], key: string) {
    const idx = this.blockMapping.get(key);
    if (idx == null || !this.openThinkingBlocks.delete(key)) return;
    out.push({ type: "content_done", index: idx });
  }

  private closeThinkingBlocks(out: NormalizedStreamEvent[], outputIndex?: number) {
    for (const [key, index] of this.openThinkingBlocks) {
      if (outputIndex === undefined || index === outputIndex) this.closeThinkingBlock(out, key);
    }
  }

  private rememberReasoningItem(outputIndex: number, item: any, terminal: boolean) {
    if (typeof item.id === "string") this.reasoningItemIndexes.set(item.id, outputIndex);
    const previous = this.reasoningItems.get(outputIndex);
    const snapshot = { ...previous, ...item };
    // Added-item encryption may be incomplete; only terminal events can supply it.
    if (!terminal || !item.encrypted_content) snapshot.encrypted_content = previous?.encrypted_content;
    for (const field of ["content", "summary"] as const) {
      const parts = [...(Array.isArray(previous?.[field]) ? previous[field] : [])];
      if (Array.isArray(item[field])) item[field].forEach((part: any, partIndex: number) => {
        const oldText = parts[partIndex]?.text;
        const newText = part?.text;
        parts[partIndex] = typeof oldText === "string" && typeof newText === "string" && oldText.startsWith(newText)
          ? { ...part, text: oldText }
          : part;
      });
      snapshot[field] = parts;
    }
    this.reasoningItems.set(outputIndex, snapshot);
    return snapshot;
  }

  private finishReasoningItems(out: NormalizedStreamEvent[]) {
    for (const [outputIndex, item] of [...this.reasoningItems].sort(([a], [b]) => a - b)) {
      this.finishReasoningItem(out, outputIndex, item);
    }
    this.closeThinkingBlocks(out);
  }

  private finishResponseReasoning(out: NormalizedStreamEvent[], response: { output?: any[] }) {
    response.output?.forEach((item, outputIndex) => {
      if (item.type !== "reasoning") return;
      const index = this.reasoningItemIndexes.get(item.id) ?? outputIndex;
      this.rememberReasoningItem(index, item, true);
    });
    this.finishReasoningItems(out);
  }

  // Close blocks whose done events never arrived, and replay reasoning that was
  // only sent as the finished item (content first, like the non-stream path).
  private finishReasoningItem(out: NormalizedStreamEvent[], outputIndex: number, item: any) {
    const carried = decodeReasoningCarrier(item.encrypted_content);
    if (carried?.redactedThinking !== undefined) {
      if (!this.emittedReasoningMetadata.has(outputIndex)) {
        const index = this.nextIndex++;
        out.push({ type: "content_start", index, contentType: "redacted_thinking", data: carried.redactedThinking, origin: "anthropic" });
        out.push({ type: "content_done", index });
        this.emittedReasoningMetadata.add(outputIndex);
      }
      this.closeThinkingBlocks(out, outputIndex);
      return;
    }
    const hasContent = item.content?.some((part: any) => typeof part?.text === "string" && part.text);
    const source = this.reasoningSources.get(outputIndex) ?? (hasContent ? "content" : "summary");
    const key = `${source === "summary" ? "thinking" : "reasoning"}_${outputIndex}_0`;
    let parts: any[] = (source === "content" ? item.content : item.summary) ?? [];
    if (carried && (!this.reasoningSources.has(outputIndex) || !parts.length || (parts.length === 1 && carried.thinking.startsWith(this.thinkingTexts.get(key) ?? "")))) {
      parts = [{ text: carried.thinking }];
    }
    parts.forEach((part, partIndex) => {
      this.replayThinkingText(out, outputIndex, source, partIndex, part?.text);
    });
    if (carried?.signature && carried.thinking === "" && !this.firstThinkingBlocks.has(outputIndex)) {
      this.reasoningSources.set(outputIndex, source);
      this.startThinkingBlock(out, outputIndex, source, 0);
      this.thinkingTexts.set(key, "");
    }
    const firstIndex = this.firstThinkingBlocks.get(outputIndex);
    if (carried?.signature && this.openThinkingBlocks.has(key) && this.thinkingBlockOffsets.get(key) === 0 && this.thinkingTexts.get(key) === carried.thinking) {
      out.push({ type: "signature_delta", index: this.blockMapping.get(key)!, delta: carried.signature });
    } else if (!carried && !isReasoningCarrier(item.encrypted_content) && typeof item.encrypted_content === "string" && item.encrypted_content && !this.emittedReasoningMetadata.has(outputIndex)) {
      if (firstIndex !== undefined) {
        out.push({ type: "reasoning_metadata", index: firstIndex, id: item.id, encryptedContent: item.encrypted_content });
      } else {
        const index = this.nextIndex++;
        out.push({ type: "content_start", index, contentType: "redacted_thinking", data: item.encrypted_content, origin: "openai-responses", reasoningId: item.id });
        out.push({ type: "content_done", index });
      }
      this.emittedReasoningMetadata.add(outputIndex);
    }
    this.closeThinkingBlocks(out, outputIndex);
  }
}

// ─── Anthropic Parser ───────────────────────────────────────────────────────

export class AnthropicStreamParser implements StreamParser {
  private blockTypes = new Map<number, string>();
  // Web search call blocks buffer their input until the block stops (the query is then known);
  // result blocks arrive complete in one start event. Neither is shown as a function call.
  private searchCalls = new Map<number, { id: string; block: any; json: string }>();
  private resultBlocks = new Set<number>();
  private searches: AnthropicSearchIndex = new Map();
  private searchIds = new Set<string>();
  private searchBlockIndexes = new Map<string, number>();
  private unresolvedSearches = new Set<string>();
  pendingEnd?: NormalizedStreamEnd;
  private usage?: Record<string, unknown>;
  private ended = false;

  parse(event: RawMessageStreamEvent): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];

    switch (event.type) {
      case "message_start": {
        const msg = event.message;
        out.push({ type: "start", id: msg.id, model: msg.model, createdAt: 0 });
        break;
      }

      case "content_block_start": {
        const block = event.content_block;
        const idx = event.index;
        this.blockTypes.set(idx, block.type);
        // The result follows its search call directly. Any other block starting first means the
        // search is waiting behind a client tool call, so it is closed here to keep the block order.
        if (block.type !== "server_tool_use" && block.type !== "web_search_tool_result") this.closeUnresolvedSearches(out);

        if (block.type === "server_tool_use" && block.name === WEB_SEARCH_TOOL_NAME) {
          this.searchCalls.set(idx, { id: block.id, block, json: "" });
        } else if (block.type === "web_search_tool_result") {
          this.resultBlocks.add(idx);
          this.finishSearchResult(out, block);
        } else if (block.type === "text") {
          out.push({ type: "content_start", index: idx, contentType: "text" });
          // A text block can start with citations already attached.
          for (const citation of normalizeAnthropicCitations((block as any).citations) ?? []) out.push({ type: "citation", index: idx, citation });
        } else if (block.type === "thinking") {
          out.push({ type: "content_start", index: idx, contentType: "thinking" });
          if (block.thinking) out.push({ type: "content_delta", index: idx, delta: block.thinking });
          if (block.signature) out.push({ type: "signature_delta", index: idx, delta: block.signature });
        } else if (block.type === "redacted_thinking") {
          out.push({ type: "content_start", index: idx, contentType: "redacted_thinking", data: block.data, origin: "anthropic" });
        } else if (block.type === "tool_use" || block.type === "server_tool_use") {
          out.push({ type: "tool_start", index: idx, id: block.id, name: block.name, kind: "function" });
        }
        break;
      }

      case "content_block_delta": {
        const idx = event.index;
        const delta = event.delta;

        const call = this.searchCalls.get(idx);
        if (call) {
          if (delta.type === "input_json_delta") call.json += delta.partial_json;
          break;
        }
        if (this.resultBlocks.has(idx)) break;
        if (delta.type === "text_delta") {
          out.push({ type: "content_delta", index: idx, delta: delta.text });
        } else if (delta.type === "citations_delta") {
          const [citation] = normalizeAnthropicCitations([delta.citation]) ?? [];
          if (citation) out.push({ type: "citation", index: idx, citation });
        } else if (delta.type === "thinking_delta") {
          out.push({ type: "content_delta", index: idx, delta: delta.thinking });
        } else if (delta.type === "input_json_delta") {
          out.push({ type: "tool_delta", index: idx, delta: delta.partial_json });
        } else if (delta.type === "signature_delta") {
          out.push({ type: "signature_delta", index: idx, delta: delta.signature });
        }
        break;
      }

      case "content_block_stop": {
        const idx = event.index;
        const blockType = this.blockTypes.get(idx);
        const call = this.searchCalls.get(idx);
        if (call) {
          this.startSearch(out, idx, call);
        } else if (this.resultBlocks.has(idx)) {
          // Handled when the result block started.
        } else if (blockType === "tool_use" || blockType === "server_tool_use") {
          out.push({ type: "tool_done", index: idx });
        } else {
          out.push({ type: "content_done", index: idx });
        }
        break;
      }

      case "message_delta": {
        this.closeUnresolvedSearches(out);
        // There can be several; their usage is cumulative.
        if (event.usage) this.usage = { ...this.usage, ...event.usage };
        this.pendingEnd = {
          type: "end",
          finishReason: event.delta?.stop_reason ?? this.pendingEnd?.finishReason ?? null,
          usage: normalizeUsage(this.usage),
        };
        break;
      }

      case "message_stop":
        this.emitEnd(out);
        break;

      default:
        // Sent instead of the rest of the message; the SDK's event type does not list it.
        if ((event as { type: string }).type === "error" && !this.ended) {
          this.ended = true;
          out.push({ type: "end", finishReason: "error", error: normalizeStreamError((event as { error?: unknown }).error) });
        }
    }

    return out;
  }

  // An upstream that closes without message_stop still finished once it sent message_delta.
  finish(): NormalizedStreamEvent[] {
    const out: NormalizedStreamEvent[] = [];
    this.emitEnd(out);
    return out;
  }

  private emitEnd(out: NormalizedStreamEvent[]) {
    if (!this.pendingEnd || this.ended) return;
    this.ended = true;
    out.push(this.pendingEnd);
  }

  // A search with no result in this response (its result arrives in the next one).
  private closeUnresolvedSearches(out: NormalizedStreamEvent[]) {
    for (const id of this.unresolvedSearches) {
      out.push({ type: "web_search_done", index: this.searchBlockIndexes.get(id)!, search: this.searches.get(id)!.part });
    }
    this.unresolvedSearches.clear();
  }

  private startSearch(out: NormalizedStreamEvent[], idx: number, call: { id: string; block: any; json: string }) {
    let input: unknown = {};
    try {
      input = call.json ? JSON.parse(call.json) : {};
    } catch {
      // Keep the empty input; the search is still shown and carried.
    }
    const block = { ...call.block, input };
    const part = startAnthropicWebSearch(block, this.searches, this.searchIds);
    this.searchBlockIndexes.set(call.id, idx);
    this.unresolvedSearches.add(call.id);
    out.push({ type: "web_search_start", index: idx, id: call.id, origin: "anthropic", action: part.action });
  }

  private finishSearchResult(out: NormalizedStreamEvent[], block: any) {
    const id: string = block.tool_use_id;
    const known = this.searches.has(id);
    const search = attachAnthropicWebSearchResult(block, this.searches, this.searchIds) ?? this.searches.get(id)!.part;
    this.unresolvedSearches.delete(id);
    // A result whose call was in an earlier response has no start event of its own.
    const index = known ? this.searchBlockIndexes.get(id)! : -1 - this.resultBlocks.size;
    out.push({ type: "web_search_done", index, search });
  }
}

// ─── OpenAI Chat Emitter ────────────────────────────────────────────────────

export class OpenAIChatStreamEmitter implements StreamEmitter {
  private id = "";
  private model = "";
  private created = 0;
  private blockTypes = new Map<number, string>();
  private toolCallCounter = 0;
  private blockToToolIndex = new Map<number, number>();
  private toolKinds = new Map<number, "function" | "custom">();

  private encodeCustomToolDelta(delta: string): string {
    return JSON.stringify(delta).slice(1, -1);
  }

  private chunk(delta: ChatDelta, finishReason: ChatFinishReason = null, usage?: NormalizedUsage): ChatCompletionChunk {
    return {
      id: this.id,
      object: "chat.completion.chunk" as const,
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
      ...(usage ? { usage: denormalizeUsageToOpenAIChat(usage) } : {}),
    };
  }

  emit(event: NormalizedStreamEvent): (ChatCompletionChunk | ChatStreamError)[] {
    const out: (ChatCompletionChunk | ChatStreamError)[] = [];

    switch (event.type) {
      case "start":
        this.id = event.id;
        this.model = event.model;
        this.created = event.createdAt;
        out.push(this.chunk({ role: "assistant", content: "" }));
        break;

      case "content_start":
        this.blockTypes.set(event.index, event.contentType);
        break;

      case "content_delta": {
        const ct = this.blockTypes.get(event.index);
        if (ct === "text") {
          out.push(this.chunk({ content: event.delta }));
        } else if (ct === "refusal") {
          out.push(this.chunk({ refusal: event.delta }));
        } else if (ct === "thinking") {
          out.push(this.chunk({ thinking: event.delta, reasoning: event.delta, reasoning_content: event.delta }));
        }
        break;
      }

      case "tool_start": {
        const tcIdx = this.toolCallCounter++;
        this.blockToToolIndex.set(event.index, tcIdx);
        this.toolKinds.set(event.index, event.kind);
        this.blockTypes.set(event.index, "tool_call");
        out.push(
          this.chunk({
            tool_calls: [{ index: tcIdx, id: event.id, type: "function", function: { name: event.name, arguments: event.kind === "custom" ? "{\"content\":\"" : "" } }],
          }),
        );
        break;
      }

      case "tool_delta": {
        const tcIdx = this.blockToToolIndex.get(event.index);
        if (tcIdx != null) {
          out.push(this.chunk({ tool_calls: [{ index: tcIdx, function: { arguments: this.toolKinds.get(event.index) === "custom" ? this.encodeCustomToolDelta(event.delta) : event.delta } }] }));
        }
        break;
      }

      case "tool_done": {
        const tcIdx = this.blockToToolIndex.get(event.index);
        if (tcIdx != null && this.toolKinds.get(event.index) === "custom") {
          out.push(this.chunk({ tool_calls: [{ index: tcIdx, function: { arguments: "\"}" } }] }));
        }
        break;
      }

      case "end":
        if (event.finishReason === "error") {
          const { type, message } = event.error ?? normalizeStreamError(undefined);
          out.push({ error: { message, type, param: null, code: null } });
          break;
        }
        out.push(this.chunk({}, normalizeChatFinishReason(event.finishReason), event.usage));
        break;
    }

    return out;
  }

  finish(): ChatCompletionChunk[] {
    return [];
  }
}

// ─── OpenAI Responses Emitter ───────────────────────────────────────────────

export class ResponsesStreamEmitter implements StreamEmitter {
  private id = "";
  private model = "";
  private createdAt = 0;
  private seq = 0;
  private outputIndex = 0;
  private messageOutputIndex: number | null = null;
  private contentIndexes = new Map<number, number>();
  private blockToMapping = new Map<number, { outputIndex: number; contentIndex?: number; summaryIndex?: number }>();
  private blockTypes = new Map<number, string>();
  private accumulated = new Map<number, string>();
  private signatures = new Map<number, string>();
  private encryptedReasoning = new Map<number, string>();
  private redactedOrigins = new Map<number, "anthropic" | "openai-responses">();
  private toolCallInfo = new Map<number, { id: string; name: string; custom: boolean; wrapped: boolean }>();
  private wrappedToolDecodedLengths = new Map<number, number>();
  private itemIds = new Map<number, string>();
  private reasoningIds = new Set<string>();
  // Accumulate completed content parts and output items for done/completed events
  private messageContentParts: Record<string, unknown>[] = [];
  private completedOutputItems = new Map<number, Record<string, unknown>>();
  private outputText = "";
  // Once a web search is seen, each non-text item closes the message item before it, so the output
  // keeps its real order (thinking, search, thinking, text) and a search splits the text around it.
  private sawWebSearch = false;
  private searchItems = new Map<number, { outputIndex: number; itemId: string }>();
  private blockCitations = new Map<number, import("./shared.js").NormalizedCitation[]>();

  private nextSeq() {
    return this.seq++;
  }

  private closeMessage(out: Record<string, unknown>[]) {
    if (this.messageOutputIndex == null) return;
    const itemId = this.itemIds.get(this.messageOutputIndex);
    if (itemId) {
      const msgItem = { id: itemId, type: "message", role: "assistant", status: "completed", content: this.messageContentParts };
      this.completedOutputItems.set(this.messageOutputIndex, msgItem);
      out.push({ type: "response.output_item.done", output_index: this.messageOutputIndex, item: msgItem, sequence_number: this.nextSeq() });
    }
    this.contentIndexes.delete(this.messageOutputIndex);
    this.messageOutputIndex = null;
    this.messageContentParts = [];
  }

  private announceSearch(out: Record<string, unknown>[], index: number, itemId: string, action?: Record<string, unknown>) {
    this.sawWebSearch = true;
    this.closeMessage(out);
    const oi = this.outputIndex++;
    this.itemIds.set(oi, itemId);
    this.searchItems.set(index, { outputIndex: oi, itemId });
    out.push({ type: "response.output_item.added", output_index: oi, item: { id: itemId, type: "web_search_call", status: "in_progress", ...(action ? { action } : {}) }, sequence_number: this.nextSeq() });
    out.push({ type: "response.web_search_call.in_progress", output_index: oi, item_id: itemId, sequence_number: this.nextSeq() });
    out.push({ type: "response.web_search_call.searching", output_index: oi, item_id: itemId, sequence_number: this.nextSeq() });
    return oi;
  }

  private makeItemId(outputIndex: number, prefix: string): string {
    const id = `${prefix}_${outputIndex}`;
    this.itemIds.set(outputIndex, id);
    return id;
  }

  private buildResponseShell(status: string, usage?: import("./shared.js").NormalizedUsage): Record<string, unknown> {
    return {
      id: this.id,
      object: "response",
      created_at: this.createdAt,
      status,
      model: this.model,
      output: [...this.completedOutputItems.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item),
      output_text: this.outputText,
      ...(usage ? { usage: denormalizeUsageToOpenAIResponses(usage) } : {}),
    };
  }

  emit(event: NormalizedStreamEvent): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];

    switch (event.type) {
      case "start": {
        this.id = event.id;
        this.model = event.model;
        this.createdAt = event.createdAt;
        out.push({ type: "response.created", response: this.buildResponseShell("in_progress"), sequence_number: this.nextSeq() });
        out.push({ type: "response.in_progress", response: this.buildResponseShell("in_progress"), sequence_number: this.nextSeq() });
        break;
      }

      case "content_start": {
        this.blockTypes.set(event.index, event.contentType);
        this.accumulated.set(event.index, event.contentType === "redacted_thinking" ? event.data ?? "" : "");

        if (event.contentType === "thinking" || event.contentType === "redacted_thinking") {
          if (this.sawWebSearch) this.closeMessage(out);
          const oi = this.outputIndex++;
          let itemId = event.reasoningId ?? `rs_${oi}`;
          let suffix = 0;
          while (this.reasoningIds.has(itemId)) itemId = `rs_${oi}_${++suffix}`;
          this.reasoningIds.add(itemId);
          this.itemIds.set(oi, itemId);
          this.blockToMapping.set(event.index, { outputIndex: oi, summaryIndex: 0 });
          if (event.contentType === "redacted_thinking") this.redactedOrigins.set(event.index, event.origin ?? "anthropic");
          out.push({ type: "response.output_item.added", output_index: oi, item: { id: itemId, type: "reasoning", status: "in_progress", summary: [] }, sequence_number: this.nextSeq() });
          if (event.contentType === "thinking") out.push({ type: "response.reasoning_summary_part.added", item_id: itemId, output_index: oi, summary_index: 0, part: { type: "summary_text", text: "" }, sequence_number: this.nextSeq() });
        } else if (event.contentType === "text" || event.contentType === "refusal") {
          if (this.messageOutputIndex == null) {
            this.messageOutputIndex = this.outputIndex++;
            const itemId = this.makeItemId(this.messageOutputIndex, "msg");
            out.push({ type: "response.output_item.added", output_index: this.messageOutputIndex, item: { id: itemId, type: "message", role: "assistant", status: "in_progress", content: [] }, sequence_number: this.nextSeq() });
          }
          const ci = this.contentIndexes.get(this.messageOutputIndex) ?? 0;
          this.contentIndexes.set(this.messageOutputIndex, ci + 1);
          this.blockToMapping.set(event.index, { outputIndex: this.messageOutputIndex, contentIndex: ci });
          const itemId = this.itemIds.get(this.messageOutputIndex)!;
          if (event.contentType === "text") {
            out.push({ type: "response.content_part.added", item_id: itemId, output_index: this.messageOutputIndex, content_index: ci, part: { type: "output_text", text: "", annotations: [] }, sequence_number: this.nextSeq() });
          } else {
            out.push({ type: "response.content_part.added", item_id: itemId, output_index: this.messageOutputIndex, content_index: ci, part: { type: "refusal", refusal: "" }, sequence_number: this.nextSeq() });
          }
        }
        break;
      }

      case "content_delta": {
        const ct = this.blockTypes.get(event.index);
        const mapping = this.blockToMapping.get(event.index);
        if (!mapping) break;
        const acc = (this.accumulated.get(event.index) ?? "") + event.delta;
        this.accumulated.set(event.index, acc);
        const itemId = this.itemIds.get(mapping.outputIndex);
        if (!itemId) break;

        if (ct === "text") {
          out.push({ type: "response.output_text.delta", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, delta: event.delta, sequence_number: this.nextSeq() });
        } else if (ct === "refusal") {
          out.push({ type: "response.refusal.delta", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, delta: event.delta, sequence_number: this.nextSeq() });
        } else if (ct === "thinking") {
          out.push({ type: "response.reasoning_summary_text.delta", item_id: itemId, output_index: mapping.outputIndex, summary_index: mapping.summaryIndex ?? 0, delta: event.delta, sequence_number: this.nextSeq() });
        }
        break;
      }

      case "signature_delta": {
        if (this.blockTypes.get(event.index) === "thinking") this.signatures.set(event.index, (this.signatures.get(event.index) ?? "") + event.delta);
        break;
      }

      case "reasoning_metadata": {
        this.encryptedReasoning.set(event.index, event.encryptedContent);
        const mapping = this.blockToMapping.get(event.index);
        const completed = mapping ? this.completedOutputItems.get(mapping.outputIndex) : undefined;
        if (completed) completed.encrypted_content = event.encryptedContent;
        break;
      }

      case "content_done": {
        const ct = this.blockTypes.get(event.index);
        const mapping = this.blockToMapping.get(event.index);
        if (!mapping) break;
        const acc = this.accumulated.get(event.index) ?? "";
        const itemId = this.itemIds.get(mapping.outputIndex);
        if (!itemId) break;

        if (ct === "text") {
          // Citations arrive with the block (Anthropic) or after its text (Responses); either way they
          // are announced just before the text is done. Anthropic ones cover the whole block.
          const annotations = responsesAnnotations(acc, this.blockCitations.get(event.index));
          annotations.forEach((annotation, annotationIndex) => {
            out.push({ type: "response.output_text.annotation.added", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, annotation_index: annotationIndex, annotation, sequence_number: this.nextSeq() });
          });
          const part = { type: "output_text", text: acc, annotations };
          this.messageContentParts.push(part);
          this.outputText += acc;
          out.push({ type: "response.output_text.done", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, text: acc, sequence_number: this.nextSeq() });
          out.push({ type: "response.content_part.done", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, part, sequence_number: this.nextSeq() });
        } else if (ct === "refusal") {
          const part = { type: "refusal", refusal: acc };
          this.messageContentParts.push(part);
          out.push({ type: "response.refusal.done", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, refusal: acc, sequence_number: this.nextSeq() });
          out.push({ type: "response.content_part.done", item_id: itemId, output_index: mapping.outputIndex, content_index: mapping.contentIndex, part, sequence_number: this.nextSeq() });
        } else if (ct === "thinking") {
          const reasoningItem = { id: itemId, type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: acc }], encrypted_content: this.encryptedReasoning.get(event.index) ?? encodeReasoningCarrier(acc, this.signatures.get(event.index)) };
          this.completedOutputItems.set(mapping.outputIndex, reasoningItem);
          out.push({ type: "response.reasoning_summary_text.done", item_id: itemId, output_index: mapping.outputIndex, summary_index: mapping.summaryIndex ?? 0, text: acc, sequence_number: this.nextSeq() });
          out.push({ type: "response.reasoning_summary_part.done", item_id: itemId, output_index: mapping.outputIndex, summary_index: mapping.summaryIndex ?? 0, part: { type: "summary_text", text: acc }, sequence_number: this.nextSeq() });
          out.push({ type: "response.output_item.done", output_index: mapping.outputIndex, item: reasoningItem, sequence_number: this.nextSeq() });
        } else if (ct === "redacted_thinking") {
          const reasoningItem = {
            id: itemId, type: "reasoning", status: "completed", summary: [],
            encrypted_content: this.redactedOrigins.get(event.index) === "openai-responses" ? acc : encodeRedactedReasoningCarrier(acc),
          };
          this.completedOutputItems.set(mapping.outputIndex, reasoningItem);
          out.push({ type: "response.output_item.done", output_index: mapping.outputIndex, item: reasoningItem, sequence_number: this.nextSeq() });
        }
        break;
      }

      case "citation": {
        this.blockCitations.set(event.index, [...(this.blockCitations.get(event.index) ?? []), event.citation]);
        break;
      }

      case "web_search_start": {
        this.announceSearch(out, event.index, event.origin === "anthropic" ? toResponsesWebSearchId(event.id) : event.id, event.action ? denormalizeResponsesAction(event.action) : undefined);
        break;
      }

      case "web_search_done": {
        const search = event.search;
        // [visible web_search_call?, reasoning carrier?]: a search with no result yet is only carried.
        const items = webSearchToResponsesItems(search);
        const visible = items.find((item) => item.type === "web_search_call");
        const carrier = items.find((item) => item.type === "reasoning");
        let entry = this.searchItems.get(event.index);
        if (!entry && visible) {
          this.announceSearch(out, event.index, String(visible.id));
          entry = this.searchItems.get(event.index);
        }
        if (entry) {
          const item = visible ?? { id: entry.itemId, type: "web_search_call", status: "incomplete", action: denormalizeResponsesAction(search.action) };
          if (item.status === "completed") out.push({ type: "response.web_search_call.completed", output_index: entry.outputIndex, item_id: entry.itemId, sequence_number: this.nextSeq() });
          this.completedOutputItems.set(entry.outputIndex, item);
          out.push({ type: "response.output_item.done", output_index: entry.outputIndex, item, sequence_number: this.nextSeq() });
        }
        if (carrier) {
          this.sawWebSearch = true;
          const oi = this.outputIndex++;
          this.itemIds.set(oi, String(carrier.id));
          out.push({ type: "response.output_item.added", output_index: oi, item: { id: carrier.id, type: "reasoning", status: "in_progress", summary: [] }, sequence_number: this.nextSeq() });
          this.completedOutputItems.set(oi, carrier);
          out.push({ type: "response.output_item.done", output_index: oi, item: carrier, sequence_number: this.nextSeq() });
        }
        break;
      }

      case "tool_start": {
        if (this.sawWebSearch) this.closeMessage(out);
        this.blockTypes.set(event.index, "tool_call");
        this.accumulated.set(event.index, "");
        const custom = event.kind === "custom" || isResponsesCustomToolName(event.name);
        this.toolCallInfo.set(event.index, { id: event.id, name: event.name, custom, wrapped: custom && event.kind !== "custom" });
        this.wrappedToolDecodedLengths.set(event.index, 0);
        const oi = this.outputIndex++;
        const itemId = this.makeItemId(oi, event.id || "fc");
        this.blockToMapping.set(event.index, { outputIndex: oi });
        const splitName = splitQualifiedOpenAIResponsesToolName(event.name);
        out.push({
          type: "response.output_item.added",
          output_index: oi,
          item: custom
            ? { id: itemId, type: "custom_tool_call", status: "in_progress", call_id: event.id, name: splitName.name, ...(splitName.namespace ? { namespace: splitName.namespace } : {}), input: "" }
            : { id: itemId, type: "function_call", status: "in_progress", call_id: event.id, name: splitName.name, ...(splitName.namespace ? { namespace: splitName.namespace } : {}), arguments: "" },
          sequence_number: this.nextSeq(),
        });
        break;
      }

      case "tool_delta": {
        const mapping = this.blockToMapping.get(event.index);
        if (!mapping) break;
        const acc = (this.accumulated.get(event.index) ?? "") + event.delta;
        this.accumulated.set(event.index, acc);
        const itemId = this.itemIds.get(mapping.outputIndex);
        if (!itemId) break;
        const info = this.toolCallInfo.get(event.index);
        if (!info?.custom) {
          out.push({ type: "response.function_call_arguments.delta", item_id: itemId, output_index: mapping.outputIndex, delta: event.delta, sequence_number: this.nextSeq() });
        } else if (!info.wrapped) {
          out.push({ type: "response.custom_tool_call_input.delta", item_id: itemId, output_index: mapping.outputIndex, delta: event.delta, sequence_number: this.nextSeq() });
        } else {
          const decodedPrefix = decodeWrappedCustomToolInputPrefix(acc);
          const emittedLength = this.wrappedToolDecodedLengths.get(event.index) ?? 0;
          if (decodedPrefix.length > emittedLength) {
            out.push({
              type: "response.custom_tool_call_input.delta",
              item_id: itemId,
              output_index: mapping.outputIndex,
              delta: decodedPrefix.slice(emittedLength),
              sequence_number: this.nextSeq(),
            });
            this.wrappedToolDecodedLengths.set(event.index, decodedPrefix.length);
          }
        }
        break;
      }

      case "tool_done": {
        const mapping = this.blockToMapping.get(event.index);
        if (!mapping) break;
        const acc = this.accumulated.get(event.index) ?? "";
        const itemId = this.itemIds.get(mapping.outputIndex);
        if (!itemId) break;
        const info = this.toolCallInfo.get(event.index);
        const splitName = splitQualifiedOpenAIResponsesToolName(info?.name ?? "");
        const customInput = info?.custom ? (info.wrapped ? unwrapResponsesCustomToolInput(acc) : acc) : "";
        const fcItem = info?.custom
          ? { id: itemId, type: "custom_tool_call", status: "completed", call_id: info?.id ?? "", name: splitName.name, ...(splitName.namespace ? { namespace: splitName.namespace } : {}), input: customInput }
          : { id: itemId, type: "function_call", status: "completed", call_id: info?.id ?? "", name: splitName.name, ...(splitName.namespace ? { namespace: splitName.namespace } : {}), arguments: acc };
        this.completedOutputItems.set(mapping.outputIndex, fcItem);
        if (info?.custom && info.wrapped && customInput) {
          const emittedLength = this.wrappedToolDecodedLengths.get(event.index) ?? 0;
          if (customInput.length > emittedLength) {
            out.push({
              type: "response.custom_tool_call_input.delta",
              item_id: itemId,
              output_index: mapping.outputIndex,
              delta: customInput.slice(emittedLength),
              sequence_number: this.nextSeq(),
            });
          }
        }
        out.push(
          info?.custom
            ? { type: "response.custom_tool_call_input.done", item_id: itemId, output_index: mapping.outputIndex, name: splitName.name, input: customInput, sequence_number: this.nextSeq() }
            : { type: "response.function_call_arguments.done", item_id: itemId, output_index: mapping.outputIndex, name: splitName.name, arguments: acc, sequence_number: this.nextSeq() },
        );
        out.push({ type: "response.output_item.done", output_index: mapping.outputIndex, item: fcItem, sequence_number: this.nextSeq() });
        break;
      }

      case "end": {
        this.closeMessage(out);
        if (event.finishReason === "error") {
          const { type, message } = event.error ?? normalizeStreamError(undefined);
          const error = { code: /rate_limit/.test(type) ? "rate_limit_exceeded" : "server_error", message };
          out.push({ type: "response.failed", response: { ...this.buildResponseShell("failed", event.usage), error }, sequence_number: this.nextSeq() });
          break;
        }
        const status = event.finishReason === "length" ? "incomplete" : "completed";
        out.push({ type: "response.completed", response: this.buildResponseShell(status, event.usage), sequence_number: this.nextSeq() });
        break;
      }
    }

    return out;
  }

  finish(): Record<string, unknown>[] {
    return [];
  }
}

function decodeWrappedCustomToolInputPrefix(argumentsText: string): string {
  const valueStart = findWrappedCustomToolStringStart(argumentsText);
  if (valueStart < 0) return "";
  return decodeJsonStringPrefix(argumentsText.slice(valueStart));
}

function findWrappedCustomToolStringStart(argumentsText: string): number {
  const match = /^\s*\{\s*"(?:content|arg)"\s*:\s*"/.exec(argumentsText);
  return match ? match[0].length : -1;
}

function decodeJsonStringPrefix(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\"") break;
    if (ch !== "\\") {
      result += ch;
      continue;
    }

    if (i + 1 >= text.length) break;
    const esc = text[i + 1];
    if (esc === "u") {
      if (i + 5 >= text.length) break;
      const hex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      result += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }

    const mapped = mapJsonEscapeCharacter(esc);
    if (mapped == null) break;
    result += mapped;
    i += 1;
  }
  return result;
}

function mapJsonEscapeCharacter(ch: string): string | null {
  switch (ch) {
    case "\"":
      return "\"";
    case "\\":
      return "\\";
    case "/":
      return "/";
    case "b":
      return "\b";
    case "f":
      return "\f";
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    default:
      return null;
  }
}

// ─── Anthropic Emitter ──────────────────────────────────────────────────────

export class AnthropicStreamEmitter implements StreamEmitter {
  private id = "";
  private model = "";
  private blockTypes = new Map<number, string>();
  private blockIndex = 0;
  private normalizedToAnthropicIndex = new Map<number, number>();
  private toolKinds = new Map<number, "function" | "custom">();
  private redactedData = new Map<number, string>();
  private textAccumulated = new Map<number, string>();
  // Search call blocks: shown at once, with the input filled in when the source only knows it later.
  private searchCalls = new Map<number, { blockIndex: number; stopped: boolean }>();
  private webSearchRequests = 0;

  private encodeCustomToolDelta(delta: string): string {
    return JSON.stringify(delta).slice(1, -1);
  }

  private getBlockIndex(normalizedIndex: number): number {
    if (!this.normalizedToAnthropicIndex.has(normalizedIndex)) {
      this.normalizedToAnthropicIndex.set(normalizedIndex, this.blockIndex++);
    }
    return this.normalizedToAnthropicIndex.get(normalizedIndex)!;
  }

  emit(event: NormalizedStreamEvent): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];

    switch (event.type) {
      case "start": {
        this.id = event.id;
        this.model = event.model;
        out.push({
          type: "message_start",
          message: {
            id: event.id,
            type: "message",
            role: "assistant",
            model: event.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });
        break;
      }

      case "content_start": {
        // Responses ciphertext is not a Claude redacted_thinking payload.
        if (event.contentType === "redacted_thinking" && event.origin === "openai-responses") break;
        const idx = this.getBlockIndex(event.index);
        this.blockTypes.set(event.index, event.contentType);

        if (event.contentType === "text") {
          this.textAccumulated.set(event.index, "");
          out.push({ type: "content_block_start", index: idx, content_block: { type: "text", text: "", citations: null } });
        } else if (event.contentType === "thinking") {
          out.push({ type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "", signature: "" } });
        } else if (event.contentType === "redacted_thinking") {
          // Redacted data has no delta event in Anthropic; emit the complete
          // payload at block stop, including data received at normalized start.
          this.redactedData.set(event.index, event.data ?? "");
        } else if (event.contentType === "refusal") {
          out.push({ type: "content_block_start", index: idx, content_block: { type: "text", text: "", citations: null } });
        }
        break;
      }

      case "content_delta": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        const ct = this.blockTypes.get(event.index);

        if (ct === "thinking") {
          out.push({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: event.delta } });
        } else if (ct === "redacted_thinking") {
          this.redactedData.set(event.index, (this.redactedData.get(event.index) ?? "") + event.delta);
        } else {
          if (this.textAccumulated.has(event.index)) this.textAccumulated.set(event.index, this.textAccumulated.get(event.index)! + event.delta);
          out.push({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text: event.delta } });
        }
        break;
      }

      // A Responses citation arrives after the text it covers, so it goes on the block that is still open;
      // the block cannot be split any more. The cited text is the answer's own words (no source quote).
      case "citation": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        const citation = event.citation;
        const answer = this.textAccumulated.get(event.index) ?? "";
        const cited = citation.citedText ?? (citation.startIndex !== undefined && citation.endIndex !== undefined ? Array.from(answer).slice(citation.startIndex, citation.endIndex).join("") : "");
        out.push({
          type: "content_block_delta",
          index: idx,
          delta: {
            type: "citations_delta",
            citation: { type: "web_search_result_location", url: citation.url, title: citation.title ?? null, cited_text: Array.from(cited).slice(0, 150).join(""), encrypted_index: citation.encryptedIndex ?? WEB_SEARCH_MARKER },
          },
        });
        break;
      }

      case "web_search_start": {
        const idx = this.getBlockIndex(event.index);
        this.blockTypes.set(event.index, "web_search");
        const call = { blockIndex: idx, stopped: false };
        this.searchCalls.set(event.index, call);
        out.push({ type: "content_block_start", index: idx, content_block: { type: "server_tool_use", id: event.origin === "anthropic" ? event.id : toAnthropicWebSearchId(event.id), name: WEB_SEARCH_TOOL_NAME, input: {} } });
        if (event.action) this.finishSearchCall(out, call, { query: webSearchQueryText(event.action) });
        break;
      }

      case "web_search_done": {
        const search = event.search;
        const blocks = webSearchToAnthropicBlocks(search, new Map());
        const call = this.searchCalls.get(event.index);
        const callBlock = blocks.find((block) => block.type === "server_tool_use");
        if (call && !call.stopped) this.finishSearchCall(out, call, (callBlock?.input ?? {}) as Record<string, unknown>);
        // Without a result yet the call is already closed, and the result arrives in a later response.
        if (search.status === "in_progress") break;
        const resultBlock = blocks.find((block) => block.type === "web_search_tool_result") ?? blocks.find((block) => block.type === "text");
        if (resultBlock) {
          const idx = this.blockIndex++;
          out.push({ type: "content_block_start", index: idx, content_block: resultBlock.type === "web_search_tool_result" ? { ...resultBlock, caller: { type: "direct" } } : resultBlock });
          out.push({ type: "content_block_stop", index: idx });
        }
        if (search.action.type === "search" && !search.continuation) this.webSearchRequests += 1;
        break;
      }

      case "signature_delta": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        out.push({ type: "content_block_delta", index: idx, delta: { type: "signature_delta", signature: event.delta } });
        break;
      }

      case "content_done": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        if (this.blockTypes.get(event.index) === "redacted_thinking") {
          out.push({ type: "content_block_start", index: idx, content_block: { type: "redacted_thinking", data: this.redactedData.get(event.index) ?? "" } });
          this.redactedData.delete(event.index);
        }
        out.push({ type: "content_block_stop", index: idx });
        break;
      }

      case "tool_start": {
        const idx = this.getBlockIndex(event.index);
        this.blockTypes.set(event.index, "tool_use");
        this.toolKinds.set(event.index, event.kind);
        out.push({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: typeof event.id === "string" ? sanitizeAnthropicToolId(event.id) : event.id, name: event.name, input: {} } });
        if (event.kind === "custom") {
          out.push({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: "{\"content\":\"" } });
        }
        break;
      }

      case "tool_delta": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        out.push({
          type: "content_block_delta",
          index: idx,
          delta: { type: "input_json_delta", partial_json: this.toolKinds.get(event.index) === "custom" ? this.encodeCustomToolDelta(event.delta) : event.delta },
        });
        break;
      }

      case "tool_done": {
        const idx = this.normalizedToAnthropicIndex.get(event.index);
        if (idx == null) break;
        if (this.toolKinds.get(event.index) === "custom") {
          out.push({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: "\"}" } });
        }
        out.push({ type: "content_block_stop", index: idx });
        break;
      }

      case "end": {
        if (event.finishReason === "error") {
          const { type, message } = event.error ?? normalizeStreamError(undefined);
          out.push({ type: "error", error: { type: /rate_limit/.test(type) ? "rate_limit_error" : /overloaded/.test(type) ? "overloaded_error" : "api_error", message } });
          break;
        }
        out.push({
          type: "message_delta",
          delta: { stop_reason: normalizeAnthropicStopReason(event.finishReason), stop_sequence: null, container: null },
          usage: {
            ...(denormalizeUsageToAnthropic(event.usage) ?? { output_tokens: 0 }),
            ...(this.webSearchRequests > 0 ? { server_tool_use: { web_search_requests: this.webSearchRequests, web_fetch_requests: 0 } } : {}),
          },
        });
        out.push({ type: "message_stop" });
        break;
      }
    }

    return out;
  }

  private finishSearchCall(out: Record<string, unknown>[], call: { blockIndex: number; stopped: boolean }, input: Record<string, unknown>) {
    call.stopped = true;
    out.push({ type: "content_block_delta", index: call.blockIndex, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
    out.push({ type: "content_block_stop", index: call.blockIndex });
  }

  finish(): Record<string, unknown>[] {
    return [];
  }
}

// ─── StreamConverter ────────────────────────────────────────────────────────

function createParser(format: StreamFormat): StreamParser {
  switch (format) {
    case "openai-chat":
      return new OpenAIChatStreamParser();
    case "openai-responses":
      return new ResponsesStreamParser();
    case "anthropic":
      return new AnthropicStreamParser();
    default:
      throw new Error(`Unknown stream format: ${format}`);
  }
}

function createEmitter(format: StreamFormat): StreamEmitter {
  switch (format) {
    case "openai-chat":
      return new OpenAIChatStreamEmitter();
    case "openai-responses":
      return new ResponsesStreamEmitter();
    case "anthropic":
      return new AnthropicStreamEmitter();
    default:
      throw new Error(`Unknown stream format: ${format}`);
  }
}

/**
 * Event-level stream converter.
 *
 * ```ts
 * const c = createStreamConverter("anthropic", "openai-chat");
 * for (const out of c.push(anthropicEvent)) { ... }
 * for (const out of c.flush()) { ... }
 * ```
 */
export class StreamConverter {
  /** The upstream reported an error, which was emitted in the target format. */
  failed = false;
  private parser: StreamParser;
  private emitter: StreamEmitter;

  constructor(
    public readonly from: StreamFormat,
    public readonly to: StreamFormat,
  ) {
    this.parser = createParser(from);
    this.emitter = createEmitter(to);
  }

  push(event: unknown): unknown[] {
    return this.emit(this.parser.parse(event));
  }

  flush(): unknown[] {
    return [...this.emit(this.parser.finish()), ...this.emitter.finish()];
  }

  private emit(events: NormalizedStreamEvent[]): unknown[] {
    const output: unknown[] = [];
    for (const event of events) {
      if (event.type === "end" && event.finishReason === "error") this.failed = true;
      output.push(...this.emitter.emit(event));
    }
    return output;
  }
}

// ─── SSEStreamConverter ─────────────────────────────────────────────────────

/**
 * Raw SSE text converter.
 *
 * ```ts
 * const c = createSSEConverter("anthropic", "openai-chat");
 * res.write(c.push(incomingChunk).join(""));
 * res.write(c.flush().join(""));
 * ```
 */
export class SSEStreamConverter {
  private sseParser = new SSEParser();
  private converter: StreamConverter;
  private toFormat: StreamFormat;

  constructor(from: StreamFormat, to: StreamFormat) {
    this.toFormat = to;
    this.converter = new StreamConverter(from, to);
  }

  push(sseText: string): string[] {
    const parsed = this.sseParser.push(sseText);
    const output: string[] = [];
    for (const { data } of parsed) {
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      for (const result of this.converter.push(event)) {
        output.push(formatSSE(result, this.getEventName(result)));
      }
    }
    return output;
  }

  flush(): string[] {
    const output: string[] = [];
    for (const { data } of this.sseParser.flush()) {
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      for (const result of this.converter.push(event)) {
        output.push(formatSSE(result, this.getEventName(result)));
      }
    }
    for (const result of this.converter.flush()) {
      output.push(formatSSE(result, this.getEventName(result)));
    }
    // [DONE] marks a finished response, so it does not follow an error.
    if (this.toFormat === "openai-chat" && !this.converter.failed) {
      output.push(formatDone());
    }
    return output;
  }

  private getEventName(event: unknown): string | undefined {
    if (this.toFormat === "openai-chat") return undefined;
    return (event as Record<string, unknown>)?.type as string | undefined;
  }
}

// ─── TransformStream ────────────────────────────────────────────────────────

/**
 * Web TransformStream for SSE byte conversion.
 *
 * ```ts
 * const t = createSSETransformStream("anthropic", "openai-chat");
 * return new Response(upstream.body!.pipeThrough(t));
 * ```
 */
export function createSSETransformStream(from: StreamFormat, to: StreamFormat): TransformStream<Uint8Array, Uint8Array> {
  const converter = new SSEStreamConverter(from, to);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  return new TransformStream({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      for (const line of converter.push(text)) {
        controller.enqueue(encoder.encode(line));
      }
    },
    flush(controller) {
      for (const line of converter.flush()) {
        controller.enqueue(encoder.encode(line));
      }
    },
  });
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function createStreamConverter(from: StreamFormat, to: StreamFormat): StreamConverter {
  return new StreamConverter(from, to);
}

export function createSSEConverter(from: StreamFormat, to: StreamFormat): SSEStreamConverter {
  return new SSEStreamConverter(from, to);
}

export function createUsageCollector(format: StreamFormat) {
  const sseParser = new SSEParser(true);
  const parser = createParser(format);
  let latestUsage: import("./shared.js").NormalizedUsage | undefined;
  let sawEnd = false;
  let sawError = false;

  function collect(events: NormalizedStreamEvent[]) {
    for (const event of events) {
      if (event.type === "end") {
        if (event.finishReason === "error") {
          sawError = true;
        } else {
          sawEnd = true;
        }
        if (event.usage) {
          latestUsage = event.usage;
        }
      }
    }
  }

  function read(events: ParsedSSE[]) {
    for (const { data } of events) {
      try {
        // Nothing follows [DONE], so it ends the input just like EOF does.
        collect(data === "[DONE]" ? parser.finish() : parser.parse(JSON.parse(data)));
      } catch {}
    }
  }

  return {
    push(sseText: string) {
      read(sseParser.push(sseText));
    },
    finish() {
      read(sseParser.flush());
      collect(parser.finish());
      return latestUsage;
    },
    hasCompleted() {
      return sawEnd && !sawError;
    },
    hasFailed() {
      return sawError;
    },
    getLatestUsage() {
      return latestUsage ?? parser.pendingEnd?.usage;
    },
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function normalizeStreamError(error: unknown): NormalizedStreamError {
  const details = typeof error === "string" ? { message: error } : (error ?? {}) as { type?: unknown; code?: unknown; message?: unknown };
  return {
    type: String(details.type ?? details.code ?? "server_error"),
    message: typeof details.message === "string" && details.message ? details.message : "Upstream stream reported an error",
  };
}

function normalizeChatFinishReason(reason: string | null): "stop" | "length" | "tool_calls" | "content_filter" | null {
  if (reason === "tool_use" || reason === "tool_calls") return "tool_calls";
  if (reason === "max_tokens" || reason === "length") return "length";
  if (reason === "refusal" || reason === "content_filter") return "content_filter";
  if (reason === "end_turn" || reason === "stop") return "stop";
  if (reason === "error") return "stop";
  if (reason) return "stop";
  return null;
}

function normalizeAnthropicStopReason(reason: string | null): string | null {
  if (reason === "tool_calls" || reason === "tool_use") return "tool_use";
  if (reason === "length" || reason === "max_tokens") return "max_tokens";
  if (reason === "stop_sequence") return "stop_sequence";
  if (reason === "pause_turn") return "pause_turn";
  if (reason === "stop" || reason === "end_turn") return "end_turn";
  if (reason === "refusal" || reason === "content_filter") return "refusal";
  if (reason === "error") return "end_turn";
  return reason;
}
