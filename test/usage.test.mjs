import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUsage, normalizeUsage } from "../src/usage.mjs";
import { createOpenAiRoutes } from "../src/openai.mjs";
import { createAnthropicRoutes } from "../src/anthropic.mjs";

const prices = {
  "model-a": { input: 1, output: 2, cacheRead: 0.1 },
  "model-b": { input: 0.5, output: 1, cacheRead: 0.05 },
};

function setup(t) {
  const baseDir = mkdtempSync(join(tmpdir(), "relay-usage-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-26T10:00:00Z");
  const usage = createUsage({ baseDir, prices, clock: () => now });
  return { baseDir, usage, advance: (ms) => { now += ms; } };
}

test("normalizeUsage：缺字段按 0，缓存命中不超过输入", () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } }), { input: 100, output: 20, cached: 30, total: 120 });
  assert.deepEqual(normalizeUsage({}), { input: 0, output: 0, cached: 0, total: 0 });
  assert.equal(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 99 } }).cached, 10);
});

test("记录与汇总：按模型、按天、按月，费用按输入/输出/缓存分别折算", (t) => {
  const { usage, advance } = setup(t);
  usage.record({ model: "model-a", usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } }, endpoint: "openai", stream: false, ms: 120 });
  advance(1000);
  usage.record({ model: "model-b", usage: { prompt_tokens: 500, completion_tokens: 100 }, endpoint: "anthropic", stream: true, ms: 80 });
  advance(1000);
  usage.record({ model: "model-a", usage: { prompt_tokens: 200, completion_tokens: 50 }, endpoint: "openai", stream: true, ms: 60 });

  const s = usage.summary();
  assert.equal(s.all.requests, 3);
  assert.equal(s.all.input, 1700);
  assert.equal(s.all.output, 350);
  assert.equal(s.all.cached, 400);
  assert.equal(s.today.requests, 3);
  assert.equal(s.month.requests, 3);
  assert.equal(s.byModel.length, 2);
  const a = s.byModel.find((m) => m.model === "model-a");
  // (1000-400)*1 + 400*0.1 + 200*2 = 1040 美元/百万；第二次 200*1 + 50*2 = 300
  assert.ok(Math.abs(a.cost - (1040 + 300) / 1e6) < 1e-9, `cost=${a.cost}`);
  assert.equal(s.recent.length, 3);
  assert.equal(s.recent[0].model, "model-a");
  assert.equal(s.recent[0].stream, true);
});

test("没有价目表的模型只统计 token，不折算金额", (t) => {
  const { usage } = setup(t);
  usage.record({ model: "unknown-model", usage: { prompt_tokens: 100, completion_tokens: 10 }, endpoint: "openai", stream: false, ms: 10 });
  const s = usage.summary();
  assert.equal(s.all.unpriced, 1);
  assert.equal(s.all.priced, 0);
  assert.equal(s.all.cost, 0);
});

test("落盘后可重新读取，损坏的行被忽略", (t) => {
  const { baseDir, usage } = setup(t);
  usage.record({ model: "model-a", usage: { prompt_tokens: 10, completion_tokens: 5 }, endpoint: "openai", stream: false, ms: 1 });
  const file = join(baseDir, "usage", "usage.jsonl");
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text + "not json\n");
  const again = createUsage({ baseDir, prices });
  const s = again.summary();
  assert.equal(s.all.requests, 1);
  assert.equal(s.all.input, 10);
});

test("额度：超过上限且开启拦截时，OpenAI 出口返回 429，不调用上游", async (t) => {
  const { usage } = setup(t);
  usage.record({ model: "model-a", usage: { prompt_tokens: 100, completion_tokens: 50 }, endpoint: "openai", stream: false, ms: 1 });
  const config = { limitTokens: 100, limitEnforce: true };
  let called = false;
  const upstream = { chatCompletions: async () => { called = true; throw new Error("不应被调用"); } };
  const platform = { catalog: async () => [{ code: "model-a", displayName: "A", contextWindow: 1000, maxOutputTokens: 100, input: ["text"], reasoningEfforts: [] }], models: () => [], defaultModel: () => undefined };
  const routes = createOpenAiRoutes({ config, platform, upstream, usage });
  const route = routes.find((r) => r.path === "/v1/chat/completions");
  let status = 0;
  let body = "";
  const res = { writeHead(s) { status = s; }, end(b) { body = b ?? ""; }, write() {}, flushHeaders() {}, destroy() {} };
  await route.handle({ res, body: { model: "model-a", messages: [] }, signal: new AbortController().signal });
  assert.equal(status, 429);
  assert.equal(called, false);
  assert.match(body, /额度上限/);
});

test("额度：只提醒不拦截时，请求照常转发", async (t) => {
  const { usage } = setup(t);
  usage.record({ model: "model-a", usage: { prompt_tokens: 100, completion_tokens: 50 }, endpoint: "openai", stream: false, ms: 1 });
  const config = { limitTokens: 100, limitEnforce: false };
  let called = false;
  const upstream = { chatCompletions: async () => { called = true; return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 }); } };
  const platform = { catalog: async () => [{ code: "model-a", displayName: "A", contextWindow: 1000, maxOutputTokens: 100, input: ["text"], reasoningEfforts: [] }], models: () => [], defaultModel: () => undefined };
  const routes = createOpenAiRoutes({ config, platform, upstream, usage });
  const route = routes.find((r) => r.path === "/v1/chat/completions");
  let status = 0;
  const res = { writeHead(s) { status = s; }, end() {}, write() {}, flushHeaders() {}, destroy() {} };
  await route.handle({ res, body: { model: "model-a", messages: [] }, signal: new AbortController().signal });
  assert.equal(status, 200);
  assert.equal(called, true);
});

test("额度：Anthropic 出口同样拦截", async (t) => {
  const { usage } = setup(t);
  usage.record({ model: "model-a", usage: { prompt_tokens: 100, completion_tokens: 50 }, endpoint: "anthropic", stream: false, ms: 1 });
  const config = { limitTokens: 100, limitEnforce: true, anthropicThinking: true };
  let called = false;
  const upstream = { chatCompletions: async () => { called = true; throw new Error("不应被调用"); } };
  const platform = { models: () => [{ code: "model-a", displayName: "A", contextWindow: 1000, maxOutputTokens: 100, input: ["text"], reasoningEfforts: [], defaultModel: true }], defaultModel: () => ({ code: "model-a" }) };
  const routes = createAnthropicRoutes({ config, platform, upstream, usage });
  const route = routes.find((r) => r.path === "/v1/messages");
  let status = 0;
  let body = "";
  const res = { writeHead(s) { status = s; }, end(b) { body = b ?? ""; }, write() {}, flushHeaders() {}, destroy() {} };
  await route.handle({ res, body: { model: "model-a", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }, signal: new AbortController().signal });
  assert.equal(status, 429);
  assert.equal(called, false);
  assert.match(body, /额度上限/);
});
