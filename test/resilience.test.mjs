import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUpstream, UpstreamError } from "../src/upstream.mjs";
import { createConsole } from "../console.mjs";
import { createPersistentLog } from "../src/log.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status });
const immediate = async () => {};

function fakePlatform(statuses, tokens = ["token-one", "token-two", "token-three"]) {
  const calls = [];
  let fetches = 0;
  return {
    calls,
    async ephemeralToken(options = {}) {
      calls.push(options);
      return tokens[Math.min(calls.length - 1, tokens.length - 1)];
    },
    fetchImpl: async () => {
      const status = statuses[Math.min(fetches++, statuses.length - 1)];
      return json(status, status === 200 ? { choices: [] } : { error: { message: "模拟上游失败" } });
    },
  };
}

test("418：刷新登录会话并重取临时密钥，只恢复一次", async () => {
  const platform = fakePlatform([418, 200]);
  const upstream = createUpstream({ baseUrl: "https://gw.example.test/v1", platform, fetchImpl: platform.fetchImpl, sleep: immediate });
  const response = await upstream.chatCompletions({ model: "m", stream: true });
  assert.equal(response.status, 200);
  assert.equal(platform.calls.length, 2);
  assert.equal(platform.calls[0].refresh, false);
  assert.equal(platform.calls[1].refresh, true);
});

test("418：平台拒绝续期时不发第二次模型请求", async () => {
  const calls = [];
  const upstream = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async ({ refresh }) => { calls.push(refresh); if (refresh) throw Object.assign(new Error("请重新登录"), { name: "SessionExpiredError" }); return "token"; } },
    fetchImpl: async () => json(418, { error: { message: "请重新获取 TOKEN" } }),
    sleep: immediate,
  });
  await assert.rejects(upstream.chatCompletions({ model: "m" }), { name: "SessionExpiredError" });
  assert.deepEqual(calls, [false, true]);
});

for (const status of [502, 503, 504]) {
  test(`${status}：响应头之前有限重试，成功后返回原始流`, async () => {
    const platform = fakePlatform([status, 200]);
    const upstream = createUpstream({ baseUrl: "https://gw.example.test/v1", platform, fetchImpl: platform.fetchImpl, sleep: immediate });
    assert.equal((await upstream.chatCompletions({ model: "m", stream: true })).status, 200);
    assert.equal(platform.calls.filter((call) => call.refresh).length, 0);
  });
}

test("400 不重试；失败达到上限后保留最后错误", async () => {
  const bad = fakePlatform([400]);
  const upstream = createUpstream({ baseUrl: "https://gw.example.test/v1", platform: bad, fetchImpl: bad.fetchImpl, sleep: immediate });
  await assert.rejects(upstream.chatCompletions({ model: "m" }), (err) => err instanceof UpstreamError && err.status === 400);
  assert.equal(bad.calls.length, 1);

  const unavailable = fakePlatform([502]);
  const failing = createUpstream({ baseUrl: "https://gw.example.test/v1", platform: unavailable, fetchImpl: unavailable.fetchImpl, sleep: immediate });
  await assert.rejects(failing.chatCompletions({ model: "m" }), (err) => err instanceof UpstreamError && err.status === 502);
  assert.equal(unavailable.calls.length, 3);
});

test("网络失败两次后恢复；脱敏；连续三次后停止", async () => {
  let calls = 0;
  const upstream = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async () => "very-secret-token" },
    fetchImpl: async () => { calls++; if (calls <= 2) throw new TypeError("connect very-secret-token"); return json(200, {}); },
    sleep: immediate,
  });
  assert.equal((await upstream.chatCompletions({ model: "m" })).status, 200);
  assert.equal(calls, 3);
  const offline = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async () => "very-secret-token" },
    fetchImpl: async () => { throw new TypeError("connect very-secret-token"); },
    sleep: immediate,
  });
  await assert.rejects(offline.chatCompletions({ model: "m" }), (err) => !String(err.stack).includes("very-secret-token") && err.code === "UPSTREAM_UNREACHABLE");
});

test("重试等待期间取消：不再重放请求", async () => {
  let calls = 0;
  const controller = new AbortController();
  const upstream = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async () => "token" },
    fetchImpl: async () => { calls++; return json(502, {}); },
    sleep: async () => controller.abort(new Error("客户端离开")),
  });
  await assert.rejects(upstream.chatCompletions({ model: "m" }, { signal: controller.signal }), { message: "客户端离开" });
  assert.equal(calls, 1);
});

test("上游连通探测不发送模型请求，鉴权失败保持 503 语义", async () => {
  let seen;
  const upstream = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async () => { throw Object.assign(new Error("登录过期"), { name: "SessionExpiredError" }); } },
    fetchImpl: async (url, init) => { seen = { url, init }; return json(404, {}); },
  });
  assert.deepEqual(await upstream.check(), { ok: true, stage: "upstream", upstream: "reachable", httpStatus: 404 });
  assert.equal(seen.url, "https://gw.example.test");
  assert.equal(seen.init.method, undefined);
  const auth = await upstream.checkCredential();
  assert.equal(auth.ok, false);
  assert.equal(auth.stage, "credential");
  assert.equal(auth.session, "expired");
});

test("守护：子进程异常退出自动恢复，手动停止不复活", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-resilience-"));
  const entry = join(dir, "fake.mjs");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(entry, `
    import { createServer } from "node:http";
    createServer((req,res) => { res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({ok:true,session:"ok",models:0})); }).listen(Number(process.env.RELAY_PORT),"127.0.0.1");
  `);
  const events = [];
  const persistentLog = { info: (x) => events.push(x), warn: (x) => events.push(x), error: (x) => events.push(x), child: () => () => {} };
  const relay = createConsole({
    baseDir: dir, relayEntry: entry, html: "", autoStart: true, restartDelays: [20], persistentLog,
    env: { ...process.env, RELAY_PORT: "0", RELAY_KEY: "test", EUREKA_ORIGIN: "https://platform.example.test", MOPASS_BASE_URL: "https://gateway.example.test/v1" },
  });
  t.after(async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }); });
  await relay.start();
  const first = (await relay.snapshot()).relay.pid;
  relay.killChild();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await relay.watchdog();
  const second = (await relay.snapshot()).relay.pid;
  assert.ok(second && second !== first, "崩溃后应出现新 PID");
  assert.ok(events.some((line) => line.includes("自动拉起")));
  await relay.stop();
  await relay.watchdog();
  assert.equal((await relay.snapshot()).relay.running, false);
  assert.equal((await relay.snapshot()).watchdog.desired, "stopped");
});

test("418 后又断网：授权刷新最多一次，不会反复续期", async () => {
  const calls = [];
  let fetches = 0;
  const upstream = createUpstream({
    baseUrl: "https://gw.example.test/v1",
    platform: { ephemeralToken: async ({ refresh }) => { calls.push(Boolean(refresh)); return "token"; } },
    fetchImpl: async () => { fetches++; if (fetches === 1) return json(418, {}); throw new TypeError("offline"); },
    sleep: immediate,
  });
  await assert.rejects(upstream.chatCompletions({ model: "m" }), { code: "UPSTREAM_UNREACHABLE" });
  assert.deepEqual(calls, [false, true, false]);
});

test("持久日志：健康轮询之外的事件带时间落盘，密钥脱敏", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "relay.log");
  const log = createPersistentLog(file);
  log.warn("local key: secret-value Bearer another-secret ?token=third-secret");
  const text = readFileSync(file, "utf8");
  assert.match(text, /^\d{4}-\d{2}-\d{2}T.*\[warn\]/);
  assert.ok(!text.includes("secret-value") && !text.includes("another-secret") && !text.includes("third-secret"));
});
