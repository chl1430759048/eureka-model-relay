// Local web console for the relay: start/stop it and view status, key, models and recent requests.
// Usage: node console.mjs [--no-open]
import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./src/config.mjs";
import { exitWhenParentGone } from "./src/parent-watch.mjs";
import { createUsage } from "./src/usage.mjs";
import { createPersistentLog } from "./src/log.mjs";

const DEFAULT_PORT = 8788;
const MAX_LINES = 300;
const EDITABLE = ["port", "defaultModel", "anthropicModel", "anthropicSmallModel", "anthropicThinking", "limitTokens", "limitEnforce"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sameToken = (a, b) => {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new HttpError(413, "请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求体不是合法的 JSON");
  }
}

function openBrowser(url) {
  const [command, args] = process.platform === "win32"
    ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  execFile(command, args, { windowsHide: true }, () => {});
}

export function createConsole({
  baseDir,
  relayEntry,
  env = process.env,
  token = randomBytes(24).toString("hex"),
  html,
  persistentLog = createPersistentLog(join(baseDir, "logs", "relay.log")),
  autoStart = false,
  watchdogIntervalMs = 10000,
  startupGraceMs = 15000,
  stopTimeoutMs = 3000,
  restartDelays = [1000, 2000, 5000, 10000, 30000, 60000],
  spawnProcess = spawn,
  probeAddress = null,
}) {
  let child = null;
  let childStartedAt = 0;
  let startPromise = null;
  let termination = null;
  let logs = [];
  let requests = [];
  let usage = null;
  let usageAt = 0;
  let usageCfg = "";
  let closing = false;
  let manualStop = !autoStart;
  let restartTimer = null;
  let retryAt = 0;
  let failures = 0;
  let watchdogTimer = null;
  let watchdogBusy = false;
  let watchdogFailures = 0;
  let blockedReason = null;
  let lastProbe = { at: null, result: null };
  let lastAuthProbe = { at: 0, result: null };
  let lastUpstreamProbe = { at: 0, result: null };
  const diagnosticsEnabled = env.RELAY_DIAGNOSTICS === "1";

  const config = () => loadConfig({}, { baseDir, env });

  const pushLog = (line) => {
    logs.push(line);
    if (logs.length > MAX_LINES) logs.splice(0, logs.length - MAX_LINES);
  };
  const pushRequest = (line) => {
    const match = /^(GET|POST|PUT|DELETE) (\S+) (\d{3}) (\d+)ms$/.exec(line);
    if (!match) return;
    requests.push({ at: new Date().toISOString(), method: match[1], path: match[2], status: Number(match[3]), ms: Number(match[4]) });
    if (requests.length > MAX_LINES) requests.splice(0, requests.length - MAX_LINES);
  };
  const attach = (stream) => {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      for (let index; (index = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line) {
          persistentLog.child("relay")(line);
          // 健康轮询保留给真实运维事件，不再占满内存日志。
          if (/^GET \/health(?: |\/)/.test(line)) return;
          pushLog(line);
          pushRequest(line);
        }
      }
    });
  };

  async function probeJson(address, path = "/health") {
    try {
      const res = await fetch(`${address}${path}`, { signal: AbortSignal.timeout(2000) });
      return await res.json();
    } catch {
      return null;
    }
  }

  const checkAddress = probeAddress ?? probeJson;

  async function diagnostics(address, health) {
    if (!health?.ok || !diagnosticsEnabled) return { auth: null, upstream: null };
    const now = Date.now();
    if (now - lastAuthProbe.at >= 60000) {
      lastAuthProbe = { at: now, result: await checkAddress(address, "/health/auth") };
    }
    if (now - lastUpstreamProbe.at >= 60000) {
      lastUpstreamProbe = { at: now, result: await checkAddress(address, "/health/upstream") };
    }
    return { auth: lastAuthProbe.result, upstream: lastUpstreamProbe.result };
  }

  async function snapshot() {
    let cfg;
    try {
      cfg = config();
    } catch (error) {
      return {
        configError: error.message,
        relay: { running: false, owned: false, pid: null, address: null, health: null },
        key: null, endpoints: null, models: [], requests: [], logs: [], config: null,
        watchdog: watchdogStatus(),
      };
    }
    // 用量统计每 2 秒读一次文件，配置或价目表变了就重建。
    const cfgKey = `${cfg.limitTokens}|${cfg.limitEnforce}`;
    if (!usage || usageCfg !== cfgKey || Date.now() - usageAt > 2000) {
      let prices = {};
      try {
        prices = JSON.parse(readFileSync(join(baseDir, "prices.json"), "utf8"));
      } catch {
        // 没有价目表就只统计 token
      }
      usage = createUsage({ baseDir, prices, limit: cfg.limitTokens, enforce: cfg.limitEnforce });
      usageCfg = cfgKey;
      usageAt = Date.now();
    }
    const usageSummary = usage.summary();
    const address = `http://${cfg.host}:${cfg.port}`;
    const health = await checkAddress(address);
    let models = [];
    if (health?.ok) {
      try {
        const res = await fetch(`${address}/v1/models`, {
          headers: { Authorization: `Bearer ${cfg.key}` },
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) models = (await res.json()).data ?? [];
      } catch {
        // leave the list empty; the next poll retries
      }
    }
    return {
      relay: { running: child !== null || health !== null, owned: child !== null, pid: child?.pid ?? null, address, health },
      diagnostics: await diagnostics(address, health),
      watchdog: watchdogStatus(),
      key: cfg.key,
      endpoints: { openai: `${address}/v1`, anthropic: address },
      models,
      requests: requests.slice(-100),
      logs: logs.slice(-100),
      usage: usageSummary,
      config: {
        port: cfg.port,
        defaultModel: cfg.defaultModel,
        anthropicModel: cfg.anthropicModel,
        anthropicSmallModel: cfg.anthropicSmallModel,
        anthropicThinking: cfg.anthropicThinking,
        limitTokens: cfg.limitTokens,
        limitEnforce: cfg.limitEnforce,
      },
    };
  }

  function watchdogStatus() {
    return {
      enabled: !manualStop && !closing && !blockedReason, desired: manualStop || closing ? "stopped" : "running",
      state: blockedReason ? "blocked" : child ? "running" : restartTimer ? "backoff" : manualStop ? "stopped" : "waiting",
      blockedReason,
      failures, watchdogFailures, retryAt: retryAt || null, lastProbe,
    };
  }

  function scheduleRestart(reason) {
    if (closing || manualStop || child || restartTimer) return;
    failures++;
    const delay = restartDelays[Math.min(failures - 1, restartDelays.length - 1)];
    retryAt = Date.now() + delay;
    persistentLog.warn(`中转站异常退出，${delay / 1000} 秒后自动拉起：${reason}`);
    pushLog(`[console] ${delay / 1000} 秒后自动拉起（第 ${failures} 次失败）`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      retryAt = 0;
      start(false).catch((error) => {
        persistentLog.error(`自动拉起失败：${error.message}`);
        scheduleRestart(error.message);
      });
    }, delay);
    restartTimer.unref();
  }

  async function start(manual = true) {
    if (manual) {
      manualStop = false;
      blockedReason = null;
    }
    if (startPromise) return startPromise;
    const operation = startProcess(manual);
    startPromise = operation;
    try {
      await operation;
    } finally {
      if (startPromise === operation) startPromise = null;
    }
  }

  async function startProcess(manual = true) {
    if (child) return;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; retryAt = 0; }
    if (closing || (!manual && blockedReason)) return;
    let cfg;
    try {
      cfg = config();
    } catch (error) {
      // 配置必须人工修复，不做无意义的重启循环。
      failures++;
      blockedReason = error.message;
      persistentLog.error(`配置错误，暂停自动拉起：${error.message}`);
      throw error;
    }
    if (await checkAddress(`http://${cfg.host}:${cfg.port}`)) {
      blockedReason = "端口上已有外部中转站，控制台不接管也不重启它";
      throw new HttpError(409, "这个端口上已经有中转站在运行，但不是控制台启动的，控制台不能接管它。");
    }
    if (closing || manualStop) return;
    const proc = spawnProcess(process.execPath, [relayEntry], {
      cwd: baseDir,
      env: { ...env, RELAY_PARENT_PID: String(process.pid) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child = proc;
    childStartedAt = Date.now();
    watchdogFailures = 0;
    let childError = null;
    attach(proc.stdout);
    attach(proc.stderr);
    proc.on("exit", (code, signal) => {
      if (child !== proc) return;
      child = null;
      childStartedAt = 0;
      if (termination?.timer) clearTimeout(termination.timer);
      termination = null;
      const detail = `中转站已退出（code=${code}${signal ? `, signal=${signal}` : ""}）`;
      pushLog(`[console] ${detail}`);
      if (closing || manualStop) {
        persistentLog.info(`主动停止：${detail}`);
        failures = 0;
      } else scheduleRestart(detail);
    });
    proc.on("error", (error) => {
      if (child !== proc) return;
      childError = error;
      pushLog(`[console] 子进程错误：${error.message}`);
      persistentLog.error(`中转站子进程错误：${error.message}`);
    });
    proc.on("close", (code, signal) => {
      // A spawn failure emits error + close without exit. Keep ownership until close
      // so kill errors on a still-running process cannot create a false orphan.
      if (child !== proc) return;
      child = null;
      childStartedAt = 0;
      if (termination?.timer) clearTimeout(termination.timer);
      termination = null;
      const detail = childError
        ? `中转站启动失败：${childError.message}`
        : `中转站进程已关闭（code=${code}${signal ? `, signal=${signal}` : ""}）`;
      pushLog(`[console] ${detail}`);
      if (closing || manualStop) {
        persistentLog.info(`主动停止：${detail}`);
        failures = 0;
      } else scheduleRestart(detail);
    });
  }

  async function watchdog() {
    if (watchdogBusy || closing) return;
    watchdogBusy = true;
    try {
      if (!child && !manualStop && !restartTimer && !blockedReason) await start(false);
      if (!child) return;
      const cfg = config();
      const checkedChild = child;
      const result = await checkAddress(`http://${cfg.host}:${cfg.port}`);
      lastProbe = { at: new Date().toISOString(), result };
      if (manualStop || closing || child !== checkedChild) return;
      // 503 是上游/鉴权异常，不是进程卡死：不重启，只在诊断里报警。
      if (result) {
        watchdogFailures = 0;
        if (result.ok) failures = 0;
      } else {
        if (Date.now() - childStartedAt < startupGraceMs) return;
        watchdogFailures++;
        persistentLog.warn(`本地监听探测失败（连续 ${watchdogFailures} 次）`);
        if (watchdogFailures >= 3) {
          const stuck = child;
          if (!termination) {
            const recovery = { proc: stuck, reason: "本地监听连续失败", timer: null };
            termination = recovery;
            persistentLog.error("本地监听连续失败，正在结束旧进程后恢复");
            try {
              const sent = stuck.kill();
              if (sent === false) throw new Error("系统未接受结束请求");
              recovery.timer = setTimeout(() => {
                if (child !== stuck || termination !== recovery) return;
                persistentLog.warn("中转站未及时退出，正在强制结束旧进程");
                try {
                  if (stuck.kill("SIGKILL") === false) persistentLog.warn("系统未接受强制结束请求");
                } catch (error) {
                  persistentLog.error(`无法强制结束异常中转站：${error.message}`);
                }
              }, stopTimeoutMs);
              recovery.timer.unref();
            } catch (error) {
              termination = null;
              watchdogFailures = 0;
              persistentLog.error(`无法结束异常中转站：${error.message}`);
            }
          }
        }
      }
    } catch (error) {
      persistentLog.error(`守护检查失败：${error.message}`);
    } finally {
      watchdogBusy = false;
    }
  }

  function killChild() {
    if (!child) return;
    try {
      child.kill();
    } catch {
      // already gone
    }
  }

  async function stop() {
    manualStop = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; retryAt = 0; }
    failures = 0;
    watchdogFailures = 0;
    const proc = child;
    if (!proc) return;
    const waitForExit = (timeoutMs) => new Promise((resolveExit) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolveExit(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      const finish = (exited) => {
        clearTimeout(timer);
        proc.off("exit", onExit);
        proc.off("close", onExit);
        resolveExit(exited);
      };
      const onExit = () => finish(true);
      proc.once("exit", onExit);
      proc.once("close", onExit);
    });
    const initialExit = waitForExit(stopTimeoutMs);
    try { proc.kill(); } catch { /* the exit event or timeout below decides the final state */ }
    let exited = await initialExit;
    if (!exited) {
      const forcedExit = waitForExit(stopTimeoutMs);
      try { proc.kill("SIGKILL"); } catch { /* keep waiting for the actual exit */ }
      exited = await forcedExit;
    }
    if (!exited) throw new HttpError(504, "中转站进程未确认退出，控制台保留了进程管理状态。请稍后重试。");
    if (child === proc) child = null;
  }

  async function restart() {
    manualStop = false;
    await stop();
    await start();
  }

  function saveConfig(patch) {
    const file = join(baseDir, "config.json");
    const next = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    for (const key of EDITABLE) {
      if (!(key in patch)) continue;
      if (key === "port") {
        const port = Number(patch.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "端口必须是 1 到 65535 之间的整数");
        next.port = port;
      } else if (key === "anthropicThinking" || key === "limitEnforce") {
        next[key] = Boolean(patch[key]);
      } else if (key === "limitTokens") {
        const value = patch[key];
        if (value === null || value === "" || value === undefined) delete next.limitTokens;
        else {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "额度必须是正整数，留空表示不限制");
          next.limitTokens = n;
        }
      } else {
        const value = typeof patch[key] === "string" ? patch[key].trim() : "";
        if (value) next[key] = value;
        else delete next[key];
      }
    }
    const consolePort = server.address()?.port;
    if (next.port !== undefined && next.port === consolePort) {
      throw new HttpError(400, `端口 ${consolePort} 是控制台自己在用的，换一个`);
    }
    // Validate with the real loader in a scratch directory before touching the live file.
    const scratch = mkdtempSync(join(tmpdir(), "relay-config-"));
    try {
      writeFileSync(join(scratch, "config.json"), JSON.stringify(next, null, 2));
      const checked = loadConfig({}, { baseDir: scratch, env: {} });
      if (next.port !== undefined && checked.port !== next.port) throw new HttpError(400, "端口无效");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, `配置无效：${error.message}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  }

  async function test() {
    const cfg = config();
    const address = `http://${cfg.host}:${cfg.port}`;
    const health = await checkAddress(address);
    if (!health) throw new HttpError(503, "中转站没有在运行");
    if (!health.ok) throw new HttpError(503, health.message ?? "登录会话不可用");
    const model = cfg.defaultModel ?? health.defaultModel;
    const started = Date.now();
    const res = await fetch(`${address}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 200, messages: [{ role: "user", content: "只回复 OK" }] }),
      signal: AbortSignal.timeout(60000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(res.status, body?.error?.message ?? `上游返回 ${res.status}`);
    return { model, reply: body.choices?.[0]?.message?.content ?? "", ms: Date.now() - started };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const port = server.address()?.port;
      if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(req.headers.host)) {
        return send(res, 403, { error: "forbidden host" });
      }
      if (req.method === "GET" && url.pathname === "/") {
        // The page carries no secrets, so it needs no token; every API call is still gated by the token header.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
        return res.end(html);
      }
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
      if (!sameToken(req.headers["x-console-token"], token)) return send(res, 403, { error: "forbidden" });
      const body = req.method === "POST" ? await readJson(req) : undefined;
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/state":
          return send(res, 200, await snapshot());
        case "POST /api/start":
          await start();
          return send(res, 200, await snapshot());
        case "POST /api/stop":
          await stop();
          return send(res, 200, await snapshot());
        case "POST /api/restart":
          await restart();
          return send(res, 200, await snapshot());
        case "POST /api/config":
          saveConfig(body ?? {});
          if (child) await restart();
          return send(res, 200, await snapshot());
        case "POST /api/test":
          return send(res, 200, await test());
        default:
          return send(res, 404, { error: "not found" });
      }
    } catch (error) {
      return send(res, error.status ?? 500, { error: error.message ?? "internal error" });
    }
  });

  async function close() {
    closing = true;
    if (watchdogTimer) clearInterval(watchdogTimer);
    await stop();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }

  return { server, token, start, stop, restart, snapshot, close, killChild, watchdog,
    startWatchdog() {
      if (watchdogTimer) return;
      watchdogTimer = setInterval(watchdog, watchdogIntervalMs);
      watchdogTimer.unref();
      watchdog();
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const relayDir = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(relayDir, "console", "index.html"), "utf8");
  const urlFile = process.env.RELAY_CONSOLE_URL_FILE || join(relayDir, ".console-url");
  const relay = createConsole({
    baseDir: relayDir,
    relayEntry: join(relayDir, "src", "main.mjs"),
    html,
    autoStart: true,
  });
  let port = Number(process.env.CONSOLE_PORT) || DEFAULT_PORT;
  let attempts = 0;
  relay.server.on("error", (error) => {
    if (error.code === "EADDRINUSE" && attempts < 20 && !process.argv.includes("--strict-port")) {
      attempts++;
      port++;
      relay.server.listen(port, "127.0.0.1");
      return;
    }
    console.error(`[console] 监听失败：${error.message}`);
    process.exit(1);
  });
  relay.server.on("listening", () => {
    const url = `http://127.0.0.1:${port}/?token=${relay.token}`;
    try {
      // The tray reads this file to find the console; it contains the console token, so keep it private.
      writeFileSync(urlFile, url, { mode: 0o600 });
    } catch (error) {
      console.warn(`[console] 无法写入 ${urlFile}：${error.message}`);
    }
    console.log(`[console] 控制台已启动：${url}`);
    console.log("[console] 中转站由控制台守护：异常退出自动拉起，手动停止不会复活。");
    relay.startWatchdog();
    if (!process.argv.includes("--no-open")) openBrowser(url);
  });
  relay.server.listen(port, "127.0.0.1");
  const shutdown = () => relay.close().finally(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => {
    relay.killChild();
    try {
      rmSync(urlFile, { force: true });
    } catch {
      // best effort
    }
  });
  exitWhenParentGone();
}
