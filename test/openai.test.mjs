// openai.mjs 的测试。处理器用假 res 调用：它只实现契约允许的方法
// （writeHead / write / end / flushHeaders / destroy + headersSent / writableEnded），
// 所以处理器一旦用了别的东西就会报错。另有一组走真实 HTTP 服务。
import test from "node:test";
import assert from "node:assert/strict";
import { createOpenAiRoutes } from "../src/openai.mjs";
import { createRelayServer } from "../src/server.mjs";
import { UpstreamError } from "../src/upstream.mjs";

const encode = (text) => new TextEncoder().encode(text);
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeRes() {
  const chunks = [];
  const state = { status: undefined, headers: undefined, ended: false, destroyed: false, flushed: false };
  return {
    state,
    chunks,
    get headersSent() {
      return state.status !== undefined;
    },
    get writableEnded() {
      return state.ended;
    },
    writeHead(status, headers) {
      if (state.status !== undefined) throw new Error("headers already sent");
      state.status = status;
      state.headers = headers;
    },
    flushHeaders() {
      state.flushed = true;
    },
    write(chunk) {
      if (state.status === undefined) throw new Error("write before writeHead");
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      state.ended = true;
    },
    destroy() {
      state.destroyed = true;
    },
    get text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function model(overrides = {}) {
  return {
    code: "qwen4-max",
    displayName: "Qwen4 Max",
    description: "旗舰模型",
    defaultModel: false,
    contextWindow: 128000,
    maxOutputTokens: 8192,
    input: ["text", "image"],
    protocol: "OPENAI_COMPATIBLE",
    thinking: "BOTH",
    reasoningEfforts: ["LOW", "HIGH"],
    toolCalling: "TOOL_CALL",
    unsupportedParameters: [],
    ...overrides,
  };
}

const CATALOG = [
  model({
    code: "Qwen4-Max",
    thinking: "THINKING",
    reasoningEfforts: ["LOW", "HIGH", "MAX"],
  }),
  model({
    code: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    description: "快",
    defaultModel: true,
    contextWindow: 64000,
    maxOutputTokens: 4096,
    input: ["text"],
  }),
  model({
    code: "kimi-k3.1-pro",
    displayName: "Kimi K3.1 Pro",
    description: undefined,
    contextWindow: 200000,
    maxOutputTokens: 16384,
    input: ["text"],
    thinking: undefined,
    reasoningEfforts: [],
  }),
];

function fakePlatform(list, overrides = {}) {
  const state = { catalogCalls: [] };
  return {
    state,
    async catalog({ signal } = {}) {
      state.catalogCalls.push({ signal });
      return list;
    },
    models: () => list,
    defaultModel: () => list.find((entry) => entry.defaultModel) ?? list[0],
    ...overrides,
  };
}

function fakeUpstream(respond) {
  const calls = [];
  return {
    calls,
    async chatCompletions(body, options = {}) {
      calls.push({ body, options });
      return respond(body, options, calls.length - 1);
    },
  };
}

function controlledStream() {
  const state = { cancelled: false, push: null, close: null, fail: null };
  state.stream = new ReadableStream({
    start(controller) {
      state.push = (chunk) => controller.enqueue(chunk);
      state.close = () => controller.close();
      state.fail = (err) => controller.error(err);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return state;
}

function build({ config = {}, list = CATALOG, platform = fakePlatform(list), upstream } = {}) {
  upstream ??= fakeUpstream(() => new Response('{"ok":true}', { status: 200 }));
  const routes = createOpenAiRoutes({ config: { defaultModel: null, ...config }, platform, upstream });
  const byKey = new Map(routes.map((route) => [`${route.method} ${route.path}`, route]));
  return { routes, models: byKey.get("GET /v1/models"), chat: byKey.get("POST /v1/chat/completions") };
}

function invoke(route, { body, signal } = {}) {
  const res = fakeRes();
  const promise = route.handle({ req: {}, res, url: new URL(`http://relay.test${route.path}`), body, signal });
  promise.catch(() => {});
  return { res, promise };
}

const sessionExpired = () =>
  Object.assign(new Error("尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站"), {
    name: "SessionExpiredError",
  });

test("exposes exactly the two OpenAI routes", () => {
  const { routes } = build();
  assert.deepEqual(
    routes.map((route) => `${route.method} ${route.path}`),
    ["GET /v1/models", "POST /v1/chat/completions"],
  );
  for (const route of routes) assert.equal(typeof route.handle, "function");
});

test("GET /v1/models returns the catalog in OpenAI list shape", async () => {
  const platform = fakePlatform(CATALOG);
  const { models } = build({ platform });
  const controller = new AbortController();

  const { res, promise } = invoke(models, { signal: controller.signal });
  await promise;

  assert.equal(res.state.status, 200);
  assert.deepEqual(res.state.headers, { "Content-Type": "application/json" });
  assert.equal(res.state.ended, true);
  const payload = JSON.parse(res.text);
  assert.deepEqual(payload, {
    object: "list",
    data: [
      {
        id: "Qwen4-Max",
        object: "model",
        created: 0,
        owned_by: "eureka",
        display_name: "Qwen4 Max",
        description: "旗舰模型",
        context_window: 128000,
        max_output_tokens: 8192,
        input: ["text", "image"],
        thinking: "THINKING",
        reasoning_efforts: ["LOW", "HIGH", "MAX"],
      },
      {
        id: "deepseek-v4.1-flash",
        object: "model",
        created: 0,
        owned_by: "eureka",
        display_name: "DeepSeek V4.1 Flash",
        description: "快",
        context_window: 64000,
        max_output_tokens: 4096,
        input: ["text"],
        thinking: "BOTH",
        reasoning_efforts: ["LOW", "HIGH"],
      },
      {
        id: "kimi-k3.1-pro",
        object: "model",
        created: 0,
        owned_by: "eureka",
        display_name: "Kimi K3.1 Pro",
        context_window: 200000,
        max_output_tokens: 16384,
        input: ["text"],
        reasoning_efforts: [],
      },
    ],
  });
  assert.deepEqual(Object.keys(payload.data[0]), [
    "id",
    "object",
    "created",
    "owned_by",
    "display_name",
    "description",
    "context_window",
    "max_output_tokens",
    "input",
    "thinking",
    "reasoning_efforts",
  ]);
  assert.deepEqual(Object.keys(payload.data[2]), [
    "id",
    "object",
    "created",
    "owned_by",
    "display_name",
    "context_window",
    "max_output_tokens",
    "input",
    "reasoning_efforts",
  ]);
  assert.equal(platform.state.catalogCalls[0].signal, controller.signal);
});

test("GET /v1/models with an empty catalog is an empty list", async () => {
  const { models } = build({ list: [] });
  const { res, promise } = invoke(models);
  await promise;
  assert.equal(res.state.status, 200);
  assert.deepEqual(JSON.parse(res.text), { object: "list", data: [] });
});

test("GET /v1/models falls back to the last good catalog, else says why", async (t) => {
  await t.test("cached catalog is served when a refresh fails", async () => {
    const platform = fakePlatform(CATALOG, {
      async catalog() {
        throw sessionExpired();
      },
    });
    const { models } = build({ platform });
    const { res, promise } = invoke(models);
    await promise;
    assert.equal(res.state.status, 200);
    assert.deepEqual(
      JSON.parse(res.text).data.map((entry) => entry.id),
      ["Qwen4-Max", "deepseek-v4.1-flash", "kimi-k3.1-pro"],
    );
  });

  await t.test("no cache: the error is reported", async () => {
    const platform = fakePlatform([], {
      async catalog() {
        throw sessionExpired();
      },
    });
    const { models } = build({ platform });
    const { res, promise } = invoke(models);
    await promise;
    assert.equal(res.state.status, 503);
    assert.deepEqual(JSON.parse(res.text), {
      error: { message: "尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站", type: "api_error" },
    });
  });
});

test("non-streaming: forwards the request untouched and returns the upstream bytes as-is", async () => {
  // 1.0 和超出 2^53 的整数原样保留，证明没有重新序列化。
  const upstreamText =
    '{"id":"chatcmpl-1","object":"chat.completion","created":1.0,"model":"deepseek-v4.1-flash-1017",' +
    '"choices":[{"index":0,"message":{"role":"assistant","content":"你好","reasoning_content":"嗯","tool_calls":null},' +
    '"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":5,"total_tokens":8},' +
    '"big":12345678901234567890}';
  const upstream = fakeUpstream(
    () => new Response(upstreamText, { status: 200, headers: { "Content-Type": "application/json" } }),
  );
  const { chat } = build({ upstream });
  const body = {
    model: "QWEN4-MAX",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 64,
    reasoning_effort: "high",
    tools: [{ type: "function", function: { name: "f", parameters: {} } }],
    stream: false,
    stream_options: { include_usage: true },
  };
  const snapshot = structuredClone(body);
  const controller = new AbortController();

  const { res, promise } = invoke(chat, { body, signal: controller.signal });
  await promise;

  assert.equal(upstream.calls.length, 1);
  assert.deepEqual(upstream.calls[0].body, { ...snapshot, model: "Qwen4-Max" }, "only model is rewritten");
  assert.deepEqual(upstream.calls[0].options, { signal: controller.signal });
  assert.deepEqual(body, snapshot, "the caller's body is not mutated");
  assert.equal(res.state.status, 200);
  assert.deepEqual(res.state.headers, { "Content-Type": "application/json" });
  assert.equal(res.text, upstreamText);
  assert.equal(res.state.ended, true);
  assert.equal(res.state.destroyed, false);
});

test("streaming: writes the upstream bytes as they arrive", async () => {
  const state = controlledStream();
  const upstream = fakeUpstream(() => new Response(state.stream, { status: 200 }));
  const { chat } = build({ upstream });
  const controller = new AbortController();
  const body = {
    model: "deepseek-v4.1-flash",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    stream_options: { include_usage: true },
  };

  const { res, promise } = invoke(chat, { body, signal: controller.signal });
  const first = encode(
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n' +
      'data:{"choices":[{"delta":{"content":"你"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"好',
  );
  const second = encode('🌍"}}]}\n\ndata: [DONE]\n\n');
  state.push(first);
  await waitFor(() => res.chunks.length === 1, "the first chunk to be written");
  assert.equal(res.state.ended, false, "the response stays open while upstream is streaming");
  state.push(second);
  state.close();
  await promise;

  assert.equal(res.state.status, 200);
  assert.deepEqual(res.state.headers, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });
  assert.equal(res.state.flushed, true);
  assert.equal(
    res.text,
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n' +
      'data:{"choices":[{"delta":{"content":"你"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"好🌍"}}]}\n\ndata: [DONE]\n\n',
  );
  assert.equal(res.state.ended, true);
  assert.equal(res.state.destroyed, false);
  assert.equal(state.cancelled, false);
  assert.equal(upstream.calls[0].body.stream, true);
  assert.deepEqual(upstream.calls[0].body.stream_options, { include_usage: true });
});

test("client disconnect cancels the upstream stream", async () => {
  const state = controlledStream();
  const upstream = fakeUpstream(() => new Response(state.stream, { status: 200 }));
  const { chat } = build({ upstream });
  const controller = new AbortController();

  const { res, promise } = invoke(chat, { body: { model: "deepseek-v4.1-flash", stream: true }, signal: controller.signal });
  state.push(encode("data: 1\n\n"));
  await waitFor(() => res.chunks.length === 1, "the first chunk to be written");
  controller.abort();
  await promise;
  await tick();

  assert.equal(state.cancelled, true);
  assert.equal(res.text, "data: 1\n\n");
  assert.equal(res.state.ended, false);
  assert.equal(res.state.destroyed, true);
});

test("upstream failing mid-stream drops the connection instead of ending it", async () => {
  const state = controlledStream();
  const upstream = fakeUpstream(() => new Response(state.stream, { status: 200 }));
  const { chat } = build({ upstream });

  const { res, promise } = invoke(chat, { body: { model: "deepseek-v4.1-flash", stream: true } });
  state.push(encode("data: 1\n\n"));
  await waitFor(() => res.chunks.length === 1, "the first chunk to be written");
  state.fail(new Error("upstream reset"));
  await promise;

  assert.equal(res.state.destroyed, true);
  assert.equal(res.state.ended, false);
});

test("a missing model falls back to the default", async (t) => {
  const cases = [
    { name: "catalog default (not the first entry)", config: {}, model: undefined, expected: "deepseek-v4.1-flash" },
    { name: "null", config: {}, model: null, expected: "deepseek-v4.1-flash" },
    { name: "empty string", config: {}, model: "", expected: "deepseek-v4.1-flash" },
    { name: "blank string", config: {}, model: "   ", expected: "deepseek-v4.1-flash" },
    { name: "config.defaultModel beats the catalog default", config: { defaultModel: "kimi-k3.1-pro" }, model: undefined, expected: "kimi-k3.1-pro" },
    { name: "config.defaultModel is matched case-insensitively", config: { defaultModel: "KIMI-K3.1-PRO" }, model: undefined, expected: "kimi-k3.1-pro" },
    { name: "config.defaultModel outside the catalog is passed through", config: { defaultModel: "brand-new" }, model: undefined, expected: "brand-new" },
  ];
  for (const { name, config, model, expected } of cases) {
    await t.test(name, async () => {
      const upstream = fakeUpstream(() => new Response("{}", { status: 200 }));
      const { chat } = build({ config, upstream });
      const { res, promise } = invoke(chat, { body: { model, messages: [{ role: "user", content: "hi" }] } });
      await promise;
      assert.equal(res.state.status, 200);
      assert.equal(upstream.calls.length, 1);
      assert.equal(upstream.calls[0].body.model, expected);
      assert.deepEqual(upstream.calls[0].body.messages, [{ role: "user", content: "hi" }]);
    });
  }

  await t.test("no default at all: 503", async () => {
    const upstream = fakeUpstream(() => new Response("{}", { status: 200 }));
    const { chat } = build({ list: [], upstream });
    const { res, promise } = invoke(chat, { body: { messages: [] } });
    await promise;
    assert.equal(res.state.status, 503);
    assert.deepEqual(res.state.headers, { "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(res.text), { error: { message: "模型目录暂不可用", type: "api_error" } });
    assert.equal(upstream.calls.length, 0);
  });
});

test("an unknown model is 404 and never reaches the gateway", async (t) => {
  const cases = [
    { name: "unknown name", list: CATALOG, model: "gpt-4o", shown: "gpt-4o" },
    { name: "prefix is not a match", list: CATALOG, model: "qwen4", shown: "qwen4" },
    { name: "empty catalog", list: [], model: "Qwen4-Max", shown: "Qwen4-Max" },
    { name: "non-string", list: CATALOG, model: 123, shown: "123" },
  ];
  for (const { name, list, model, shown } of cases) {
    await t.test(name, async () => {
      const upstream = fakeUpstream(() => new Response("{}", { status: 200 }));
      const { chat } = build({ list, upstream });
      const { res, promise } = invoke(chat, { body: { model, messages: [] } });
      await promise;
      assert.equal(res.state.status, 404);
      assert.deepEqual(res.state.headers, { "Content-Type": "application/json" });
      assert.deepEqual(JSON.parse(res.text), {
        error: { message: `model '${shown}' not found`, type: "invalid_request_error", code: "model_not_found" },
      });
      assert.equal(res.state.ended, true);
      assert.equal(upstream.calls.length, 0);
    });
  }
});

test("upstream errors are returned in OpenAI error shape", async (t) => {
  const cases = [
    {
      name: "rate limit",
      error: new UpstreamError(429, "rate limited"),
      status: 429,
      body: { error: { message: "rate limited", type: "api_error" } },
    },
    {
      name: "content filter",
      error: new UpstreamError(403, "内容审核拦截", { code: "MODEL_CONTENT_FILTERED" }),
      status: 403,
      body: { error: { message: "内容审核拦截", type: "content_filter", code: "MODEL_CONTENT_FILTERED" } },
    },
    {
      name: "bad request",
      error: new UpstreamError(400, "bad parameter"),
      status: 400,
      body: { error: { message: "bad parameter", type: "api_error" } },
    },
    {
      name: "gateway failure",
      error: new UpstreamError(500, "boom"),
      status: 500,
      body: { error: { message: "boom", type: "api_error" } },
    },
    {
      name: "session expired while fetching the token",
      error: sessionExpired(),
      status: 503,
      body: { error: { message: "尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站", type: "api_error" } },
    },
    {
      name: "platform error keeps its status",
      error: Object.assign(new Error("模型未开通"), { name: "PlatformError", status: 403, code: 403 }),
      status: 403,
      body: { error: { message: "模型未开通", type: "api_error" } },
    },
    {
      name: "network failure",
      error: new TypeError("fetch failed"),
      status: 502,
      body: { error: { message: "fetch failed", type: "api_error" } },
    },
  ];
  for (const { name, error, status, body } of cases) {
    await t.test(name, async () => {
      const upstream = fakeUpstream(() => {
        throw error;
      });
      const { chat } = build({ upstream });
      const { res, promise } = invoke(chat, { body: { model: "deepseek-v4.1-flash", stream: true, messages: [] } });
      await promise;
      assert.equal(res.state.status, status);
      assert.deepEqual(res.state.headers, { "Content-Type": "application/json" }, "JSON, not SSE");
      assert.deepEqual(JSON.parse(res.text), body);
      assert.equal(res.state.ended, true);
      assert.equal(res.state.destroyed, false);
    });
  }
});

test("a 2xx body that is not JSON is a 502", async () => {
  const upstream = fakeUpstream(() => new Response("<html>bad gateway</html>", { status: 200 }));
  const { chat } = build({ upstream });
  const { res, promise } = invoke(chat, { body: { model: "deepseek-v4.1-flash", messages: [] } });
  await promise;
  assert.equal(res.state.status, 502);
  assert.deepEqual(JSON.parse(res.text), {
    error: { message: "upstream returned invalid JSON", type: "api_error" },
  });
});

test("disconnect while waiting for a non-streaming response writes nothing", async () => {
  const state = controlledStream();
  const upstream = fakeUpstream(() => new Response(state.stream, { status: 200 }));
  const { chat } = build({ upstream });
  const controller = new AbortController();

  const { res, promise } = invoke(chat, { body: { model: "deepseek-v4.1-flash", messages: [] }, signal: controller.signal });
  await tick();
  controller.abort();
  state.close(); // upstream cancels the body on abort; the text read then settles
  await promise;

  assert.equal(res.headersSent, false);
  assert.equal(res.state.destroyed, true);
  assert.equal(res.state.ended, false);
});

async function startRelay(t, upstream) {
  const lines = [];
  const server = createRelayServer({
    config: { key: "test-key", maxBodyBytes: 1 << 20, logBodies: false },
    routes: createOpenAiRoutes({ config: { defaultModel: null }, platform: fakePlatform(CATALOG), upstream }),
    log: (line) => lines.push(line),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${server.address().port}`, lines };
}

test("over real HTTP: models, non-streaming and streaming pass through byte for byte", async (t) => {
  const sse =
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n' +
    'data:{"choices":[{"delta":{"content":"你好"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"🌍"}}]}\n\ndata: [DONE]\n\n';
  const upstreamText = '{"id":"chatcmpl-1","created":1.0,"choices":[{"message":{"content":"你好"}}],"big":12345678901234567890}';
  const upstream = fakeUpstream((body) =>
    body.stream
      ? new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      : new Response(upstreamText, { status: 200, headers: { "Content-Type": "application/json" } }),
  );
  const { base } = await startRelay(t, upstream);
  const headers = { Authorization: "Bearer test-key", "Content-Type": "application/json" };
  const messages = [{ role: "user", content: "hi" }];

  const listed = await fetch(`${base}/v1/models`, { headers });
  assert.equal(listed.status, 200);
  assert.deepEqual(
    (await listed.json()).data.map((entry) => entry.id),
    ["Qwen4-Max", "deepseek-v4.1-flash", "kimi-k3.1-pro"],
  );

  const plain = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "qwen4-max", messages }),
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("content-type"), "application/json");
  assert.equal(await plain.text(), upstreamText);

  const streamed = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "qwen4-max", messages, stream: true }),
  });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(streamed.headers.get("cache-control"), "no-cache");
  assert.equal(streamed.headers.get("connection"), "keep-alive");
  assert.equal(await streamed.text(), sse);

  assert.equal(upstream.calls.length, 2);
  assert.equal(upstream.calls[0].body.model, "Qwen4-Max");
  assert.equal(upstream.calls[1].body.stream, true);
});

test("over real HTTP: a client that goes away cancels the upstream stream", async (t) => {
  const state = controlledStream();
  const upstream = fakeUpstream(() => new Response(state.stream, { status: 200 }));
  const { base } = await startRelay(t, upstream);
  const controller = new AbortController();

  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qwen4-max", messages: [], stream: true }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  state.push(encode("data: 1\n\n"));
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "data: 1\n\n");

  controller.abort();
  await waitFor(() => state.cancelled, "the upstream stream to be cancelled");
  await reader.cancel().catch(() => {});
});

test("over real HTTP: an upstream error keeps its status, an unknown model is 404", async (t) => {
  const upstream = fakeUpstream(() => {
    throw new UpstreamError(403, "内容审核拦截", { code: "MODEL_CONTENT_FILTERED" });
  });
  const { base } = await startRelay(t, upstream);
  const headers = { Authorization: "Bearer test-key", "Content-Type": "application/json" };

  const filtered = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "qwen4-max", messages: [] }),
  });
  assert.equal(filtered.status, 403);
  assert.deepEqual(await filtered.json(), {
    error: { message: "内容审核拦截", type: "content_filter", code: "MODEL_CONTENT_FILTERED" },
  });

  const unknown = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), {
    error: { message: "model 'gpt-4o' not found", type: "invalid_request_error", code: "model_not_found" },
  });
  assert.equal(upstream.calls.length, 1);
});
