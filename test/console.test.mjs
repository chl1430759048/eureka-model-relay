import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConsole } from "../console.mjs";

const relayDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Stands in for src/main.mjs: same routes and log format, no session, no gateway.
const FAKE_RELAY = `
import { createServer } from "node:http";
const port = Number(process.env.RELAY_PORT);
const key = process.env.RELAY_KEY;
const server = createServer((req, res) => {
  const started = Date.now();
  const url = new URL(req.url, "http://x");
  res.on("finish", () => console.log(\`\${req.method} \${url.pathname} \${res.statusCode} \${Date.now() - started}ms\`));
  const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/health") return json(200, { ok: true, session: "ok", models: 2, defaultModel: "fake-a" });
  if (req.headers.authorization !== \`Bearer \${key}\`) return json(401, { error: { message: "unauthorized" } });
  if (url.pathname === "/v1/models") return json(200, { object: "list", data: [
    { id: "fake-a", display_name: "Fake A", description: "第一个", context_window: 1000, max_output_tokens: 100, input: ["text"], thinking: "BOTH", reasoning_efforts: ["LOW", "HIGH"] },
    { id: "fake-b", display_name: "Fake B", context_window: 2000, max_output_tokens: 200, input: ["text", "image"], thinking: "THINKING", reasoning_efforts: ["LOW"] },
  ] });
  if (url.pathname === "/v1/chat/completions") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    return req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      json(200, { choices: [{ message: { role: "assistant", content: \`OK:\${body.model}\` } }] });
    });
  }
  json(404, { error: { message: "not found" } });
});
server.listen(port, "127.0.0.1", () => console.log("[fake-relay] listening on " + port));
`;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

async function probePort(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("等待超时");
    await sleep(100);
  }
}

async function setup(t, consoleOptions = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), "relay-console-"));
  const entry = join(baseDir, "fake-relay.mjs");
  writeFileSync(entry, FAKE_RELAY);
  const relayPort = await freePort();
  const key = "test-key-123456";
  const env = { ...process.env, RELAY_PORT: String(relayPort), RELAY_KEY: key };
  const relay = createConsole({ baseDir, relayEntry: entry, env, html: "<!doctype html><title>尤里卡中转站 · 控制台</title>", ...consoleOptions });
  await new Promise((done) => relay.server.listen(0, "127.0.0.1", done));
  const port = relay.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, { method = "GET", body, token = relay.token } = {}) => {
    const headers = {};
    if (token) headers["X-Console-Token"] = token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // HTML or plain text
    }
    return { status: res.status, text, json, type: res.headers.get("content-type"), frame: res.headers.get("x-frame-options") };
  };
  const state = async () => (await call("/api/state")).json;
  const startAndWait = async () => {
    await call("/api/start", { method: "POST", body: {} });
    return waitFor(async () => {
      const snapshot = await state();
      return snapshot.relay.health?.ok ? snapshot : null;
    });
  };
  t.after(async () => {
    await relay.close();
    rmSync(baseDir, { recursive: true, force: true });
  });
  return { relay, baseDir, entry, env, relayPort, key, port, call, state, startAndWait };
}

class DelayedChild extends EventEmitter {
  constructor(pid, exitsOnKill = true) {
    super();
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = 0;
    this.exitsOnKill = exitsOnKill;
    this.exitScheduled = false;
  }

  kill() {
    this.killCalls++;
    if (this.exitsOnKill && this.exitCode === null && !this.exitScheduled) {
      this.exitScheduled = true;
      setTimeout(() => this.finishExit(), 250);
    }
    return true;
  }

  finishExit() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", 0, null);
  }
}

test("页面：不需要令牌就能打开（数据仍要令牌），且禁止被嵌入", async (t) => {
  const s = await setup(t);
  const page = await s.call("/");
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.match(page.text, /控制台/);
  assert.equal(page.frame, "DENY");
  assert.equal((await s.call("/api/state", { token: null })).status, 403);
});

test("Host 头不是本机地址时拒绝（防 DNS 重绑定）", async (t) => {
  const s = await setup(t);
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: s.port, path: `/?token=${s.relay.token}`, headers: { Host: `evil.example:${s.port}` } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});

test("API：没有令牌头返回 403，带令牌返回状态", async (t) => {
  const s = await setup(t);
  assert.equal((await s.call("/api/state", { token: null })).status, 403);
  assert.equal((await s.call("/api/state", { token: "nope" })).status, 403);
  assert.equal((await s.call("/api/nope")).status, 404);
  const snapshot = await s.state();
  assert.equal(snapshot.relay.running, false);
  assert.equal(snapshot.key, s.key);
  assert.equal(snapshot.endpoints.openai, `http://127.0.0.1:${s.relayPort}/v1`);
  assert.equal(snapshot.endpoints.anthropic, `http://127.0.0.1:${s.relayPort}`);
  assert.deepEqual(snapshot.models, []);
});

test("启动、测试请求、请求记录、停止", async (t) => {
  const s = await setup(t);
  const running = await s.startAndWait();
  assert.equal(running.relay.running, true);
  assert.equal(running.relay.owned, true);
  assert.equal(typeof running.relay.pid, "number");
  assert.deepEqual(running.models.map((model) => model.id), ["fake-a", "fake-b"]);
  assert.equal(running.relay.health.defaultModel, "fake-a");

  const result = (await s.call("/api/test", { method: "POST", body: {} })).json;
  assert.equal(result.model, "fake-a");
  assert.equal(result.reply, "OK:fake-a");

  const after = await s.state();
  assert.ok(after.requests.some((request) => request.path === "/v1/chat/completions" && request.status === 200));
  assert.ok(after.requests.some((request) => request.path === "/v1/models" && request.status === 200));
  assert.ok(after.logs.some((line) => line.includes("[fake-relay] listening")));

  const stopped = (await s.call("/api/stop", { method: "POST", body: {} })).json;
  assert.equal(stopped.relay.running, false);
  assert.equal(await probePort(s.relayPort), false);
});

test("外部启动的中转站：能看到，但不能接管，也不能停掉", async (t) => {
  const s = await setup(t);
  const external = spawn(process.execPath, [s.entry], { env: s.env, stdio: "ignore" });
  t.after(() => external.kill());
  await waitFor(() => probePort(s.relayPort));

  const snapshot = await s.state();
  assert.equal(snapshot.relay.running, true);
  assert.equal(snapshot.relay.owned, false);

  const conflict = await s.call("/api/start", { method: "POST", body: {} });
  assert.equal(conflict.status, 409);

  const afterStop = (await s.call("/api/stop", { method: "POST", body: {} })).json;
  assert.equal(afterStop.relay.running, true);
  assert.equal(afterStop.relay.owned, false);
  assert.equal(await probePort(s.relayPort), true);
});

test("重启：换成新进程并继续运行", async (t) => {
  const s = await setup(t);
  const first = await s.startAndWait();
  await s.call("/api/restart", { method: "POST", body: {} });
  const second = await waitFor(async () => {
    const snapshot = await s.state();
    return snapshot.relay.health?.ok && snapshot.relay.pid !== first.relay.pid ? snapshot : null;
  });
  assert.equal(second.relay.running, true);
  assert.equal(second.relay.owned, true);
});

test("看门狗：启动宽限期内短暂探测失败不会终止新进程", async (t) => {
  const children = [];
  const s = await setup(t, {
    startupGraceMs: 10000,
    probeAddress: async () => null,
    spawnProcess: () => {
      const child = new DelayedChild(5000 + children.length);
      children.push(child);
      return child;
    },
  });
  await s.relay.start();
  await s.relay.watchdog();
  await s.relay.watchdog();
  await s.relay.watchdog();
  const snapshot = await s.relay.snapshot();
  assert.equal(snapshot.relay.owned, true);
  assert.equal(snapshot.relay.pid, children[0].pid);
  assert.equal(children[0].killCalls, 0);
});

test("看门狗：等旧进程退出后才重拉，不丢失托盘的管理权", async (t) => {
  const children = [];
  const s = await setup(t, {
    startupGraceMs: 0,
    restartDelays: [10],
    probeAddress: async () => null,
    spawnProcess: () => {
      const child = new DelayedChild(6000 + children.length);
      children.push(child);
      return child;
    },
  });
  await s.relay.start();
  const firstPid = children[0].pid;
  await s.relay.watchdog();
  await s.relay.watchdog();
  await s.relay.watchdog();

  const stopping = await s.relay.snapshot();
  assert.equal(stopping.relay.owned, true);
  assert.equal(stopping.relay.pid, firstPid);
  assert.equal(children[0].killCalls, 1);

  const recovered = await waitFor(async () => {
    const snapshot = await s.relay.snapshot();
    return snapshot.relay.owned && snapshot.relay.pid !== firstPid ? snapshot : null;
  });
  assert.equal(recovered.relay.owned, true);
  assert.equal(recovered.watchdog.blockedReason, null);
  assert.equal(children.length, 2);
});

test("停止超时：旧进程未确认退出时继续保留管理权", async (t) => {
  const children = [];
  const s = await setup(t, {
    stopTimeoutMs: 20,
    probeAddress: async () => null,
    spawnProcess: () => {
      const child = new DelayedChild(7000 + children.length, false);
      children.push(child);
      return child;
    },
  });
  await s.relay.start();
  await assert.rejects(s.relay.stop(), (error) => error.status === 504);
  const snapshot = await s.relay.snapshot();
  assert.equal(snapshot.relay.owned, true);
  assert.equal(snapshot.relay.pid, children[0].pid);
  children[0].finishExit();
});

test("看门狗：旧进程迟迟不退出时再发送强制结束信号", async (t) => {
  const children = [];
  const s = await setup(t, {
    startupGraceMs: 0,
    stopTimeoutMs: 25,
    probeAddress: async () => null,
    spawnProcess: () => {
      const child = new DelayedChild(8000 + children.length, false);
      children.push(child);
      return child;
    },
  });
  await s.relay.start();
  await s.relay.watchdog();
  await s.relay.watchdog();
  await s.relay.watchdog();
  await waitFor(() => children[0].killCalls >= 2);
  const snapshot = await s.relay.snapshot();
  assert.equal(snapshot.relay.owned, true);
  assert.equal(snapshot.relay.pid, children[0].pid);
  children[0].finishExit();
});

test("子进程 error 后保留引用，直到 close 确认进程句柄结束", async (t) => {
  const children = [];
  const s = await setup(t, {
    restartDelays: [100000],
    probeAddress: async () => null,
    spawnProcess: () => {
      const child = new DelayedChild(9000 + children.length, false);
      children.push(child);
      return child;
    },
  });
  await s.relay.start();
  children[0].emit("error", new Error("simulated child-process error"));
  const errored = await s.relay.snapshot();
  assert.equal(errored.relay.owned, true);
  children[0].emit("close", -2, null);
  const closed = await s.relay.snapshot();
  assert.equal(closed.relay.owned, false);
  assert.equal(closed.watchdog.state, "backoff");
  await s.relay.stop();
});

test("保存配置：先校验再写盘，留空即删除，端口不能和控制台冲突", async (t) => {
  const s = await setup(t);
  const file = join(s.baseDir, "config.json");

  assert.equal((await s.call("/api/config", { method: "POST", body: { port: 0 } })).status, 400);
  assert.equal((await s.call("/api/config", { method: "POST", body: { port: "abc" } })).status, 400);
  assert.equal((await s.call("/api/config", { method: "POST", body: { port: s.port } })).status, 400);
  assert.equal(existsSync(file), false);

  const saved = await s.call("/api/config", {
    method: "POST",
    body: { port: 9123, defaultModel: "fake-b", anthropicModel: " fake-a ", anthropicSmallModel: "", anthropicThinking: false },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    port: 9123,
    defaultModel: "fake-b",
    anthropicModel: "fake-a",
    anthropicThinking: false,
  });

  await s.call("/api/config", { method: "POST", body: { defaultModel: "" } });
  const next = JSON.parse(readFileSync(file, "utf8"));
  assert.equal("defaultModel" in next, false);
  assert.equal(next.port, 9123);
});

test("配置文件有误时，状态里带出原因而不是崩溃", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.baseDir, "config.json"), JSON.stringify({ host: "0.0.0.0" }));
  const snapshot = await s.state();
  assert.equal(typeof snapshot.configError, "string");
  assert.equal(snapshot.relay.running, false);
});

test("入口：写出带令牌的地址文件；启动它的进程消失后退出并删掉文件", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-console-entry-"));
  const urlFile = join(dir, "console-url");
  const port = await freePort();
  const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" });
  await new Promise((done) => parent.once("exit", done));
  const child = spawn(process.execPath, [join(relayDir, "console.mjs"), "--no-open", "--strict-port"], {
    cwd: relayDir,
    env: { ...process.env, CONSOLE_PORT: String(port), RELAY_CONSOLE_URL_FILE: urlFile, RELAY_PARENT_PID: String(parent.pid) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = await waitFor(() => (existsSync(urlFile) ? readFileSync(urlFile, "utf8") : null));
  assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?token=[0-9a-f]{48}$`));
  const res = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { "X-Console-Token": url.split("token=")[1] } });
  assert.equal(res.status, 200);
  const code = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(12000).then(() => "timeout"),
  ]);
  assert.equal(code, 0);
  assert.equal(existsSync(urlFile), false);
});

test("中转站：启动它的控制台消失后自动退出", async (t) => {
  const port = await freePort();
  const empty = mkdtempSync(join(tmpdir(), "relay-empty-"));
  const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" });
  await new Promise((done) => parent.once("exit", done));
  const child = spawn(process.execPath, [join(relayDir, "src", "main.mjs")], {
    cwd: relayDir,
    env: { ...process.env, EUREKA_USER_DATA: empty, RELAY_PORT: String(port), RELAY_PARENT_PID: String(parent.pid) },
    stdio: "ignore",
  });
  t.after(() => {
    child.kill();
    rmSync(empty, { recursive: true, force: true });
  });
  const code = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(12000).then(() => "timeout"),
  ]);
  assert.notEqual(code, "timeout");
  assert.equal(code, 0);
});

test("中转站：父进程还在时保持运行", async (t) => {
  const port = await freePort();
  const empty = mkdtempSync(join(tmpdir(), "relay-empty-"));
  const child = spawn(process.execPath, [join(relayDir, "src", "main.mjs")], {
    cwd: relayDir,
    env: { ...process.env, EUREKA_USER_DATA: empty, RELAY_PORT: String(port), RELAY_PARENT_PID: String(process.pid) },
    stdio: "ignore",
  });
  t.after(() => {
    child.kill();
    rmSync(empty, { recursive: true, force: true });
  });
  await waitFor(() => probePort(port));
  await sleep(4000);
  assert.equal(child.exitCode, null);
  assert.equal(await probePort(port), true);
});
