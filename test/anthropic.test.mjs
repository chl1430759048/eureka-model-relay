// 子对话 C：anthropic.mjs 的测试。
// 只用 mock：不访问外网，不读真实会话，不依赖其他子对话的文件；e2e 用本机端口 0。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAnthropicRoutes } from "../src/anthropic.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------- 夹具 ----------

const CATALOG = [
  {
    code: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    defaultModel: true,
    contextWindow: 128000,
    maxOutputTokens: 8192,
    input: ["text"],
    protocol: "OPENAI_COMPATIBLE",
    reasoningEfforts: [],
    unsupportedParameters: [],
  },
  {
    code: "qwen4-max",
    displayName: "Qwen4 Max",
    defaultModel: false,
    contextWindow: 128000,
    maxOutputTokens: 4096,
    input: ["text", "image"],
    protocol: "OPENAI_COMPATIBLE",
    thinking: "BOTH",
    reasoningEfforts: ["LOW", "HIGH"],
    unsupportedParameters: [],
  },
  {
    code: "kimi-k3.1-pro",
    displayName: "Kimi K3.1 Pro",
    defaultModel: false,
    contextWindow: 256000,
    maxOutputTokens: 16384,
    input: ["text"],
    protocol: "OPENAI_COMPATIBLE",
    reasoningEfforts: [],
    unsupportedParameters: [],
  },
];

// 契约 6.1 的全部字段。
function fakeConfig(overrides = {}) {
  return {
    host: "127.0.0.1",
    port: 8787,
    key: "test-key",
    userDataDir: "C:\\unused",
    origin: "https://platform.example.test",
    mopassBaseUrl: "https://gateway.example.test/v1",
    defaultModel: null,
    anthropicModel: null,
    anthropicSmallModel: null,
    anthropicThinking: true,
    logBodies: false,
    maxBodyBytes: 33554432,
    allowNonLoopback: false,
    ...overrides,
  };
}

function fakePlatform(models = CATALOG) {
  return {
    models: () => models,
    defaultModel: () => models.find((m) => m.defaultModel) ?? models[0],
  };
}

function fakeUpstream(respond) {
  const calls = [];
  return {
    calls,
    chatCompletions(body, opts = {}) {
      calls.push({ body, signal: opts.signal });
      return Promise.resolve().then(() => respond(body, opts));
    },
  };
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (d, extra = {}) => ({ choices: [{ index: 0, delta: d, ...extra }] });

function streamResponse(chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
}

function textReply(content, extra = {}) {
  return jsonResponse({
    id: "chatcmpl-1",
    model: "deepseek-v4.1-flash-1017",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...extra,
  });
}

// 只暴露契约第 5 节允许的 res 方法；重复写头、end 之后写入都会抛错。
class FakeRes {
  #headersSent = false;
  #writableEnded = false;
  status = null;
  headers = null;
  flushed = false;
  destroyed = false;
  chunks = [];

  get headersSent() {
    return this.#headersSent;
  }

  get writableEnded() {
    return this.#writableEnded;
  }

  writeHead(status, headers) {
    if (this.#headersSent) throw new Error("writeHead called twice");
    this.status = status;
    this.headers = headers;
    this.#headersSent = true;
    return this;
  }

  flushHeaders() {
    this.flushed = true;
  }

  write(chunk) {
    if (this.#writableEnded) throw new Error("write after end");
    this.chunks.push(Buffer.from(chunk));
    return true;
  }

  end(chunk) {
    if (this.#writableEnded) throw new Error("end called twice");
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
    this.#writableEnded = true;
    return this;
  }

  destroy() {
    this.destroyed = true;
    this.#writableEnded = true;
    return this;
  }

  get text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  get json() {
    return JSON.parse(this.text);
  }

  get events() {
    return parseEvents(this.text);
  }

  get outline() {
    return outline(this.events);
  }
}

// 严格按 "event: <类型>\ndata: <JSON>\n\n" 解析，任何多余或缺失的行都会让断言失败。
function parseEvents(text) {
  assert.ok(text.length > 0, "响应不能为空");
  assert.ok(text.endsWith("\n\n"), `SSE 必须以空行结尾：${JSON.stringify(text.slice(-40))}`);
  const events = [];
  for (const frame of text.slice(0, -2).split("\n\n")) {
    const lines = frame.split("\n");
    assert.equal(lines.length, 2, `每个事件恰好两行：${JSON.stringify(frame)}`);
    assert.ok(lines[0].startsWith("event: "), `缺少 event 行：${JSON.stringify(frame)}`);
    assert.ok(lines[1].startsWith("data: "), `缺少 data 行：${JSON.stringify(frame)}`);
    const event = lines[0].slice("event: ".length);
    const data = JSON.parse(lines[1].slice("data: ".length));
    assert.equal(data.type, event, "data.type 必须和 event 名一致");
    events.push({ event, data });
  }
  return events;
}

function outline(events) {
  return events.map(({ event, data }) => {
    switch (event) {
      case "content_block_start":
        return `start:${data.content_block.type}#${data.index}`;
      case "content_block_delta":
        return `delta:${data.delta.type}#${data.index}`;
      case "content_block_stop":
        return `stop#${data.index}`;
      default:
        return event;
    }
  });
}

function setup({ respond, models, config } = {}) {
  const upstream = fakeUpstream(respond ?? (() => textReply("OK")));
  const routes = createAnthropicRoutes({ config: fakeConfig(config), platform: fakePlatform(models), upstream });
  return { routes, upstream };
}

async function invoke(routes, path, body, { signal } = {}) {
  const res = new FakeRes();
  const route = routes.find((r) => r.method === "POST" && r.path === path);
  assert.ok(route, `找不到路由 ${path}`);
  // 不传 req：处理器如果去读 req 会直接抛错。
  await route.handle({ res, url: new URL(`http://127.0.0.1${path}`), body, signal });
  return res;
}

async function post(body, options) {
  const { routes, upstream } = setup(options);
  const res = await invoke(routes, "/v1/messages", body);
  return { res, sent: upstream.calls[0]?.body, calls: upstream.calls };
}

const userText = (text) => ({ role: "user", content: text });

function withTimeout(promise, ms = 5000) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`超过 ${ms}ms 没有完成`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// 极简 HTTP 服务：直接把路由处理器接到真实 res 上（端口 0），客户端断开时中止 signal。
function startServer(routes) {
  const state = { handle: Promise.resolve(), writesAfterAbort: 0, error: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const route = routes.find((r) => r.method === req.method && r.path === url.pathname);
      if (!route) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const ac = new AbortController();
      let aborted = false;
      res.on("close", () => {
        if (!res.writableFinished) {
          aborted = true;
          ac.abort();
        }
      });
      const write = res.write.bind(res);
      res.write = (...args) => {
        if (aborted) state.writesAfterAbort += 1;
        return write(...args);
      };
      state.handle = (async () => {
        try {
          await route.handle({ res, url, body, signal: ac.signal });
        } catch (err) {
          state.error = err;
          if (!res.headersSent) res.writeHead(500);
        } finally {
          if (!res.writableEnded && !aborted) res.destroy();
        }
      })();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        state,
        async close() {
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

// 形状与契约 6.4 的 UpstreamError / 6.2 的 SessionExpiredError 一致。
class UpstreamError extends Error {
  constructor(status, message, { code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class SessionExpiredError extends Error {}

// ---------- 路由 ----------

test("路由：只有 POST /v1/messages 与 POST /v1/messages/count_tokens，都要求本地 key", () => {
  const { routes } = setup();
  assert.deepStrictEqual(
    routes.map((r) => `${r.method} ${r.path}`),
    ["POST /v1/messages", "POST /v1/messages/count_tokens"],
  );
  for (const route of routes) {
    assert.equal(typeof route.handle, "function");
    assert.notEqual(route.public, true);
  }
});

test("参数缺失时 createAnthropicRoutes 抛错", () => {
  assert.throws(() => createAnthropicRoutes({}), TypeError);
  assert.throws(() => createAnthropicRoutes(), TypeError);
});

// ---------- 请求转换 ----------

test("请求转换：system 字符串原样成一条 system 消息；不传 system 就没有 system 消息", async () => {
  const withSystem = await post({
    model: "claude-sonnet-4-5",
    system: "你是助手。",
    max_tokens: 100,
    messages: [userText("你好")],
  });
  assert.deepStrictEqual(withSystem.sent, {
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: "你是助手。" },
      { role: "user", content: "你好" },
    ],
    max_tokens: 100,
  });

  const without = await post({ messages: [userText("你好")] });
  assert.deepStrictEqual(without.sent.messages, [{ role: "user", content: "你好" }]);
});

test("请求转换：system 文本块数组拼成一条，非文本块忽略", async () => {
  const { sent } = await post({
    system: [
      { type: "text", text: "第一条" },
      { type: "text", text: "第二条", cache_control: { type: "ephemeral" } },
      { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
    ],
    messages: [userText("嗨")],
  });
  assert.deepStrictEqual(sent.messages, [
    { role: "system", content: "第一条\n第二条" },
    { role: "user", content: "嗨" },
  ]);
});

test("请求转换：字符串 content 原样；纯文本块压成字符串，多块用换行连接", async () => {
  const { sent } = await post({
    messages: [
      userText("原样"),
      { role: "assistant", content: [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }] },
      { role: "user", content: [{ type: "text", text: "块" }] },
    ],
  });
  assert.deepStrictEqual(sent.messages, [
    { role: "user", content: "原样" },
    { role: "assistant", content: "第一段\n第二段" },
    { role: "user", content: "块" },
  ]);
});

test("请求转换：图片块 → image_url（base64 与 url），顺序保留", async () => {
  const { sent } = await post({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAB" } },
          { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
          { type: "image", source: { type: "file", file_id: "f_1" } },
          { type: "text", text: "然后呢" },
        ],
      },
    ],
  });
  assert.deepStrictEqual(sent.messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAB" } },
        { type: "image_url", image_url: { url: "https://example.com/a.png" } },
        { type: "text", text: "然后呢" },
      ],
    },
  ]);
});

test("请求转换：assistant 的 tool_use 汇总成 tool_calls，user 的 tool_result 拆成 tool 消息", async () => {
  const { sent } = await post({
    messages: [
      userText("北京天气"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "应该调工具", signature: "sig" },
          { type: "text", text: "我查一下。" },
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "北京" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [
              { type: "text", text: "晴" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAB" } },
            ],
          },
          { type: "tool_result", tool_use_id: "toolu_2", content: "25℃" },
          { type: "text", text: "再查上海" },
        ],
      },
    ],
  });
  assert.deepStrictEqual(sent.messages, [
    { role: "user", content: "北京天气" },
    {
      role: "assistant",
      content: "我查一下。",
      tool_calls: [
        { id: "toolu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } },
      ],
    },
    { role: "tool", tool_call_id: "toolu_1", content: "晴" },
    { role: "tool", tool_call_id: "toolu_2", content: "25℃" },
    { role: "user", content: "再查上海" },
  ]);
});

test("请求转换：只有 tool_use 的 assistant 消息 content 为空串；只有 tool_result 的 user 消息不再产生 user 消息", async () => {
  const { sent } = await post({
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "now", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "12:00" }] }] },
    ],
  });
  assert.deepStrictEqual(sent.messages, [
    { role: "assistant", content: "", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "now", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "toolu_1", content: "12:00" },
  ]);
});

test("请求转换：thinking / redacted_thinking / 未知块丢弃，只剩未知块的消息整条丢弃", async () => {
  const { sent } = await post({
    messages: [
      {
        role: "user",
        content: [
          { type: "thinking", thinking: "不该出现", signature: "s" },
          { type: "redacted_thinking", data: "x" },
          { type: "server_tool_use", id: "x", name: "web_search" },
          { type: "text", text: "可见" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "想法", signature: "s" }, { type: "text", text: "回答" }],
      },
      { role: "user", content: [{ type: "weird_block", foo: 1 }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "只有思考", signature: "s" }] },
      userText("结尾"),
    ],
  });
  assert.deepStrictEqual(sent.messages, [
    { role: "user", content: "可见" },
    { role: "assistant", content: "回答" },
    { role: "user", content: "结尾" },
  ]);
});

test("请求转换：tools → function 列表，没有 input_schema 的服务端工具丢弃", async () => {
  const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
  const { sent } = await post({
    messages: [userText("x")],
    tools: [
      { name: "get_weather", description: "查天气", input_schema: schema, cache_control: { type: "ephemeral" } },
      { type: "web_search_20250305", name: "web_search", max_uses: 5 },
      { name: "no_desc", input_schema: { type: "object" } },
    ],
  });
  assert.deepStrictEqual(sent.tools, [
    { type: "function", function: { name: "get_weather", description: "查天气", parameters: schema } },
    { type: "function", function: { name: "no_desc", description: "", parameters: { type: "object" } } },
  ]);
  assert.equal(sent.tools[0].function.parameters, schema, "input_schema 原样作为 parameters");
  assert.ok(!("tool_choice" in sent), "没传 tool_choice 就不发");
});

test("请求转换：tools 全部被丢弃时不发 tools，也不发 tool_choice", async () => {
  const { sent } = await post({
    messages: [userText("x")],
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    tool_choice: { type: "auto" },
  });
  assert.ok(!("tools" in sent));
  assert.ok(!("tool_choice" in sent));
});

test("请求转换：tool_choice 映射", async (t) => {
  const cases = [
    [{ type: "auto" }, "auto"],
    [{ type: "any" }, "required"],
    [{ type: "tool", name: "get_weather" }, { type: "function", function: { name: "get_weather" } }],
    [{ type: "none" }, "none"],
    [undefined, undefined],
    [{ type: "wat" }, undefined],
  ];
  for (const [choice, expected] of cases) {
    await t.test(`${JSON.stringify(choice)} → ${JSON.stringify(expected)}`, async () => {
      const { sent } = await post({
        messages: [userText("x")],
        tools: [{ name: "get_weather", input_schema: { type: "object" } }],
        tool_choice: choice,
      });
      if (expected === undefined) assert.ok(!("tool_choice" in sent));
      else assert.deepStrictEqual(sent.tool_choice, expected);
    });
  }
});

test("请求转换：max_tokens 缺失取 4096，超过目录 maxOutputTokens 截断", async (t) => {
  const tiny = [{ code: "tiny", displayName: "Tiny", defaultModel: true, contextWindow: 8000, maxOutputTokens: 1024, input: ["text"], protocol: "OPENAI_COMPATIBLE", reasoningEfforts: [], unsupportedParameters: [] }];

  await t.test("缺失 → 4096", async () => {
    const { sent } = await post({ messages: [userText("x")] });
    assert.equal(sent.max_tokens, 4096);
  });

  await t.test("缺失且 4096 超过上限 → 截到上限", async () => {
    const { sent } = await post({ messages: [userText("x")] }, { models: tiny });
    assert.equal(sent.max_tokens, 1024);
  });

  await t.test("超过上限 → 截到上限", async () => {
    const { sent } = await post({ model: "deepseek-v4.1-flash", max_tokens: 999999, messages: [userText("x")] });
    assert.equal(sent.max_tokens, 8192);
  });

  await t.test("未超过上限 → 原样", async () => {
    const { sent } = await post({ model: "qwen4-max", max_tokens: 100, messages: [userText("x")] });
    assert.equal(sent.max_tokens, 100);
  });

  await t.test("非法值按缺失处理", async () => {
    for (const max_tokens of ["abc", -1, 0, null]) {
      const { sent } = await post({ max_tokens, messages: [userText("x")] });
      assert.equal(sent.max_tokens, 4096, `max_tokens=${JSON.stringify(max_tokens)}`);
    }
  });
});

test("请求转换：thinking 开关", async (t) => {
  await t.test("enabled → reasoning_effort: high", async () => {
    const { sent } = await post({ model: "qwen4-max", thinking: { type: "enabled", budget_tokens: 2048 }, messages: [userText("x")] });
    assert.equal(sent.reasoning_effort, "high");
    assert.ok(!("thinking" in sent));
  });

  await t.test("disabled + deepseek → thinking: {type: disabled}", async () => {
    const { sent } = await post({ model: "deepseek-v4.1-flash", thinking: { type: "disabled" }, messages: [userText("x")] });
    assert.deepStrictEqual(sent.thinking, { type: "disabled" });
    assert.ok(!("reasoning_effort" in sent));
  });

  await t.test("disabled + 其他模型 → 不发任何思考参数", async () => {
    const { sent } = await post({ model: "qwen4-max", thinking: { type: "disabled" }, messages: [userText("x")] });
    assert.ok(!("thinking" in sent));
    assert.ok(!("reasoning_effort" in sent));
  });

  await t.test("未传 → 不发任何思考参数", async () => {
    const { sent } = await post({ model: "deepseek-v4.1-flash", messages: [userText("x")] });
    assert.ok(!("thinking" in sent));
    assert.ok(!("reasoning_effort" in sent));
  });
});

test("请求转换：temperature / top_p / stop_sequences 透传，metadata 等丢弃", async () => {
  const { sent } = await post({
    model: "claude-x",
    max_tokens: 50,
    temperature: 0,
    top_p: 0.9,
    stop_sequences: ["END", "\n\n"],
    top_k: 40,
    metadata: { user_id: "u1" },
    service_tier: "auto",
    cache_control: { type: "ephemeral" },
    messages: [userText("x")],
  });
  assert.deepStrictEqual(sent, {
    model: "deepseek-v4.1-flash",
    messages: [{ role: "user", content: "x" }],
    max_tokens: 50,
    temperature: 0,
    top_p: 0.9,
    stop: ["END", "\n\n"],
  });
});

test("请求转换：stream 透传，流式时补 stream_options.include_usage", async (t) => {
  await t.test("非流式不加", async () => {
    const { sent } = await post({ messages: [userText("x")] });
    assert.ok(!("stream" in sent));
    assert.ok(!("stream_options" in sent));
  });

  await t.test("流式补 include_usage", async () => {
    const { sent } = await post(
      { stream: true, messages: [userText("x")] },
      { respond: () => streamResponse([sse(delta({ content: "x" }, { finish_reason: "stop" }))]) },
    );
    assert.equal(sent.stream, true);
    assert.deepStrictEqual(sent.stream_options, { include_usage: true });
  });
});

test("请求校验：messages 缺失或为空 → 400，不调上游", async (t) => {
  for (const body of [undefined, null, {}, { messages: [] }, { messages: "hi" }]) {
    await t.test(JSON.stringify(body ?? null), async () => {
      const { routes, upstream } = setup();
      const res = await invoke(routes, "/v1/messages", body);
      assert.equal(res.status, 400);
      assert.equal(res.headers["Content-Type"], "application/json");
      assert.deepStrictEqual(res.json, {
        type: "error",
        error: { type: "invalid_request_error", message: "messages 必须是非空数组" },
      });
      assert.equal(upstream.calls.length, 0);
    });
  }
});

// ---------- 非流式响应 ----------

test("非流式：纯文本响应的完整形状", async () => {
  const { res } = await post(
    { model: "claude-sonnet-4-5", max_tokens: 100, messages: [userText("你好")] },
    {
      respond: () =>
        jsonResponse({
          id: "chatcmpl-abc",
          model: "deepseek-v4.1-flash-1017",
          choices: [{ index: 0, message: { role: "assistant", content: "你好！" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
        }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.equal(res.writableEnded, true);
  const body = res.json;
  assert.match(body.id, /^msg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepStrictEqual(
    { ...body, id: "msg_ID" },
    {
      id: "msg_ID",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: "你好！" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 },
    },
  );
});

test("非流式：id 每次不同，model 回显请求里的名字而不是上游型号", async () => {
  const a = await post({ model: "claude-opus-4-5", messages: [userText("x")] });
  const b = await post({ model: "claude-opus-4-5", messages: [userText("x")] });
  assert.notEqual(a.res.json.id, b.res.json.id);
  assert.equal(a.res.json.model, "claude-opus-4-5");
});

test("非流式：thinking 块在 text 之前，带 signature", async () => {
  const { res } = await post(
    { messages: [userText("x")] },
    {
      respond: () =>
        jsonResponse({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "答案", reasoning_content: "推理过程", reasoning: "推理过程" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
    },
  );
  assert.deepStrictEqual(res.json.content, [
    { type: "thinking", thinking: "推理过程", signature: "eureka-relay" },
    { type: "text", text: "答案" },
  ]);
});

test("非流式：anthropicThinking 为假时不输出 thinking 块", async () => {
  const { res } = await post(
    { messages: [userText("x")] },
    {
      config: { anthropicThinking: false },
      respond: () =>
        jsonResponse({
          choices: [{ index: 0, message: { role: "assistant", content: "答案", reasoning_content: "推理过程" }, finish_reason: "stop" }],
        }),
    },
  );
  assert.deepStrictEqual(res.json.content, [{ type: "text", text: "答案" }]);
});

test("非流式：工具调用 → tool_use 块，arguments 解析失败时 input 为 {}", async () => {
  const { res } = await post(
    { messages: [userText("x")] },
    {
      respond: () =>
        jsonResponse({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } },
                  { id: "call_2", type: "function", function: { name: "broken", arguments: "{不是 JSON" } },
                  { id: "call_3", type: "function", function: { name: "empty" } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        }),
    },
  );
  const body = res.json;
  assert.deepStrictEqual(body.content, [
    { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "北京" } },
    { type: "tool_use", id: "call_2", name: "broken", input: {} },
    { type: "tool_use", id: "call_3", name: "empty", input: {} },
  ]);
  assert.equal(body.stop_reason, "tool_use");
});

test("非流式：stop_reason 映射", async (t) => {
  const cases = [
    ["stop", "end_turn"],
    ["length", "max_tokens"],
    ["tool_calls", "tool_use"],
    ["content_filter", "refusal"],
    ["function_call", "end_turn"],
    [null, "end_turn"],
  ];
  for (const [finish, expected] of cases) {
    await t.test(`${JSON.stringify(finish)} → ${expected}`, async () => {
      const { res } = await post(
        { messages: [userText("x")] },
        { respond: () => jsonResponse({ choices: [{ index: 0, message: { content: "x" }, finish_reason: finish }] }) },
      );
      assert.equal(res.json.stop_reason, expected);
      assert.equal(res.json.stop_sequence, null);
    });
  }
});

test("非流式：上游没有 usage 时全部按 0；content 为空串或缺失时不产生 text 块", async () => {
  const { res } = await post(
    { messages: [userText("x")] },
    { respond: () => jsonResponse({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] }) },
  );
  assert.deepStrictEqual(res.json.content, []);
  assert.deepStrictEqual(res.json.usage, {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  });
});

test("非流式：上游 JSON 无法解析 → 502 api_error", async () => {
  const { res } = await post(
    { messages: [userText("x")] },
    { respond: () => new Response("<html>oops</html>", { status: 200, headers: { "Content-Type": "text/json" } }) },
  );
  assert.equal(res.status, 502);
  assert.deepStrictEqual(res.json, {
    type: "error",
    error: { type: "api_error", message: "上游响应不是合法 JSON" },
  });
});

// ---------- 流式响应 ----------

test("流式：纯文本的完整事件序列", async () => {
  const { res, sent } = await post(
    { model: "claude-sonnet-4-5", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          sse({ id: "1", choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }] }),
          sse(delta({ content: "lo" })),
          sse(delta({}, { finish_reason: "stop" })),
          sse({
            choices: [],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
          }),
          "data: [DONE]\n\n",
        ]),
    },
  );
  assert.equal(sent.stream, true);
  assert.equal(res.status, 200);
  assert.equal(res.flushed, true);
  assert.equal(res.headers["Content-Type"], "text/event-stream; charset=utf-8");
  assert.equal(res.headers["Cache-Control"], "no-cache");
  assert.equal(res.headers.Connection, "keep-alive");
  assert.equal(res.writableEnded, true);

  const events = res.events;
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:text#0",
    "delta:text_delta#0",
    "delta:text_delta#0",
    "stop#0",
    "message_delta",
    "message_stop",
  ]);

  const start = events[0].data.message;
  assert.match(start.id, /^msg_[0-9a-f-]{36}$/);
  assert.deepStrictEqual(
    { ...start, id: "msg_ID" },
    {
      id: "msg_ID",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  );
  assert.deepStrictEqual(events[1].data, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  assert.deepStrictEqual(events[2].data, {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "Hel" },
  });
  assert.deepStrictEqual(events[3].data, {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "lo" },
  });
  assert.deepStrictEqual(events[4].data, { type: "content_block_stop", index: 0 });
  assert.deepStrictEqual(events[5].data, {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4 },
  });
  assert.deepStrictEqual(events[6].data, { type: "message_stop" });
});

test("流式：原始字节严格是 event/data/空行，data.type 与 event 名一致", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    { respond: () => streamResponse([sse(delta({ content: "OK" }, { finish_reason: "stop" }))]) },
  );
  const expected =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ID","type":"message","role":"assistant","model":"claude-x","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":1,"output_tokens":0,"cache_read_input_tokens":0}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  assert.equal(res.text.replace(/"id":"msg_[^"]+"/, '"id":"msg_ID"'), expected);
});

test("流式：思考 + 文本，thinking 块关闭前发 signature_delta", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          sse(delta({ reasoning_content: "想" })),
          sse(delta({ reasoning_content: "一下" })),
          sse(delta({ content: "答" })),
          sse(delta({ content: "案" }, { finish_reason: "stop" })),
          sse({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } }),
          "data: [DONE]\n\n",
        ]),
    },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:thinking#0",
    "delta:thinking_delta#0",
    "delta:thinking_delta#0",
    "delta:signature_delta#0",
    "stop#0",
    "start:text#1",
    "delta:text_delta#1",
    "delta:text_delta#1",
    "stop#1",
    "message_delta",
    "message_stop",
  ]);
  const events = res.events;
  assert.deepStrictEqual(events[1].data.content_block, { type: "thinking", thinking: "" });
  assert.deepStrictEqual(events[2].data.delta, { type: "thinking_delta", thinking: "想" });
  assert.deepStrictEqual(events[3].data.delta, { type: "thinking_delta", thinking: "一下" });
  assert.deepStrictEqual(events[4].data.delta, { type: "signature_delta", signature: "eureka-relay" });
  assert.deepStrictEqual(events[7].data.delta, { type: "text_delta", text: "答" });
  assert.deepStrictEqual(events[8].data.delta, { type: "text_delta", text: "案" });
  assert.equal(events[10].data.delta.stop_reason, "end_turn");
  assert.deepStrictEqual(events[10].data.usage, { input_tokens: 9, output_tokens: 4, cache_read_input_tokens: 0 });
});

test("流式：reasoning 字段与 reasoning_content 等价；anthropicThinking 为假时不发 thinking 事件", async (t) => {
  await t.test("reasoning 字段", async () => {
    const { res } = await post(
      { model: "claude-x", stream: true, messages: [userText("Hi")] },
      { respond: () => streamResponse([sse(delta({ reasoning: "想" })), sse(delta({ content: "答" }, { finish_reason: "stop" }))]) },
    );
    assert.deepStrictEqual(res.outline, [
      "message_start",
      "start:thinking#0",
      "delta:thinking_delta#0",
      "delta:signature_delta#0",
      "stop#0",
      "start:text#1",
      "delta:text_delta#1",
      "stop#1",
      "message_delta",
      "message_stop",
    ]);
  });

  await t.test("anthropicThinking 为假", async () => {
    const { res } = await post(
      { model: "claude-x", stream: true, messages: [userText("Hi")] },
      {
        config: { anthropicThinking: false },
        respond: () =>
          streamResponse([
            sse(delta({ reasoning_content: "想" })),
            sse(delta({ content: "答" }, { finish_reason: "stop" })),
          ]),
      },
    );
    assert.deepStrictEqual(res.outline, [
      "message_start",
      "start:text#0",
      "delta:text_delta#0",
      "stop#0",
      "message_delta",
      "message_stop",
    ]);
  });
});

test("流式：工具调用分片按 index 跟踪，每个工具一个块", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          sse(delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }] })),
          sse(delta({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] })),
          sse(delta({ tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] })),
          sse(delta({ tool_calls: [{ index: 1, id: "call_2", function: { name: "now", arguments: "{}" } }] })),
          sse(delta({}, { finish_reason: "tool_calls" })),
          "data: [DONE]\n\n",
        ]),
    },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:tool_use#0",
    "delta:input_json_delta#0",
    "delta:input_json_delta#0",
    "stop#0",
    "start:tool_use#1",
    "delta:input_json_delta#1",
    "stop#1",
    "message_delta",
    "message_stop",
  ]);
  const events = res.events;
  assert.deepStrictEqual(events[1].data, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "call_1", name: "get_weather", input: {} },
  });
  assert.deepStrictEqual(events[2].data.delta, { type: "input_json_delta", partial_json: '{"city":' });
  assert.deepStrictEqual(events[3].data.delta, { type: "input_json_delta", partial_json: '"北京"}' });
  assert.deepStrictEqual(events[5].data.content_block, { type: "tool_use", id: "call_2", name: "now", input: {} });
  assert.deepStrictEqual(events[6].data.delta, { type: "input_json_delta", partial_json: "{}" });
  assert.equal(events[8].data.delta.stop_reason, "tool_use");
});

test("流式：文本之后来工具调用，先关闭 text 块；工具调用缺 id 时生成 toolu_", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          sse(delta({ content: "我查一下" })),
          sse(delta({ tool_calls: [{ index: 0, function: { name: "get_weather", arguments: '{"city":"上海"}' } }] })),
          sse(delta({}, { finish_reason: "tool_calls" })),
        ]),
    },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:text#0",
    "delta:text_delta#0",
    "stop#0",
    "start:tool_use#1",
    "delta:input_json_delta#1",
    "stop#1",
    "message_delta",
    "message_stop",
  ]);
  const block = res.events[4].data.content_block;
  assert.match(block.id, /^toolu_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepStrictEqual({ ...block, id: "toolu_ID" }, { type: "tool_use", id: "toolu_ID", name: "get_weather", input: {} });
});

test("流式：data: 后无空格、[DONE]、usage 单独一片都能处理", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          'data:{"choices":[{"delta":{"content":"无空格"}}]}\n\n',
          'data:{"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
          "data:[DONE]\n\n",
        ]),
    },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:text#0",
    "delta:text_delta#0",
    "stop#0",
    "message_delta",
    "message_stop",
  ]);
  const events = res.events;
  assert.deepStrictEqual(events[2].data.delta, { type: "text_delta", text: "无空格" });
  assert.equal(events[4].data.delta.stop_reason, "max_tokens");
  assert.deepStrictEqual(events[4].data.usage, { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 0 });
});

test("流式：finish_reason 与 usage 分在不同的片里", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    {
      respond: () =>
        streamResponse([
          sse(delta({ content: "A" })),
          sse(delta({}, { finish_reason: "length" })),
          sse({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
          "data: [DONE]\n\n",
        ]),
    },
  );
  const last = res.events.at(-2).data;
  assert.equal(last.delta.stop_reason, "max_tokens");
  assert.deepStrictEqual(last.usage, { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0 });
});

test("流式：没有收到 finish_reason 就结束时 stop_reason 用 end_turn，usage 用估算值", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    { respond: () => streamResponse([sse(delta({ content: "半句" })), "data: [DONE]\n\n"]) },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:text#0",
    "delta:text_delta#0",
    "stop#0",
    "message_delta",
    "message_stop",
  ]);
  assert.deepStrictEqual(res.events.at(-2).data, {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0 },
  });
});

test("流式：上游一个 data 事件都没有时也给出完整的空消息", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    { respond: () => streamResponse(["data: [DONE]\n\n"]) },
  );
  assert.deepStrictEqual(res.outline, ["message_start", "message_delta", "message_stop"]);
  assert.equal(res.events[1].data.delta.stop_reason, "end_turn");
});

test("流式：分片落在行中间、多字节字符中间、CRLF、注释行、多行 data 都能解析", async () => {
  const full =
    ": keep-alive\n\n" +
    'event: message\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n' +
    'data:{"choices":[{"delta":{"content":\r\ndata: "世界"}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]";
  const bytes = encoder.encode(full);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.subarray(i, i + 7));

  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    { respond: () => streamResponse(chunks) },
  );
  assert.deepStrictEqual(res.outline, [
    "message_start",
    "start:text#0",
    "delta:text_delta#0",
    "delta:text_delta#0",
    "stop#0",
    "message_delta",
    "message_stop",
  ]);
  assert.deepStrictEqual(res.events[2].data.delta, { type: "text_delta", text: "你好" });
  assert.deepStrictEqual(res.events[3].data.delta, { type: "text_delta", text: "世界" });
});

test("流式：上游中途报错 → event: error 后结束，不再发 message_stop", async (t) => {
  await t.test("读取上游流抛错", async () => {
    // 第二次拉取时才让流出错，这样第一片已经交给处理器。
    let step = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (step === 0) {
          step += 1;
          controller.enqueue(encoder.encode(sse(delta({ content: "半句" }))));
          return;
        }
        controller.error(new Error("connection reset by peer"));
      },
    });
    const { routes } = setup({ respond: () => new Response(body, { status: 200 }) });
    const res = await invoke(routes, "/v1/messages", { model: "claude-x", stream: true, messages: [userText("Hi")] });

    assert.equal(res.status, 200);
    assert.deepStrictEqual(res.outline, ["message_start", "start:text#0", "delta:text_delta#0", "error"]);
    assert.deepStrictEqual(res.events.at(-1).data, {
      type: "error",
      error: { type: "api_error", message: "connection reset by peer" },
    });
    assert.equal(res.writableEnded, true);
  });

  await t.test("上游在流里发来 error 对象", async () => {
    const { res } = await post(
      { model: "claude-x", stream: true, messages: [userText("Hi")] },
      { respond: () => streamResponse([sse(delta({ content: "半句" })), sse({ error: { message: "gateway exploded", message_zh: "网关炸了", code: "x" } })]) },
    );
    assert.deepStrictEqual(res.outline, ["message_start", "start:text#0", "delta:text_delta#0", "error"]);
    assert.deepStrictEqual(res.events.at(-1).data, {
      type: "error",
      error: { type: "api_error", message: "网关炸了" },
    });
  });

  await t.test("上游发来无法解析的 data", async () => {
    const { res } = await post(
      { model: "claude-x", stream: true, messages: [userText("Hi")] },
      { respond: () => streamResponse(["data: {不是 JSON\n\n"]) },
    );
    assert.deepStrictEqual(res.outline, ["message_start", "error"]);
    assert.equal(res.events.at(-1).data.error.message, "上游流数据无法解析");
  });
});

test("流式：客户端中止后取消上游流，不再写任何事件", async () => {
  const ac = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse(delta({ content: "开头" }))));
    },
    pull() {
      ac.abort(); // 第二次拉取时客户端断开
    },
    cancel() {
      cancelled = true;
    },
  });
  const { routes, upstream } = setup({ respond: () => new Response(body, { status: 200 }) });
  const res = await invoke(
    routes,
    "/v1/messages",
    { model: "claude-x", stream: true, messages: [userText("Hi")] },
    { signal: ac.signal },
  );

  assert.equal(upstream.calls[0].signal, ac.signal, "signal 原样传给上游");
  assert.equal(cancelled, true);
  assert.deepStrictEqual(res.outline, ["message_start", "start:text#0", "delta:text_delta#0"]);
  assert.equal(res.writableEnded, false);
  assert.equal(res.destroyed, false);
});

// ---------- count_tokens ----------

test("count_tokens：system + messages 的文本字符数 / 3 向上取整", async () => {
  const { routes, upstream } = setup();
  const res = await invoke(routes, "/v1/messages/count_tokens", {
    model: "claude-x",
    system: "You are helpful.", // 16
    messages: [userText("Hello")], // 5 → 21 → 7
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.deepStrictEqual(res.json, { input_tokens: 7 });
  assert.equal(upstream.calls.length, 0, "count_tokens 不调上游");
});

test("count_tokens：tools 的 name / description / input_schema 都计入", async () => {
  const { routes } = setup();
  const res = await invoke(routes, "/v1/messages/count_tokens", {
    system: "You are helpful.", // 16
    messages: [userText("Hello")], // 5
    tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object", properties: {} } }], // 11 + 11 + 33
  });
  assert.deepStrictEqual(res.json, { input_tokens: 26 }); // ceil(76 / 3)
});

test("count_tokens：tool_use 与 tool_result 计入，thinking 与图片不计入", async () => {
  const { routes } = setup();
  const res = await invoke(routes, "/v1/messages/count_tokens", {
    messages: [
      userText("北京天气怎么样？"), // 8
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "不该计入", signature: "s" },
          { type: "text", text: "查一下" }, // 3
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "北京" } }, // 11 + 13
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "晴，25℃" }, // 5
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAB" } },
        ],
      },
    ],
  });
  assert.deepStrictEqual(res.json, { input_tokens: 14 }); // ceil(40 / 3)
});

test("count_tokens：没有文本时为 0；目录为空也照常返回", async () => {
  const { routes } = setup({ models: [] });
  const res = await invoke(routes, "/v1/messages/count_tokens", { model: "claude-x", messages: [userText("")] });
  assert.equal(res.status, 200);
  assert.deepStrictEqual(res.json, { input_tokens: 0 });
});

test("count_tokens：与流式 message_start 的 input_tokens 估算一致", async () => {
  const body = {
    model: "claude-x",
    system: [{ type: "text", text: "You are helpful." }],
    messages: [userText("Hello")],
    tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object", properties: {} } }],
  };
  const counted = await invoke(setup().routes, "/v1/messages/count_tokens", body);
  const streamed = await post(
    { ...body, stream: true },
    { respond: () => streamResponse([sse(delta({ content: "x" }, { finish_reason: "stop" }))]) },
  );
  assert.equal(counted.json.input_tokens, 26);
  assert.equal(streamed.res.events[0].data.message.usage.input_tokens, 26);
});

test("count_tokens：messages 缺失或为空 → 400", async () => {
  const { routes } = setup();
  for (const body of [undefined, {}, { messages: [] }]) {
    const res = await invoke(routes, "/v1/messages/count_tokens", body);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.type, "invalid_request_error");
  }
});

// ---------- 模型解析 ----------

test("模型解析：claude 名字 → 目录默认模型", async () => {
  const { sent } = await post({ model: "claude-sonnet-4-5-20250929", messages: [userText("x")] });
  assert.equal(sent.model, "deepseek-v4.1-flash");
});

test("模型解析：haiku → anthropicSmallModel", async () => {
  const { sent } = await post(
    { model: "claude-haiku-4-5-20251001", messages: [userText("x")] },
    { config: { anthropicSmallModel: "kimi-k3.1-pro", anthropicModel: "qwen4-max" } },
  );
  assert.equal(sent.model, "kimi-k3.1-pro");
});

test("模型解析：haiku 未配 small → 默认模型（defaultModel > 目录默认），不看 anthropicModel", async (t) => {
  await t.test("只有 anthropicModel 时用目录默认", async () => {
    const { sent } = await post({ model: "claude-haiku-4-5-20251001", messages: [userText("x")] }, { config: { anthropicModel: "qwen4-max" } });
    assert.equal(sent.model, "deepseek-v4.1-flash");
  });

  await t.test("配了 defaultModel 时用 defaultModel", async () => {
    const { sent } = await post(
      { model: "claude-haiku-4-5-20251001", messages: [userText("x")] },
      { config: { anthropicModel: "qwen4-max", defaultModel: "kimi-k3.1-pro" } },
    );
    assert.equal(sent.model, "kimi-k3.1-pro");
  });
});

test("模型解析：目录 code 精确匹配（不区分大小写）优先于回退", async (t) => {
  await t.test("大写也能匹配", async () => {
    const { sent } = await post({ model: "QWEN4-MAX", messages: [userText("x")] }, { config: { anthropicModel: "kimi-k3.1-pro" } });
    assert.equal(sent.model, "qwen4-max");
  });

  await t.test("名字里带 haiku 的目录 code 也算精确匹配", async () => {
    const models = [...CATALOG, { ...CATALOG[1], code: "qwen-haiku-mini", defaultModel: false }];
    const { sent } = await post({ model: "qwen-haiku-mini", messages: [userText("x")] }, { models, config: { anthropicSmallModel: "kimi-k3.1-pro" } });
    assert.equal(sent.model, "qwen-haiku-mini");
  });

  await t.test("deepseek 精确匹配", async () => {
    const { sent } = await post({ model: "deepseek-v4.1-flash", messages: [userText("x")] }, { config: { anthropicModel: "qwen4-max" } });
    assert.equal(sent.model, "deepseek-v4.1-flash");
  });
});

test("模型解析：其他名字 → anthropicModel > defaultModel > 目录默认", async (t) => {
  await t.test("anthropicModel", async () => {
    const { sent } = await post(
      { model: "claude-opus-4-5", messages: [userText("x")] },
      { config: { anthropicModel: "qwen4-max", defaultModel: "kimi-k3.1-pro" } },
    );
    assert.equal(sent.model, "qwen4-max");
  });

  await t.test("defaultModel", async () => {
    const { sent } = await post({ model: "claude-opus-4-5", messages: [userText("x")] }, { config: { defaultModel: "kimi-k3.1-pro" } });
    assert.equal(sent.model, "kimi-k3.1-pro");
  });

  await t.test("都没配 → 目录默认", async () => {
    const { sent } = await post({ model: "claude-opus-4-5", messages: [userText("x")] });
    assert.equal(sent.model, "deepseek-v4.1-flash");
  });

  await t.test("未传 model → 目录默认", async () => {
    const { sent } = await post({ messages: [userText("x")] });
    assert.equal(sent.model, "deepseek-v4.1-flash");
  });
});

test("模型解析：目录为空 → 503，不调上游", async () => {
  const { routes, upstream } = setup({ models: [] });
  const res = await invoke(routes, "/v1/messages", { model: "claude-x", messages: [userText("x")] });
  assert.equal(res.status, 503);
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.deepStrictEqual(res.json, {
    type: "error",
    error: { type: "api_error", message: "模型目录暂不可用" },
  });
  assert.equal(upstream.calls.length, 0);
});

test("模型解析：配置的模型名不在目录里 → 原样发给上游，不截断 max_tokens", async () => {
  const { sent } = await post(
    { model: "claude-x", max_tokens: 999999, messages: [userText("x")] },
    { config: { anthropicModel: "not-in-catalog" } },
  );
  assert.equal(sent.model, "not-in-catalog");
  assert.equal(sent.max_tokens, 999999);
});

// ---------- 上游错误映射 ----------

test("上游错误：状态码 → Anthropic 错误类型，HTTP 状态用上游状态", async (t) => {
  const cases = [
    [400, "invalid_request_error"],
    [401, "authentication_error"],
    [403, "permission_error"],
    [404, "not_found_error"],
    [429, "rate_limit_error"],
    [500, "api_error"],
    [502, "api_error"],
    [418, "api_error"],
  ];
  for (const [status, type] of cases) {
    await t.test(`${status} → ${type}`, async () => {
      const { res } = await post(
        { model: "claude-x", messages: [userText("x")] },
        { respond: () => Promise.reject(new UpstreamError(status, `上游说 ${status}`, { code: "SOMETHING" })) },
      );
      assert.equal(res.status, status);
      assert.equal(res.headers["Content-Type"], "application/json");
      assert.deepStrictEqual(res.json, { type: "error", error: { type, message: `上游说 ${status}` } });
    });
  }
});

test("上游错误：流开始之前出错也是 JSON 错误体，不发 message_start", async () => {
  const { res } = await post(
    { model: "claude-x", stream: true, messages: [userText("x")] },
    { respond: () => Promise.reject(new UpstreamError(429, "太频繁了")) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.deepStrictEqual(res.json, { type: "error", error: { type: "rate_limit_error", message: "太频繁了" } });
  assert.ok(!res.text.includes("event:"));
});

test("上游错误：内容审核拦截（403 + MODEL_CONTENT_FILTERED）→ permission_error", async () => {
  const { res } = await post(
    { model: "claude-x", messages: [userText("x")] },
    { respond: () => Promise.reject(new UpstreamError(403, "guardrail forbidden", { code: "MODEL_CONTENT_FILTERED" })) },
  );
  assert.equal(res.status, 403);
  assert.deepStrictEqual(res.json, {
    type: "error",
    error: { type: "permission_error", message: "guardrail forbidden" },
  });
});

test("上游错误：没有状态码的异常（如网络失败）→ 502 api_error", async () => {
  const { res } = await post(
    { model: "claude-x", messages: [userText("x")] },
    { respond: () => Promise.reject(new TypeError("fetch failed")) },
  );
  assert.equal(res.status, 502);
  assert.deepStrictEqual(res.json, {
    type: "error",
    error: { type: "api_error", message: "上游请求失败：fetch failed" },
  });
});

test("上游错误：SessionExpiredError → 503 并带重新登录的提示", async () => {
  const { res } = await post(
    { model: "claude-x", messages: [userText("x")] },
    { respond: () => Promise.reject(new SessionExpiredError("尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站")) },
  );
  assert.equal(res.status, 503);
  assert.deepStrictEqual(res.json, {
    type: "error",
    error: { type: "api_error", message: "尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站" },
  });
});

test("上游错误：上游模块返回非 2xx Response 时也按 Anthropic 错误体返回", async () => {
  const { res } = await post(
    { model: "claude-x", messages: [userText("x")] },
    {
      respond: () =>
        new Response(JSON.stringify({ error: { message: "bad request", message_zh: "请求不合法", code: "x" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    },
  );
  assert.equal(res.status, 400);
  assert.deepStrictEqual(res.json, { type: "error", error: { type: "invalid_request_error", message: "请求不合法" } });
});

test("上游错误：客户端已断开（signal 已中止）时不写任何响应", async () => {
  const ac = new AbortController();
  ac.abort();
  const { routes } = setup({ respond: () => Promise.reject(new DOMException("aborted", "AbortError")) });
  const res = await invoke(routes, "/v1/messages", { model: "claude-x", messages: [userText("x")] }, { signal: ac.signal });
  assert.equal(res.headersSent, false);
  assert.equal(res.chunks.length, 0);
  assert.equal(res.writableEnded, false);
});

// ---------- 真实 HTTP（端口 0） ----------

test("e2e：真实 HTTP 下边到边转发，不等上游结束", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  const body = new ReadableStream({
    async pull(controller) {
      if (first) {
        first = false;
        controller.enqueue(encoder.encode(sse(delta({ content: "第一段" }))));
        return;
      }
      await gate;
      controller.enqueue(encoder.encode(sse(delta({ content: "第二段" }, { finish_reason: "stop" })) + "data: [DONE]\n\n"));
      controller.close();
    },
  });
  const { routes } = setup({ respond: () => new Response(body, { status: 200 }) });
  const server = await startServer(routes);
  try {
    const res = await fetch(`${server.base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-x", stream: true, max_tokens: 64, messages: [userText("Hi")] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-cache");

    const reader = res.body.getReader();
    // 上游还没结束就能读到 message_start，说明没有缓冲。
    const head = await withTimeout(reader.read());
    const headText = decoder.decode(head.value);
    assert.match(headText, /^event: message_start\ndata: \{"type":"message_start"/);

    release();
    let text = headText;
    for (;;) {
      const { value, done } = await withTimeout(reader.read());
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    assert.deepStrictEqual(outline(parseEvents(text)), [
      "message_start",
      "start:text#0",
      "delta:text_delta#0",
      "delta:text_delta#0",
      "stop#0",
      "message_delta",
      "message_stop",
    ]);
    assert.equal(server.state.error, null);
  } finally {
    release();
    await server.close();
  }
});

test("e2e：客户端断开 → signal 中止、上游流被取消、不再写事件", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse(delta({ content: "开头" }))));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { routes, upstream } = setup({ respond: () => new Response(body, { status: 200 }) });
  const server = await startServer(routes);
  try {
    const ac = new AbortController();
    const res = await fetch(`${server.base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-x", stream: true, messages: [userText("Hi")] }),
      signal: ac.signal,
    });
    const reader = res.body.getReader();
    const head = await withTimeout(reader.read());
    assert.match(decoder.decode(head.value), /^event: message_start\n/);

    ac.abort();
    await withTimeout(server.state.handle);

    assert.equal(upstream.calls[0].signal.aborted, true);
    assert.equal(cancelled, true);
    assert.equal(server.state.writesAfterAbort, 0);
    assert.equal(server.state.error, null);
  } finally {
    await server.close();
  }
});

test("e2e：非流式与 count_tokens 走真实 HTTP", async () => {
  const { routes, upstream } = setup();
  const server = await startServer(routes);
  try {
    const res = await fetch(`${server.base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-x", max_tokens: 32, messages: [userText("你好")] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    const message = await res.json();
    assert.deepStrictEqual(message.content, [{ type: "text", text: "OK" }]);
    assert.equal(message.model, "claude-x");
    assert.equal(upstream.calls.length, 1);

    const counted = await fetch(`${server.base}/v1/messages/count_tokens?beta=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-x", system: "You are helpful.", messages: [userText("Hello")] }),
    });
    assert.equal(counted.status, 200);
    assert.deepStrictEqual(await counted.json(), { input_tokens: 7 });
    assert.equal(server.state.error, null);
  } finally {
    await server.close();
  }
});
