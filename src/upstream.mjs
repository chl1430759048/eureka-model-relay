// MoPass 网关出口：每次请求现换临时密钥，请求体原样转发，把网关的 Response 原样交回调用方。
import { randomUUID } from "node:crypto";

export class UpstreamError extends Error {
  constructor(status, message, { code } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.code = code;
  }
}

const RETRYABLE = new Set([429, 502, 503, 504]);
const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  const done = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
  const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
  const timer = setTimeout(done, ms);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
});

function isRetryable(error) {
  return [401, 418, ...RETRYABLE].includes(error?.status) ||
    ["UPSTREAM_TIMEOUT", "UPSTREAM_UNREACHABLE", "PLATFORM_TIMEOUT", "PLATFORM_UNREACHABLE"].includes(error?.code);
}

const ERROR_BODY_LIMIT = 64 * 1024; // 非 2xx 时最多读这么多字节
const SNIPPET_LENGTH = 200; // 取不到结构化 message 时保留的文本片段长度

function abortError(signal) {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new DOMException("The operation was aborted", "AbortError");
}

function redact(text, token) {
  return token ? text.split(token).join("[REDACTED]") : text;
}

// fetchImpl 抛出的错误也可能带上网关回显的密钥，就地脱敏。
function scrubError(err, token) {
  if (!token || !(err instanceof Error)) return err;
  if (typeof err.message === "string") err.message = redact(err.message, token);
  if (typeof err.stack === "string") err.stack = redact(err.stack, token);
  return err;
}

function cancelBody(response, reason) {
  try {
    const pending = response.body?.cancel?.(reason);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {
    // 流已出错、已关闭或被读者锁住：无事可做。
  }
}

async function readErrorBody(response, limit) {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = typeof response.text === "function" ? await response.text() : "";
    return text.slice(0, limit);
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // 错误体读不全不影响报错，用已有的部分。
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

function errorMessage(status, text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const error = parsed?.error;
  if (error && typeof error === "object") {
    for (const key of ["message_zh", "message", "detail"]) {
      if (typeof error[key] === "string" && error[key].length > 0) return error[key];
    }
  }
  return text.trim().slice(0, SNIPPET_LENGTH) || `HTTP ${status}`;
}

export function createUpstream({ baseUrl, platform, fetchImpl = fetch, sleep = defaultSleep } = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`;
  const origin = new URL(url).origin;

  async function send(body, signal, refresh) {
    // 超时只覆盖响应头建立前；一旦拿到 2xx，长流不再被本计时器截断。
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(new Error("响应头超时")), 30000);
    const combined = signal ?? own.signal;
    let token;
    try {
      token = await platform.ephemeralToken({ signal: combined, refresh });
      if (typeof token !== "string" || token.length === 0) throw new UpstreamError(502, "网关临时密钥获取失败");
      if (combined.aborted) throw abortError(combined);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: body?.stream ? "text/event-stream" : "application/json",
          "x-request-id": randomUUID(),
        },
        body: JSON.stringify(body), redirect: "error", credentials: "omit", signal: signal ?? combined,
      });
      const text = response.ok ? "" : await readErrorBody(response, ERROR_BODY_LIMIT).catch(() => "");
      const code = [401, 418].includes(response.status) ? "EPHEMERAL_TOKEN_REJECTED" :
        response.status === 403 && /guardrail forbidden/i.test(text) ? "MODEL_CONTENT_FILTERED" : undefined;
      if (!response.ok) throw new UpstreamError(response.status, redact(errorMessage(response.status, text), token), { code });
      return { token, response, text, code };
    } catch (err) {
      scrubError(err, token);
      if (signal?.aborted) throw err;
      if (own.signal.aborted) throw new UpstreamError(504, "MoPass 网关或临时密钥请求超时", { code: "UPSTREAM_TIMEOUT" });
      if (err instanceof UpstreamError || err?.name === "SessionExpiredError" || err?.name === "PlatformError") throw err;
      const error = new UpstreamError(502, `无法连接 MoPass 网关（${err?.cause?.code ?? err?.code ?? "NETWORK_ERROR"}）`, { code: "UPSTREAM_UNREACHABLE" });
      error.message = redact(error.message, token);
      error.stack = redact(error.stack, token);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // 仅在收到任何响应字节之前重试；流一旦开始绝不自动重放，避免重复内容或工具调用。
  async function attempt(body, signal) {
    let lastError;
    let authRetried = false;
    for (let index = 0; index < 3; index++) {
      const authRetry = !authRetried && lastError?.code === "EPHEMERAL_TOKEN_REJECTED";
      if (authRetry) authRetried = true;
      try {
        return await send(body, signal, authRetry);
      } catch (err) {
        lastError = err;
        if (signal?.aborted || index === 2 || !isRetryable(err)) throw err;
        await sleep(300 * (index + 1), signal);
      }
    }
    throw lastError;
  }

  function chatCompletions(body, { signal } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let response = null;

      // 中止时：取消网关流；请求还没返回就抛中止错误。
      const onAbort = () => {
        const err = abortError(signal);
        if (response) cancelBody(response, err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      const detach = () => signal?.removeEventListener("abort", onAbort);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      attempt(body, signal).then(
        ({ token, response: res, text, code }) => {
          if (settled) {
            // 请求在途时已中止：迟到的响应直接丢弃。
            cancelBody(res, abortError(signal));
            return;
          }
          response = res;
          if (!res.ok) {
            detach();
            reject(new UpstreamError(res.status, redact(errorMessage(res.status, text), token), { code }));
            return;
          }
          // 监听器留着：响应交出后若客户端断开，仍由这里取消网关流。
          settled = true;
          resolve(res);
        },
        (err) => {
          detach();
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      );
    });
  }

  async function checkCredential() {
    try {
      await platform.ephemeralToken({ timeoutMs: 5000 });
      return { ok: true, stage: 'credential', session: 'ok', credential: 'ok', ephemeral: 'ok' };
    } catch (error) {
      return {
        ok: false, stage: 'credential', session: error?.name === 'SessionExpiredError' ? 'expired' : 'unknown',
        credential: 'error', ephemeral: 'error', upstream: 'unchecked', message: error?.message ?? '临时密钥不可用',
      };
    }
  }

  async function check() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchImpl(origin, { redirect: "error", signal: controller.signal });
      cancelBody(response);
      return { ok: true, stage: 'upstream', upstream: 'reachable', httpStatus: response.status };
    } catch (error) {
      return { ok: false, stage: 'upstream', upstream: 'unreachable', message: `MoPass 连接失败（${error?.cause?.code ?? error?.code ?? error?.name ?? "NETWORK_ERROR"}）` };
    } finally {
      clearTimeout(timeout);
    }
  }

  return { chatCompletions, checkCredential, check };
}
