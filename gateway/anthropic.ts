// Anthropic Messages API compatibility for the Free OC gateway.
// The upstream gateway only serves OpenAI-style Chat Completions/Responses, so
// /v1/messages is translated to a chat-completions payload and responses/SSE
// are translated back to Anthropic message/event shapes. No local models or
// other providers are involved; the same free-model routing/rotation applies.
import crypto from "node:crypto";

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, any>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function anthropicImageToChatUrl(source: unknown): string | null {
  if (!source || typeof source !== "object") return null;
  const s = source as Record<string, any>;
  if (s.type === "base64" && typeof s.media_type === "string" && typeof s.data === "string") {
    return `data:${s.media_type};base64,${s.data}`;
  }
  if (s.type === "url" && typeof s.url === "string") return s.url;
  return null;
}

function convertUserContent(content: unknown): { content: string | any[]; toolResults: Array<Record<string, any>> } {
  if (typeof content === "string") return { content, toolResults: [] };
  if (!Array.isArray(content)) return { content: content == null ? "" : String(content), toolResults: [] };
  const parts: any[] = [];
  const toolResults: Array<Record<string, any>> = [];
  for (const raw of content) {
    if (typeof raw === "string") {
      parts.push({ type: "text", text: raw });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, any>;
    if (block.type === "text") {
      if (typeof block.text === "string") parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      const url = anthropicImageToChatUrl(block.source);
      if (url) parts.push({ type: "image_url", image_url: { url } });
    } else if (block.type === "tool_result") {
      const text = contentToText(block.content);
      const images: any[] = [];
      if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner && typeof inner === "object" && (inner as any).type === "image") {
            const url = anthropicImageToChatUrl((inner as any).source);
            if (url) images.push({ type: "image_url", image_url: { url } });
          }
        }
      }
      toolResults.push({
        role: "tool",
        tool_call_id: typeof block.tool_use_id === "string" ? block.tool_use_id : "",
        content: text,
        ...(images.length ? { _images: images } : {}),
      });
    }
  }
  if (parts.length === 0) return { content: "", toolResults };
  if (parts.every((p) => p.type === "text")) {
    return { content: parts.map((p) => p.text).join("\n"), toolResults };
  }
  return { content: parts, toolResults };
}

function convertAssistantContent(content: unknown): { content: string | null; toolCalls: any[] } {
  if (typeof content === "string") return { content, toolCalls: [] };
  if (!Array.isArray(content)) return { content: content == null ? "" : String(content), toolCalls: [] };
  const texts: string[] = [];
  const toolCalls: any[] = [];
  for (const raw of content) {
    if (typeof raw === "string") {
      texts.push(raw);
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, any>;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : `toolu_${crypto.randomUUID()}`,
        type: "function",
        function: {
          name: typeof block.name === "string" ? block.name : "",
          arguments: JSON.stringify(block.input && typeof block.input === "object" ? block.input : {}),
        },
      });
    }
  }
  return { content: texts.length > 0 ? texts.join("\n") : toolCalls.length > 0 ? null : "", toolCalls };
}

export interface AnthropicToChatResult {
  chatBody: Record<string, any>;
  clientStream: boolean;
}

/** Translate an Anthropic /v1/messages body into an OpenAI chat-completions body. */
export function anthropicToChatBody(clientBody: Record<string, any>): AnthropicToChatResult {
  const messages: any[] = [];
  if (typeof clientBody.system === "string" && clientBody.system.trim()) {
    messages.push({ role: "system", content: clientBody.system });
  } else if (Array.isArray(clientBody.system)) {
    const text = contentToText(clientBody.system);
    if (text.trim()) messages.push({ role: "system", content: text });
  }
  const rawMessages = Array.isArray(clientBody.messages) ? clientBody.messages : [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object") continue;
    const role = raw.role === "assistant" ? "assistant" : "user";
    if (role === "assistant") {
      const converted = convertAssistantContent(raw.content);
      const msg: Record<string, any> = { role: "assistant", content: converted.content };
      if (converted.toolCalls.length > 0) msg.tool_calls = converted.toolCalls;
      messages.push(msg);
    } else {
      const converted = convertUserContent(raw.content);
      for (const tr of converted.toolResults) {
        const images = tr._images;
        delete tr._images;
        messages.push(tr);
        if (Array.isArray(images) && images.length > 0) {
          messages.push({ role: "user", content: images });
        }
      }
      if (converted.content !== "" || converted.toolResults.length === 0) {
        messages.push({ role: "user", content: converted.content });
      }
    }
  }

  const chatBody: Record<string, any> = {
    model: clientBody.model,
    messages,
    stream: clientBody.stream === true,
  };
  if (clientBody.max_tokens !== undefined) chatBody.max_tokens = clientBody.max_tokens;
  if (typeof clientBody.temperature === "number") chatBody.temperature = clientBody.temperature;
  if (typeof clientBody.top_p === "number") chatBody.top_p = clientBody.top_p;
  if (Array.isArray(clientBody.stop_sequences) && clientBody.stop_sequences.length > 0) {
    chatBody.stop = clientBody.stop_sequences;
  }
  if (typeof clientBody.reasoning_effort === "string") chatBody.reasoning_effort = clientBody.reasoning_effort;
  if (Array.isArray(clientBody.tools)) {
    chatBody.tools = clientBody.tools
      .filter((t: any) => t && typeof t === "object" && typeof t.name === "string")
      .map((t: any) => ({
        type: "function",
        function: {
          name: t.name,
          description: typeof t.description === "string" ? t.description : "",
          parameters: t.input_schema && typeof t.input_schema === "object" ? t.input_schema : { type: "object", properties: {} },
        },
      }));
  }
  if (clientBody.tool_choice && typeof clientBody.tool_choice === "object") {
    const tc = clientBody.tool_choice as Record<string, any>;
    if (tc.type === "auto") chatBody.tool_choice = "auto";
    else if (tc.type === "any") chatBody.tool_choice = "required";
    else if (tc.type === "none") chatBody.tool_choice = "none";
    else if (tc.type === "tool" && typeof tc.name === "string") {
      chatBody.tool_choice = { type: "function", function: { name: tc.name } };
    }
  }
  return { chatBody, clientStream: clientBody.stream === true };
}

export function anthropicStopReason(finishReason: unknown): string {
  switch (String(finishReason || "")) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "stop":
    case "content_filter":
    default:
      return "end_turn";
  }
}

function parseToolInput(args: unknown): Record<string, any> {
  if (args && typeof args === "object" && !Array.isArray(args)) return args as Record<string, any>;
  if (typeof args !== "string" || !args.trim()) return {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Convert an assembled OpenAI chat completion JSON into an Anthropic message. */
export function chatCompletionToAnthropic(chat: Record<string, any>, fallbackModel: string): Record<string, any> {
  const choice = chat?.choices?.[0] || {};
  const message = choice.message || {};
  const content: any[] = [];
  if (typeof message.content === "string" && message.content.length > 0) {
    content.push({ type: "text", text: message.content });
  }
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const tc of toolCalls) {
    const fn = tc?.function || {};
    content.push({
      type: "tool_use",
      id: typeof tc.id === "string" && tc.id ? tc.id : `toolu_${crypto.randomUUID()}`,
      name: typeof fn.name === "string" ? fn.name : "",
      input: parseToolInput(fn.arguments),
    });
  }
  const usage = chat?.usage || {};
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0) || 0;
  const rawId = typeof chat?.id === "string" ? chat.id : "";
  const id = rawId.startsWith("msg_") ? rawId : `msg_${rawId.replace(/^chatcmpl[-_]?/, "") || crypto.randomUUID()}`;
  return {
    id,
    type: "message",
    role: "assistant",
    model: typeof chat?.model === "string" && chat.model ? chat.model : fallbackModel,
    content,
    stop_reason: anthropicStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: prompt,
      output_tokens: completion,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  };
}

export function estimateAnthropicInputTokens(chatBody: Record<string, any>): number {
  let chars = 0;
  const messages = Array.isArray(chatBody.messages) ? chatBody.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (typeof msg.content === "string") chars += msg.content.length;
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === "string") chars += part.length;
        else if (part && typeof part === "object") {
          if (typeof (part as any).text === "string") chars += (part as any).text.length;
          if ((part as any).image_url?.url && typeof (part as any).image_url.url === "string") {
            const url = String((part as any).image_url.url);
            chars += url.startsWith("data:") ? Math.ceil(url.length * 0.25) : 256;
          }
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        chars += String(tc?.function?.name || "").length + String(tc?.function?.arguments || "").length;
      }
    }
  }
  if (Array.isArray(chatBody.tools)) chars += JSON.stringify(chatBody.tools).length;
  return Math.max(1, Math.ceil(chars / 4));
}

export interface AnthropicSseEvent {
  event: string;
  data: string;
}

/** Stateful translation of OpenAI chat-completion SSE chunks to Anthropic SSE. */
export class AnthropicStreamTranslator {
  private started = false;
  private ended = false;
  private nextBlockIndex = 0;
  private textBlockIndex: number | null = null;
  private toolBlocks = new Map<
    number,
    { blockIndex: number | null; started: boolean; id: string; name: string; pendingArgs: string }
  >();
  private openBlocks = new Set<number>();
  private finishReason: string | null = null;
  private usage: Record<string, any> | null = null;
  private model: string;

  constructor(private readonly fallbackModel: string) {
    this.model = fallbackModel;
  }

  private sse(event: string, payload: Record<string, any>): AnthropicSseEvent {
    return { event, data: JSON.stringify(payload) };
  }

  private ensureStart(): AnthropicSseEvent[] {
    if (this.started) return [];
    this.started = true;
    return [
      this.sse("message_start", {
        type: "message_start",
        message: {
          id: `msg_${crypto.randomUUID()}`,
          type: "message",
          role: "assistant",
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    ];
  }

  private startTextBlock(): AnthropicSseEvent[] {
    if (this.textBlockIndex !== null) return [];
    const index = this.nextBlockIndex++;
    this.textBlockIndex = index;
    this.openBlocks.add(index);
    return [
      this.sse("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      }),
    ];
  }

  private startToolBlock(toolIndex: number): AnthropicSseEvent[] {
    const state = this.toolBlocks.get(toolIndex);
    if (!state || state.started || !state.name) return [];
    state.blockIndex = this.nextBlockIndex++;
    state.started = true;
    this.openBlocks.add(state.blockIndex);
    return [
      this.sse("content_block_start", {
        type: "content_block_start",
        index: state.blockIndex,
        content_block: { type: "tool_use", id: state.id, name: state.name, input: {} },
      }),
    ];
  }

  /** Feed one OpenAI SSE JSON chunk; returns Anthropic SSE events to emit. */
  push(chunk: Record<string, any>): AnthropicSseEvent[] {
    if (!chunk || typeof chunk !== "object" || this.ended) return [];
    const out: AnthropicSseEvent[] = [];
    if (chunk.usage && typeof chunk.usage === "object") this.usage = chunk.usage;
    if (typeof chunk.model === "string" && chunk.model) this.model = chunk.model;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) return out;
    if (typeof choice.finish_reason === "string" && choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    const text = typeof delta.content === "string" ? delta.content : "";
    if (text) {
      out.push(...this.ensureStart(), ...this.startTextBlock());
      const index = this.textBlockIndex!;
      out.push(
        this.sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text },
        })
      );
    }
    if (Array.isArray(delta.tool_calls)) {
      out.push(...this.ensureStart());
      for (const tc of delta.tool_calls) {
        const toolIndex = typeof tc?.index === "number" ? tc.index : 0;
        const fn = tc?.function || {};
        const name = typeof fn.name === "string" ? fn.name : "";
        const args = typeof fn.arguments === "string" ? fn.arguments : "";
        let state = this.toolBlocks.get(toolIndex);
        if (!state) {
          state = {
            blockIndex: null,
            started: false,
            id: typeof tc?.id === "string" && tc.id ? tc.id : `toolu_${crypto.randomUUID()}`,
            name: "",
            pendingArgs: "",
          };
          this.toolBlocks.set(toolIndex, state);
        }
        if (typeof tc?.id === "string" && tc.id && state.id.startsWith("toolu_")) state.id = tc.id;
        if (!state.started && name) state.name += name;
        if (!state.started && args.length > 0) {
          out.push(...this.startToolBlock(toolIndex));
          state = this.toolBlocks.get(toolIndex)!;
        }
        if (!state.started) {
          state.pendingArgs += args;
          continue;
        }
        const argsToEmit = state.pendingArgs + args;
        state.pendingArgs = "";
        if (argsToEmit.length > 0) {
          out.push(
            this.sse("content_block_delta", {
              type: "content_block_delta",
              index: state.blockIndex!,
              delta: { type: "input_json_delta", partial_json: argsToEmit },
            })
          );
        }
      }
    }
    return out;
  }

  /** Emit final stop events once the upstream stream is finished. */
  finish(): AnthropicSseEvent[] {
    if (this.ended) return [];
    const out = this.ensureStart();
    this.ended = true;
    const pendingTools = [...this.toolBlocks.entries()]
      .filter(([, state]) => !state.started && state.name)
      .sort(([a], [b]) => a - b);
    for (const [toolIndex, state] of pendingTools) {
      out.push(...this.startToolBlock(toolIndex));
      if (state.pendingArgs) {
        out.push(
          this.sse("content_block_delta", {
            type: "content_block_delta",
            index: state.blockIndex!,
            delta: { type: "input_json_delta", partial_json: state.pendingArgs },
          })
        );
        state.pendingArgs = "";
      }
    }
    for (const index of [...this.openBlocks].sort((a, b) => a - b)) {
      out.push(this.sse("content_block_stop", { type: "content_block_stop", index }));
    }
    this.openBlocks.clear();
    const prompt = Number(this.usage?.prompt_tokens ?? this.usage?.input_tokens ?? 0) || 0;
    const completion = Number(this.usage?.completion_tokens ?? this.usage?.output_tokens ?? 0) || 0;
    const cached = Number(this.usage?.prompt_tokens_details?.cached_tokens ?? this.usage?.cached_tokens ?? 0) || 0;
    out.push(
      this.sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: anthropicStopReason(this.finishReason), stop_sequence: null },
        usage: {
          input_tokens: prompt,
          output_tokens: completion,
          cache_read_input_tokens: cached,
          cache_creation_input_tokens: 0,
        },
      })
    );
    out.push(this.sse("message_stop", { type: "message_stop" }));
    return out;
  }
}

export function anthropicErrorBody(status: number, message: string): Record<string, any> {
  let type = "api_error";
  if (status === 400 || status === 422) type = "invalid_request_error";
  else if (status === 401) type = "authentication_error";
  else if (status === 403) type = "permission_error";
  else if (status === 404) type = "not_found_error";
  else if (status === 413) type = "request_too_large";
  else if (status === 429) type = "rate_limit_error";
  else if (status === 529 || status === 503) type = "overloaded_error";
  return { type: "error", error: { type, message } };
}
