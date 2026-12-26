// 本地 HTTP 服务：路由分派、本地 key 鉴权、读 body、JSON 解析、客户端断开检测、每请求一行日志。
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const BODY_LOG_LIMIT = 8 * 1024; // logBodies 打开时每条请求体最多记这么多字符

class BodyTooLargeError extends Error {}
class ClientGoneError extends Error {}

function digest(text) {
  return createHash("sha256").update(text, "utf8").digest();
}

function headerValue(value) {
  return typeof value === "string" ? value.trim() : null;
}

function bearerKey(value) {
  const text = headerValue(value);
  const match = text && /^Bearer[ \t]+(.+)$/i.exec(text);
  return match ? match[1].trim() : null;
}

function sendJson(res, status, payload, headers) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

function readRequestBody(req, maxBytes) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(new BodyTooLargeError());
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let finished = false;
    const settle = (err, text) => {
      if (finished) return;
      finished = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onGone);
      req.removeListener("aborted", onGone);
      req.removeListener("close", onClose);
      if (err) reject(err);
      else resolve(text);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) return settle(new BodyTooLargeError());
      chunks.push(chunk);
    };
    const onEnd = () => settle(null, Buffer.concat(chunks).toString("utf8"));
    const onGone = () => settle(new ClientGoneError());
    const onClose = () => {
      if (!req.complete) settle(new ClientGoneError());
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onGone);
    req.on("aborted", onGone);
    req.on("close", onClose);
  });
}

// 超限后不再缓冲，剩余数据直接丢弃；响应刷出后销毁连接。
function rejectTooLarge(req, res) {
  req.resume();
  res.writeHead(413, { "Content-Type": "application/json", "Connection": "close" });
  res.end(JSON.stringify({ error: { message: "request body too large", type: "invalid_request_error" } }), () => {
    const socket = req.socket;
    if (socket && !socket.destroyed) socket.destroySoon();
  });
}

export function createRelayServer({ config, routes, log }) {
  if (!Array.isArray(routes)) throw new TypeError("routes must be an array");
  const routeTable = new Map();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (!routeTable.has(key)) routeTable.set(key, route); // 重复注册时先到先得
  }

  const write = typeof log === "function" ? log : (line) => process.stdout.write(`${line}\n`);
  const emit = (line) => {
    try {
      write(line);
    } catch {
      // 日志写不出去不应该拖垮请求。
    }
  };
  if (config?.logBodies) {
    emit("WARNING: logBodies 已开启，请求体会写入日志，其中可能包含敏感内容");
  }

  const maxBodyBytes =
    Number.isFinite(config?.maxBodyBytes) && config.maxBodyBytes > 0 ? config.maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
  // 没有配置 key 时任何请求都过不了鉴权。
  const keyDigest = typeof config?.key === "string" && config.key.length > 0 ? digest(config.key) : null;

  function authorized(req) {
    if (!keyDigest) return false;
    const headers = req.headers;
    const candidates = [
      bearerKey(headers.authorization),
      headerValue(headers["x-api-key"]),
      headerValue(headers["x-goog-api-key"]),
    ];
    return candidates.some(
      (candidate) => candidate !== null && candidate.length > 0 && timingSafeEqual(digest(candidate), keyDigest),
    );
  }

  async function handleRequest(req, res) {
    const started = performance.now();
    const controller = new AbortController();
    // 套接字出错不应变成未捕获异常。
    req.on("error", () => {});
    res.on("error", () => {});

    let url = null;
    let pathname = "";
    try {
      url = new URL(req.url, "http://localhost");
      pathname = url.pathname;
    } catch {
      pathname = String(req.url ?? "").split("?")[0];
    }

    // 响应没写完就关连接：客户端已断开。
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    let requestBody;
    let logged = false;
    const writeLog = () => {
      if (logged) return;
      logged = true;
      res.removeListener("finish", writeLog);
      res.removeListener("close", writeLog);
      const status = res.headersSent ? res.statusCode : controller.signal.aborted ? 499 : res.statusCode;
      // 只记路径，不记查询串（里面可能带 key）。
      let line = `${req.method} ${pathname} ${status} ${Math.round(performance.now() - started)}ms`;
      if (config?.logBodies && requestBody !== undefined) {
        let text;
        try {
          text = JSON.stringify(requestBody);
        } catch {
          text = "[unserializable]";
        }
        line += ` body=${text.length > BODY_LOG_LIMIT ? `${text.slice(0, BODY_LOG_LIMIT)}…[truncated]` : text}`;
      }
      emit(line);
    };
    res.on("finish", writeLog);
    res.on("close", writeLog);

    try {
      if (!url) {
        return sendJson(res, 400, { error: { message: "bad request", type: "invalid_request_error" } });
      }
      const route = routeTable.get(`${req.method} ${pathname}`);
      // 先鉴权再谈路由是否存在：未知路径同样要 key。
      if (!route?.public && !authorized(req)) {
        return sendJson(res, 401, { error: { message: "unauthorized", type: "authentication_error" } });
      }
      if (!route) {
        return sendJson(res, 404, {
          error: { message: "not found", type: "invalid_request_error", code: "not_found" },
        });
      }

      let body;
      if (req.method === "POST") {
        const text = await readRequestBody(req, maxBodyBytes);
        try {
          body = JSON.parse(text);
        } catch {
          return sendJson(res, 400, { error: { message: "invalid JSON body", type: "invalid_request_error" } });
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, {
            error: { message: "request body must be a JSON object", type: "invalid_request_error" },
          });
        }
        requestBody = body;
      }

      await route.handle({ req, res, url, body, signal: controller.signal });
    } catch (err) {
      if (err instanceof BodyTooLargeError) return rejectTooLarge(req, res);
      if (err instanceof ClientGoneError) return;
      if (res.headersSent) {
        // 响应头已发出，只能断连；已经正常结束的不动。
        if (!res.writableEnded) res.destroy();
        return;
      }
      sendJson(res, 500, { error: { message: "internal server error", type: "api_error" } });
    }
  }

  return http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {});
  });
}
