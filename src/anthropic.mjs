// Anthropic Messages 协议出口（契约：relay/PLAN.md 6.6）。
// 把 Anthropic 请求转成 OpenAI chat/completions 发给网关，再把网关的 JSON / SSE
// 响应转回 Anthropic 格式（含流式事件序列）。只依赖传入的 config / platform / upstream。
import { randomUUID } from "node:crypto";

const SIGNATURE = "eureka-relay";
const DEFAULT_MAX_TOKENS = 4096;
const MAX_ERROR_CHARS = 500;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

const STOP_REASONS = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "refusal",
};

const ERROR_TYPES = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  429: "rate_limit_error",
};

const isObject = (v) => v !== null && typeof v === "object";

function toCount(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function errorBody(type, message) {
  return { type: "error", error: { type, message } };
}

function errorType(status) {
  return Object.hasOwn(ERROR_TYPES, status) ? ERROR_TYPES[status] : "api_error";
}

function mapStopReason(reason) {
  return typeof reason === "string" && Object.hasOwn(STOP_REASONS, reason) ? STOP_REASONS[reason] : "end_turn";
}

function sendJson(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

// ---------- 模型解析（永不 404） ----------

// 返回 { code, model }；model 是目录里的条目（拿不到时为 undefined，此时不做 max_tokens 截断）。
// 目录为空时返回 null。
function resolveModel(body, config, platform) {
  const catalog = Array.isArray(platform.models()) ? platform.models() : [];
  if (catalog.length === 0) return null;

  const find = (name) =>
    catalog.find((m) => isObject(m) && typeof m.code === "string" && m.code.toLowerCase() === name.toLowerCase());

  const requested = typeof body.model === "string" ? body.model : "";
  const exact = requested ? find(requested) : undefined;
  if (exact) return { code: exact.code, model: exact };

  const configured = /haiku/i.test(requested)
    ? [config.anthropicSmallModel, config.defaultModel]
    : [config.anthropicModel, config.defaultModel];
  for (const name of configured) {
    if (typeof name === "string" && name !== "") {
      const found = find(name);
      return { code: found ? found.code : name, model: found };
    }
  }

  const fallback = platform.defaultModel() ?? catalog[0];
  return { code: fallback.code, model: fallback };
}

// ---------- 请求转换：Anthropic → OpenAI ----------

// 把字符串或文本块数组拼成一段文字；非文本块忽略。
function joinText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function systemMessages(system) {
  const text = joinText(system);
  return text ? [{ role: "system", content: text }] : [];
}

function imagePart(source) {
  if (!isObject(source)) return null;
  if (source.type === "base64") {
    if (typeof source.media_type !== "string" || typeof source.data !== "string") return null;
    return { type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  }
  if (source.type === "url" && typeof source.url === "string") {
    return { type: "image_url", image_url: { url: source.url } };
  }
  return null;
}

function stringifyToolInput(input) {
  if (typeof input === "string") return input;
  return JSON.stringify(input ?? {}) ?? "{}";
}

function convertMessages(messages) {
  const out = [];
  for (const msg of messages) {
    if (!isObject(msg)) continue;
    const role = typeof msg.role === "string" ? msg.role : "user";
    const content = msg.content;
    if (typeof content === "string") {
      out.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const isAssistant = role === "assistant";
    const texts = [];
    const parts = [];
    let hasImage = false;
    const toolCalls = [];
    const toolMessages = [];

    for (const block of content) {
      if (!isObject(block)) continue;
      switch (block.type) {
        case "text":
          if (typeof block.text === "string" && block.text.length > 0) {
            texts.push(block.text);
            if (!isAssistant) parts.push({ type: "text", text: block.text });
          }
          break;
        case "image": {
          const part = isAssistant ? null : imagePart(block.source);
          if (part) {
            parts.push(part);
            hasImage = true;
          }
          break;
        }
        case "tool_use":
          if (isAssistant && typeof block.name === "string" && block.name.length > 0) {
            toolCalls.push({
              id: typeof block.id === "string" && block.id ? block.id : `toolu_${randomUUID()}`,
              type: "function",
              function: { name: block.name, arguments: stringifyToolInput(block.input) },
            });
          }
          break;
        case "tool_result":
          if (!isAssistant) {
            toolMessages.push({
              role: "tool",
              tool_call_id: typeof block.tool_use_id === "string" ? block.tool_use_id : "",
              content: joinText(block.content),
            });
          }
          break;
        default:
          // thinking / redacted_thinking / 未知块：丢弃
          break;
      }
    }

    // tool 消息要紧跟在带 tool_calls 的 assistant 消息后面，所以先放。
    out.push(...toolMessages);
    if (isAssistant) {
      if (texts.length === 0 && toolCalls.length === 0) continue;
      const message = { role, content: texts.join("\n") };
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      out.push(message);
    } else if (hasImage) {
      out.push({ role, content: parts });
    } else if (texts.length > 0) {
      // 纯文本压成字符串：这是已验证过的上游形态，只有带图片才需要 parts 数组。
      out.push({ role, content: texts.join("\n") });
    }
  }
  return out;
}

function convertTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const tool of tools) {
    if (!isObject(tool)) continue;
    if (typeof tool.name !== "string" || tool.name === "") continue;
    if (!isObject(tool.input_schema)) continue; // 没有 input_schema 的服务端工具丢弃
    out.push({
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: tool.input_schema,
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

function convertToolChoice(choice) {
  if (!isObject(choice)) return undefined;
  switch (choice.type) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "tool":
      return typeof choice.name === "string" && choice.name
        ? { type: "function", function: { name: choice.name } }
        : undefined;
    case "none":
      return "none";
    default:
      return undefined;
  }
}

function buildOpenAiRequest(body, resolved) {
  const oai = {
    model: resolved.code,
    messages: [...systemMessages(body.system), ...convertMessages(body.messages)],
  };

  let maxTokens =
    Number.isFinite(body.max_tokens) && body.max_tokens > 0 ? Math.floor(body.max_tokens) : DEFAULT_MAX_TOKENS;
  const cap = resolved.model?.maxOutputTokens;
  if (Number.isFinite(cap) && cap > 0 && maxTokens > cap) maxTokens = cap;
  oai.max_tokens = maxTokens;

  if (typeof body.temperature === "number") oai.temperature = body.temperature;
  if (typeof body.top_p === "number") oai.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) oai.stop = body.stop_sequences;

  const tools = convertTools(body.tools);
  if (tools) {
    oai.tools = tools;
    const toolChoice = convertToolChoice(body.tool_choice);
    if (toolChoice !== undefined) oai.tool_choice = toolChoice;
  }

  const thinking = body.thinking;
  if (isObject(thinking)) {
    if (thinking.type === "enabled") {
      oai.reasoning_effort = "high";
    } else if (thinking.type === "disabled" && resolved.code.toLowerCase().startsWith("deepseek")) {
      oai.thinking = { type: "disabled" };
    }
  }

  if (body.stream) {
    oai.stream = true;
    oai.stream_options = { ...(isObject(body.stream_options) ? body.stream_options : {}), include_usage: true };
  }

  return oai;
}

// 输入 token 估算：实际发给上游的文本字符数 / 3，向上取整。
function estimateInputTokens(oai) {
  let chars = 0;
  for (const message of oai.messages) {
    if (typeof message.content === "string") {
      chars += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
      }
    }
    for (const call of message.tool_calls ?? []) {
      chars += call.function.name.length + call.function.arguments.length;
    }
  }
  for (const tool of oai.tools ?? []) {
    chars += tool.function.name.length + tool.function.description.length;
    chars += JSON.stringify(tool.function.parameters).length;
  }
  return Math.ceil(chars / 3);
}

// ---------- 非流式响应：OpenAI → Anthropic ----------

function parseToolInput(args) {
  if (isObject(args)) return args;
  if (typeof args !== "string") return {};
  try {
    const parsed = JSON.parse(args);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function fromOpenAiResponse(json, { id, model, thinking }) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined;
  const message = isObject(choice?.message) ? choice.message : {};
  const content = [];

  const reasoning = message.reasoning_content ?? message.reasoning;
  if (thinking && typeof reasoning === "string" && reasoning.length > 0) {
    content.push({ type: "thinking", thinking: reasoning, signature: SIGNATURE });
  }
  if (typeof message.content === "string" && message.content.length > 0) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const fn = isObject(call?.function) ? call.function : {};
    content.push({
      type: "tool_use",
      id: typeof call?.id === "string" && call.id ? call.id : `toolu_${randomUUID()}`,
      name: typeof fn.name === "string" ? fn.name : "",
      input: parseToolInput(fn.arguments),
    });
  }

  const usage = isObject(json?.usage) ? json.usage : {};
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: mapStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: toCount(usage.prompt_tokens),
      output_tokens: toCount(usage.completion_tokens),
      cache_read_input_tokens: toCount(usage.prompt_tokens_details?.cached_tokens),
      cache_creation_input_tokens: 0,
    },
  };
}

// ---------- 流式响应：上游 SSE → Anthropic SSE ----------

// 逐条读出上游 SSE 的 data 负载；[DONE]、注释行、空负载忽略。
async function readSseData(reader, onData) {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];

  const dispatch = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    const trimmed = payload.trim();
    if (trimmed === "" || trimmed === "[DONE]") return;
    onData(payload);
  };

  const handleLine = (raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return; // 注释 / 心跳
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1); // "data:" 后有无空格都要能解析
    if (field === "data") dataLines.push(value);
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer !== "") handleLine(buffer);
  dispatch();
}

function streamErrorText(error) {
  if (typeof error === "string") return error;
  const text = isObject(error) ? (error.message_zh ?? error.message ?? error.detail) : undefined;
  return typeof text === "string" && text ? text : "上游流返回了错误";
}

async function pipeAnthropicSse(res, response, { id, model, inputTokens, thinking, signal, onUsage }) {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const err = new Error("上游没有返回可读流");
    err.status = 502;
    throw err;
  }
  if (signal?.aborted) return; // 客户端已断开

  res.writeHead(200, SSE_HEADERS);
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send("message_start", {
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });

  let nextIndex = 0;
  let open = null; // 当前打开的块：{ kind, index, toolIndex }
  const toolBlocks = new Map(); // 上游 tool_calls 的 index -> 块索引
  let finishReason = null;
  let usage = null;

  const closeBlock = () => {
    if (!open) return;
    if (open.kind === "thinking") {
      send("content_block_delta", {
        type: "content_block_delta",
        index: open.index,
        delta: { type: "signature_delta", signature: SIGNATURE },
      });
    }
    send("content_block_stop", { type: "content_block_stop", index: open.index });
    open = null;
  };

  const openBlock = (kind, contentBlock, toolIndex) => {
    closeBlock(); // 打开新块之前先关闭上一个
    open = { kind, index: nextIndex, toolIndex };
    nextIndex += 1;
    send("content_block_start", { type: "content_block_start", index: open.index, content_block: contentBlock });
  };

  const handleChunk = (chunk) => {
    if (!isObject(chunk)) return;
    if (chunk.error) throw new Error(streamErrorText(chunk.error));

    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    const delta = isObject(choice?.delta) ? choice.delta : {};
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
    if (isObject(chunk.usage)) usage = chunk.usage;

    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (thinking && typeof reasoning === "string" && reasoning.length > 0) {
      if (open?.kind !== "thinking") openBlock("thinking", { type: "thinking", thinking: "" });
      send("content_block_delta", {
        type: "content_block_delta",
        index: open.index,
        delta: { type: "thinking_delta", thinking: reasoning },
      });
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (open?.kind !== "text") openBlock("text", { type: "text", text: "" });
      send("content_block_delta", {
        type: "content_block_delta",
        index: open.index,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    for (const [position, call] of (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).entries()) {
      if (!isObject(call)) continue;
      const fn = isObject(call.function) ? call.function : {};
      const toolIndex = Number.isInteger(call.index) ? call.index : position;
      if (!toolBlocks.has(toolIndex)) {
        openBlock(
          "tool_use",
          {
            type: "tool_use",
            id: typeof call.id === "string" && call.id ? call.id : `toolu_${randomUUID()}`,
            name: typeof fn.name === "string" ? fn.name : "",
            input: {},
          },
          toolIndex,
        );
        toolBlocks.set(toolIndex, open.index);
      }
      const args = fn.arguments;
      // 只有该工具块仍然开着时才发分片（Anthropic 协议里块不能重开）。
      if (typeof args === "string" && args.length > 0 && open?.kind === "tool_use" && open.toolIndex === toolIndex) {
        send("content_block_delta", {
          type: "content_block_delta",
          index: open.index,
          delta: { type: "input_json_delta", partial_json: args },
        });
      }
    }
  };

  const reader = body.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });

  try {
    await readSseData(reader, (payload) => {
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        throw new Error("上游流数据无法解析");
      }
      handleChunk(chunk);
    });
    if (signal?.aborted) return; // 客户端已断开，不再写任何东西

    closeBlock();
    const finalUsage = usage ?? {};
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: mapStopReason(finishReason), stop_sequence: null },
      usage: {
        input_tokens: usage ? toCount(finalUsage.prompt_tokens) : inputTokens,
        output_tokens: toCount(finalUsage.completion_tokens),
        cache_read_input_tokens: toCount(finalUsage.prompt_tokens_details?.cached_tokens),
      },
    });
    send("message_stop", { type: "message_stop" });
    res.end();
    onUsage?.(usage);
  } catch (err) {
    if (signal?.aborted) return;
    const message =
      typeof err?.message === "string" && err.message ? err.message.slice(0, MAX_ERROR_CHARS) : "上游流中断";
    send("error", { type: "error", error: { type: "api_error", message } });
    res.end();
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    reader.cancel().catch(() => {});
  }
}

// ---------- 错误 ----------

function isSessionExpired(err) {
  return err?.name === "SessionExpiredError" || err?.constructor?.name === "SessionExpiredError";
}

function hasHttpStatus(err) {
  return Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599;
}

// 上游模块按契约只返回 2xx；这里再兜一层非 2xx 的 Response。
async function errorFromResponse(response) {
  let text = "";
  try {
    text = (await response.text()).slice(0, 65536);
  } catch {
    // 读不到 body 就只用状态码
  }
  let message;
  try {
    const json = JSON.parse(text);
    message = json?.error?.message_zh ?? json?.error?.message ?? json?.error?.detail;
  } catch {
    // 不是 JSON：按原样文本处理
  }
  if (typeof message !== "string" || message === "") message = text.trim() || `上游返回 HTTP ${response.status}`;
  const err = new Error(message.slice(0, MAX_ERROR_CHARS));
  err.status = response.status;
  return err;
}

function sendUpstreamError(res, err, signal) {
  if (signal?.aborted) return; // 客户端已断开
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const expired = isSessionExpired(err);
  const status = expired ? 503 : hasHttpStatus(err) ? err.status : 502;
  let message = typeof err?.message === "string" && err.message ? err.message.slice(0, MAX_ERROR_CHARS) : "";
  if (message === "") message = "上游请求失败";
  else if (!expired && !hasHttpStatus(err)) message = `上游请求失败：${message}`;
  sendJson(res, status, errorBody(errorType(status), message));
}

// ---------- 路由 ----------

export function createAnthropicRoutes({ config, platform, upstream, usage } = {}) {
  if (!config || !platform || !upstream) {
    throw new TypeError("createAnthropicRoutes 需要 config、platform 和 upstream");
  }

  const handleMessages = async ({ res, body, signal }) => {
    if (!isObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
      sendJson(res, 400, errorBody("invalid_request_error", "messages 必须是非空数组"));
      return;
    }

    const resolved = resolveModel(body, config, platform);
    if (!resolved) {
      sendJson(res, 503, errorBody("api_error", "模型目录暂不可用"));
      return;
    }

    if (usage && config.limitEnforce && config.limitTokens !== null && config.limitTokens !== undefined) {
      const total = usage.summary().all;
      if (total.input + total.output >= config.limitTokens) {
        sendJson(res, 429, errorBody("rate_limit_error", `已达到中转站设定的额度上限（${config.limitTokens.toLocaleString("en-US")} tokens）。在控制台里提高额度或关闭拦截。`));
        return;
      }
    }

    const started = Date.now();
    const note = (raw, status = "ok") => {
      if (!usage) return;
      try {
        usage.record({ model: resolved.code, usage: raw, endpoint: "anthropic", stream: Boolean(body.stream), ms: Date.now() - started, status });
      } catch {
        // 统计失败不影响转发
      }
    };

    const oai = buildOpenAiRequest(body, resolved);
    const id = `msg_${randomUUID()}`;
    const echoModel = typeof body.model === "string" && body.model ? body.model : resolved.code;
    const thinking = Boolean(config.anthropicThinking);

    let response;
    try {
      response = await upstream.chatCompletions(oai, { signal });
      if (!isObject(response)) throw new Error("上游没有返回响应");
      if (response.ok === false) throw await errorFromResponse(response);
    } catch (err) {
      sendUpstreamError(res, err, signal);
      return;
    }

    if (oai.stream) {
      try {
        await pipeAnthropicSse(res, response, {
          id,
          model: echoModel,
          inputTokens: estimateInputTokens(oai),
          thinking,
          signal,
          onUsage: (raw) => note(raw, "ok"),
        });
      } catch (err) {
        note(null, "error");
        sendUpstreamError(res, err, signal);
      }
      return;
    }

    let json;
    try {
      json = await response.json();
    } catch {
      if (signal?.aborted) return;
      sendJson(res, 502, errorBody("api_error", "上游响应不是合法 JSON"));
      return;
    }
    note(json?.usage);
    sendJson(res, 200, fromOpenAiResponse(json, { id, model: echoModel, thinking }));
  };

  const handleCountTokens = async ({ res, body }) => {
    if (!isObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
      sendJson(res, 400, errorBody("invalid_request_error", "messages 必须是非空数组"));
      return;
    }
    const oai = buildOpenAiRequest(body, { code: "", model: undefined });
    sendJson(res, 200, { input_tokens: estimateInputTokens(oai) });
  };

  return [
    { method: "POST", path: "/v1/messages", handle: handleMessages },
    { method: "POST", path: "/v1/messages/count_tokens", handle: handleCountTokens },
  ];
}
