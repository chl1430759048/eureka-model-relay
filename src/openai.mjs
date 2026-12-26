// OpenAI 兼容出口：GET /v1/models、POST /v1/chat/completions。
// 只做模型解析和响应搬运，请求与响应的其余内容不增不减。
import { UpstreamError } from "./upstream.mjs";
import { normalizeUsage } from "./usage.mjs";

// 额度检查：超过设定额度且开启拦截时，直接拒绝，不向上游发请求。
function checkLimit(config, usage, res) {
  if (!usage || !config.limitEnforce || config.limitTokens === null || config.limitTokens === undefined) return false;
  const total = usage.summary().all;
  if (total.input + total.output < config.limitTokens) return false;
  sendJson(res, 429, {
    error: {
      message: `已达到中转站设定的额度上限（${config.limitTokens.toLocaleString("en-US")} tokens）。在控制台里提高额度或关闭拦截。`,
      type: "rate_limit_error",
      code: "relay_limit_exceeded",
    },
  });
  return true;
}

const JSON_HEADERS = { "Content-Type": "application/json" };
const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
};

function sendJson(res, status, payload) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(payload));
}

function httpStatus(value) {
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

// 上游错误按 OpenAI 错误格式返回；其余错误（换密钥失败、会话过期、网络故障）也在这里落成 JSON。
function toErrorResponse(err) {
  if (err instanceof UpstreamError) {
    const filtered = err.code === "MODEL_CONTENT_FILTERED";
    return {
      status: httpStatus(err.status) ?? 502,
      body: { error: { message: err.message, type: filtered ? "content_filter" : "api_error", code: err.code } },
    };
  }
  const status = httpStatus(err?.status) ?? (err?.name === "SessionExpiredError" ? 503 : 502);
  const message = typeof err?.message === "string" && err.message ? err.message : "upstream request failed";
  return { status, body: { error: { message, type: "api_error" } } };
}

function toModelEntry(model) {
  return {
    id: model.code,
    object: "model",
    created: 0,
    owned_by: "eureka",
    display_name: model.displayName,
    description: model.description,
    context_window: model.contextWindow,
    max_output_tokens: model.maxOutputTokens,
    input: model.input,
    thinking: model.thinking,
    reasoning_efforts: model.reasoningEfforts,
  };
}

function findModel(list, name) {
  const wanted = name.toLowerCase();
  return list.find((model) => typeof model?.code === "string" && model.code.toLowerCase() === wanted);
}

function cancelStream(response) {
  try {
    const pending = response.body?.cancel?.();
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {
    // 已被读者锁住或已关闭。
  }
}

export function createOpenAiRoutes({ config, platform, upstream, usage }) {
  // 目录优先现取（命中缓存时不发网络请求）；现取失败但手里有上一次成功的目录时，先用旧的。
  async function loadCatalog(signal) {
    try {
      return await platform.catalog({ signal });
    } catch (err) {
      const cached = platform.models();
      if (Array.isArray(cached) && cached.length > 0) return cached;
      throw err;
    }
  }

  // 返回 { code }；null 表示请求的模型不存在，undefined 表示没有可用的默认模型。
  function resolveModel(requested, list) {
    const missing =
      requested === undefined || requested === null || (typeof requested === "string" && requested.trim() === "");
    if (!missing) {
      const hit = findModel(list, String(requested).trim());
      return hit ? { code: hit.code } : null;
    }
    const configured = typeof config.defaultModel === "string" ? config.defaultModel.trim() : "";
    if (configured) {
      const hit = findModel(list, configured);
      return { code: hit ? hit.code : configured };
    }
    const fallback = platform.defaultModel();
    return typeof fallback?.code === "string" && fallback.code ? { code: fallback.code } : undefined;
  }

  async function listModels({ res, signal }) {
    let list;
    try {
      list = await loadCatalog(signal);
    } catch (err) {
      if (signal?.aborted) return res.destroy();
      const { status, body } = toErrorResponse(err);
      return sendJson(res, status, body);
    }
    if (signal?.aborted) return res.destroy();
    const data = (Array.isArray(list) ? list : []).map(toModelEntry);
    sendJson(res, 200, { object: "list", data });
  }

  async function chatCompletions({ res, body, signal }) {
    let model;
    try {
      const list = await loadCatalog(signal);
      if (signal?.aborted) return res.destroy();
      model = resolveModel(body?.model, list);
    } catch (err) {
      if (signal?.aborted) return res.destroy();
      const { status, body: payload } = toErrorResponse(err);
      return sendJson(res, status, payload);
    }
    if (model === null) {
      return sendJson(res, 404, {
        error: {
          message: `model '${String(body?.model)}' not found`,
          type: "invalid_request_error",
          code: "model_not_found",
        },
      });
    }
    if (model === undefined) {
      return sendJson(res, 503, { error: { message: "模型目录暂不可用", type: "api_error" } });
    }
    if (checkLimit(config, usage, res)) return;

    const started = Date.now();
    const note = (raw, status = "ok") => {
      if (!usage) return;
      try {
        usage.record({ model: model.code, usage: raw, endpoint: "openai", stream: Boolean(body?.stream), ms: Date.now() - started, status });
      } catch {
        // 统计失败不影响转发
      }
    };

    let response;
    try {
      response = await upstream.chatCompletions({ ...body, model: model.code }, { signal });
    } catch (err) {
      if (signal?.aborted) return res.destroy();
      const { status, body: payload } = toErrorResponse(err);
      return sendJson(res, status, payload);
    }
    if (signal?.aborted) {
      cancelStream(response);
      return res.destroy();
    }

    if (body?.stream) {
      const stream = response.body;
      if (!stream || typeof stream.getReader !== "function") {
        res.writeHead(response.status, SSE_HEADERS);
        return res.end();
      }
      const reader = stream.getReader();
      res.writeHead(response.status, SSE_HEADERS);
      res.flushHeaders?.();
      // 客户端断开：取消网关流，pending 的 read() 随即结束。
      const onAbort = () => {
        reader.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      // 流式：边转发边从 data: 事件里取用量，不改变转发内容。
      let buffer = "";
      const decoder = new TextDecoder();
      let lastUsage = null;
      const scan = (text) => {
        buffer += text;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const chunk = JSON.parse(payload);
            if (chunk?.usage) lastUsage = chunk.usage;
          } catch {
            // 不是 JSON 的事件忽略
          }
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || signal?.aborted) break;
          scan(decoder.decode(value, { stream: true }));
          res.write(value);
        }
      } catch {
        // 响应头已发出，上游中途出错只能断连。
        signal?.removeEventListener("abort", onAbort);
        note(lastUsage, "error");
        return res.destroy();
      }
      signal?.removeEventListener("abort", onAbort);
      note(lastUsage, signal?.aborted ? "aborted" : "ok");
      return signal?.aborted ? res.destroy() : res.end();
    }

    let text;
    try {
      text = await response.text();
    } catch (err) {
      if (signal?.aborted) return res.destroy();
      const { status, body: payload } = toErrorResponse(err);
      return sendJson(res, status, payload);
    }
    if (signal?.aborted) return res.destroy();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return sendJson(res, 502, { error: { message: "upstream returned invalid JSON", type: "api_error" } });
    }
    note(parsed?.usage);
    res.writeHead(response.status, JSON_HEADERS);
    res.end(text);
  }

  return [
    { method: "GET", path: "/v1/models", handle: listModels },
    { method: "POST", path: "/v1/chat/completions", handle: chatCompletions },
  ];
}
