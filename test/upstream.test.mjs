// upstream.mjs 的测试：全部走注入的 fetchImpl 或本地假网关，不碰真实网关。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createUpstream, UpstreamError } from "../src/upstream.mjs";

const TOKEN = "offline-test-token";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE_URL = "https://gw.example.test/v1";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const encode = (text) => new TextEncoder().encode(text);

function fakePlatform(tokens = [TOKEN], order = []) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async ephemeralToken({ signal } = {}) {
      calls.push({ signal });
      order.push("token");
      return tokens[Math.min(index++, tokens.length - 1)];
    },
  };
}

function recorder(respond, order = []) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    order.push("fetch");
    calls.push({ url, init });
    return respond(url, init, calls.length - 1);
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

// 可以手动推数据、观察是否被取消的流。
function controlledStream() {
  const state = { cancelled: false, cancelReason: undefined, push: null, close: null, fail: null };
  state.stream = new ReadableStream({
    start(controller) {
      state.push = (chunk) => controller.enqueue(chunk);
      state.close = () => controller.close();
      state.fail = (err) => controller.error(err);
    },
    cancel(reason) {
      state.cancelled = true;
      state.cancelReason = reason;
    },
  });
  return state;
}

async function captureError(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to reject");
}

test("UpstreamError carries status and code", () => {
  const err = new UpstreamError(418, "teapot", { code: "TEAPOT" });
  assert.ok(err instanceof Error);
  assert.ok(err instanceof UpstreamError);
  assert.equal(err.name, "UpstreamError");
  assert.equal(err.status, 418);
  assert.equal(err.message, "teapot");
  assert.equal(err.code, "TEAPOT");
  assert.equal(new UpstreamError(500, "x").code, undefined);
});

test("POSTs the body verbatim to {baseUrl}/chat/completions with a Bearer token", async () => {
  const order = [];
  const platform = fakePlatform([TOKEN], order);
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, { ok: true }), order);
  const upstream = createUpstream({ baseUrl: `${BASE_URL}/`, platform, fetchImpl });

  const body = {
    model: "qwen4-max",
    messages: [{ role: "user", content: "hi" }],
    temperature: 0,
    stream: false,
    reasoning_effort: "high",
    extra: { nested: [1, 2, null] },
  };
  const snapshot = structuredClone(body);
  const response = await upstream.chatCompletions(body);

  assert.equal(response.status, 200);
  assert.deepEqual(order, ["token", "fetch"], "the token is fetched before the gateway call");
  assert.equal(platform.calls.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE_URL}/chat/completions`);
  const init = calls[0].init;
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    Authorization: `Bearer ${TOKEN}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-request-id": init.headers["x-request-id"],
  });
  assert.match(init.headers["x-request-id"], UUID_RE);
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  assert.equal(init.body, JSON.stringify(body), "body is stringified as-is, no fields added or removed");
  assert.deepEqual(body, snapshot, "the caller's body is not mutated");
  assert.equal("signal" in init, true, "即使没有客户端 signal，也有网关连接超时保护");
});

test("Accept follows body.stream", async () => {
  for (const [stream, accept] of [
    [true, "text/event-stream"],
    ["yes", "text/event-stream"],
    [false, "application/json"],
    [undefined, "application/json"],
  ]) {
    const { calls, fetchImpl } = recorder(() => jsonResponse(200, {}));
    const upstream = createUpstream({ baseUrl: BASE_URL, platform: fakePlatform(), fetchImpl });
    await upstream.chatCompletions({ model: "m", stream });
    assert.equal(calls[0].init.headers.Accept, accept, `stream=${String(stream)}`);
  }
});

test("every call fetches a fresh ephemeral token and a new request id", async () => {
  const platform = fakePlatform(["token-one", "token-two"]);
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, {}));
  const upstream = createUpstream({ baseUrl: BASE_URL, platform, fetchImpl });

  await upstream.chatCompletions({ model: "m" });
  await upstream.chatCompletions({ model: "m" });

  assert.equal(platform.calls.length, 2, "tokens are never cached");
  assert.deepEqual(
    calls.map((call) => call.init.headers.Authorization),
    ["Bearer token-one", "Bearer token-two"],
  );
  assert.notEqual(calls[0].init.headers["x-request-id"], calls[1].init.headers["x-request-id"]);
});

test("returns the gateway Response untouched, body still a stream", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata:[DONE]\n\n';
  const gatewayResponse = new Response(sse, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
  const upstream = createUpstream({
    baseUrl: BASE_URL,
    platform: fakePlatform(),
    fetchImpl: async () => gatewayResponse,
  });

  const response = await upstream.chatCompletions({ model: "m", stream: true });

  assert.equal(response, gatewayResponse);
  assert.ok(response.body instanceof ReadableStream);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(await response.text(), sse);
});

test("non-2xx becomes UpstreamError with the best available message", async (t) => {
  const cases = [
    {
      name: "message_zh wins",
      status: 400,
      payload: { error: { message: "en", message_zh: "中文说明", detail: "d", code: "bad_request" } },
      message: "中文说明",
    },
    { name: "falls back to message", status: 400, payload: { error: { message: "en", detail: "d" } }, message: "en" },
    { name: "falls back to detail", status: 422, payload: { error: { detail: "d" } }, message: "d" },
    {
      name: "falls back to a text snippet",
      status: 500,
      payload: { error: { code: "oops" } },
      message: '{"error":{"code":"oops"}}',
    },
    { name: "empty error object", status: 502, payload: { error: {} }, message: '{"error":{}}' },
  ];
  for (const { name, status, payload, message } of cases) {
    await t.test(name, async () => {
      const upstream = createUpstream({
        baseUrl: BASE_URL,
        platform: fakePlatform(),
        fetchImpl: async () => jsonResponse(status, payload),
      });
      const err = await captureError(upstream.chatCompletions({ model: "m" }));
      assert.ok(err instanceof UpstreamError);
      assert.equal(err.name, "UpstreamError");
      assert.equal(err.status, status);
      assert.equal(err.message, message);
      assert.equal(err.code, undefined, "only the guardrail case sets a code");
    });
  }
});

test("non-JSON and empty error bodies fall back to text", async () => {
  const upstreamFor = (status, text) =>
    createUpstream({
      baseUrl: BASE_URL,
      platform: fakePlatform(),
      fetchImpl: async () => new Response(text, { status }),
    });

  let err = await captureError(upstreamFor(503, "  Service Unavailable\n").chatCompletions({ model: "m" }));
  assert.equal(err.status, 503);
  assert.equal(err.message, "Service Unavailable");

  err = await captureError(upstreamFor(500, "").chatCompletions({ model: "m" }));
  assert.equal(err.status, 500);
  assert.equal(err.message, "HTTP 500");

  const long = "x".repeat(500);
  err = await captureError(upstreamFor(500, long).chatCompletions({ model: "m" }));
  assert.equal(err.message.length, 200, "the snippet is capped");
});

test("403 with guardrail forbidden is MODEL_CONTENT_FILTERED", async (t) => {
  const cases = [
    { name: "english message", status: 403, payload: { error: { message: "guardrail forbidden: policy" } }, code: "MODEL_CONTENT_FILTERED" },
    { name: "any case, any field", status: 403, payload: { error: { message_zh: "内容审核", detail: "Guardrail Forbidden" } }, code: "MODEL_CONTENT_FILTERED" },
    { name: "plain text body", status: 403, text: "guardrail forbidden", code: "MODEL_CONTENT_FILTERED" },
    { name: "403 without the phrase", status: 403, payload: { error: { message: "forbidden" } }, code: undefined },
    { name: "the phrase outside 403", status: 400, payload: { error: { message: "guardrail forbidden" } }, code: undefined },
  ];
  for (const { name, status, payload, text, code } of cases) {
    await t.test(name, async () => {
      const upstream = createUpstream({
        baseUrl: BASE_URL,
        platform: fakePlatform(),
        fetchImpl: async () => (text === undefined ? jsonResponse(status, payload) : new Response(text, { status })),
      });
      const err = await captureError(upstream.chatCompletions({ model: "m" }));
      assert.ok(err instanceof UpstreamError);
      assert.equal(err.status, status);
      assert.equal(err.code, code);
    });
  }
});

test("reads at most 64 KiB of an error body, then cancels the rest", async () => {
  const upstreamFor = (status, respond) =>
    createUpstream({ baseUrl: BASE_URL, platform: fakePlatform(), fetchImpl: async () => respond(status) });

  const big = controlledStream();
  const bigUpstream = upstreamFor(500, (status) => {
    big.push(encode(`{"error":{"message":"${"x".repeat(70_000)}","message_zh":"zh"}}`));
    return new Response(big.stream, { status });
  });
  let err = await captureError(bigUpstream.chatCompletions({ model: "m" }));
  assert.equal(err.status, 500);
  assert.equal(err.message.length, 200);
  assert.ok(err.message.startsWith('{"error":{"message":"xxx'));
  await tick();
  assert.equal(big.cancelled, true, "the unread remainder of the body is cancelled");

  const small = controlledStream();
  const smallUpstream = upstreamFor(500, (status) => {
    small.push(encode(`{"error":{"message":"${"y".repeat(60_000)}"}}`));
    small.close();
    return new Response(small.stream, { status });
  });
  err = await captureError(smallUpstream.chatCompletions({ model: "m" }));
  assert.equal(err.message.length, 60_000, "a body under the cap is parsed in full");
  assert.equal(small.cancelled, false);
});

test("the ephemeral token never leaks into error messages", async (t) => {
  await t.test("structured message", async () => {
    const upstream = createUpstream({
      baseUrl: BASE_URL,
      platform: fakePlatform(),
      fetchImpl: async () =>
        jsonResponse(401, { error: { message: `bad key ${TOKEN}`, message_zh: `密钥 ${TOKEN} 无效` } }),
    });
    const err = await captureError(upstream.chatCompletions({ model: "m" }));
    assert.equal(err.message, "密钥 [REDACTED] 无效");
    assert.ok(!err.message.includes(TOKEN));
    assert.ok(!String(err.stack).includes(TOKEN));
  });

  await t.test("text snippet", async () => {
    const upstream = createUpstream({
      baseUrl: BASE_URL,
      platform: fakePlatform(),
      fetchImpl: async () => new Response(`upstream said: ${TOKEN} ${TOKEN}`, { status: 500 }),
    });
    const err = await captureError(upstream.chatCompletions({ model: "m" }));
    assert.equal(err.message, "upstream said: [REDACTED] [REDACTED]");
  });

  await t.test("error thrown by fetch itself", async () => {
    const upstream = createUpstream({
      baseUrl: BASE_URL,
      platform: fakePlatform(),
      fetchImpl: async () => {
        throw new TypeError(`connect failed for Bearer ${TOKEN}`);
      },
    });
    const err = await captureError(upstream.chatCompletions({ model: "m" }));
    assert.equal(err.name, "UpstreamError");
    assert.equal(err.code, "UPSTREAM_UNREACHABLE");
    assert.equal(err.message, "无法连接 MoPass 网关（NETWORK_ERROR）");
    assert.ok(!String(err.stack).includes(TOKEN));
  });
});

test("a missing ephemeral token fails before the gateway call", async () => {
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, {}));
  const upstream = createUpstream({ baseUrl: BASE_URL, platform: fakePlatform([""]), fetchImpl });
  const err = await captureError(upstream.chatCompletions({ model: "m" }));
  assert.equal(err.name, "UpstreamError");
  assert.equal(err.status, 502);
  assert.equal(calls.length, 0);
});

test("abort: an already aborted signal rejects without any request", async () => {
  const controller = new AbortController();
  controller.abort();
  const platform = fakePlatform();
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, {}));
  const upstream = createUpstream({ baseUrl: BASE_URL, platform, fetchImpl });

  await assert.rejects(upstream.chatCompletions({ model: "m" }, { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(platform.calls.length, 0);
  assert.equal(calls.length, 0);
});

test("abort: while the token is being fetched", async () => {
  let releaseToken;
  const platform = {
    ephemeralToken: () => new Promise((resolve) => {
      releaseToken = resolve;
    }),
  };
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, {}));
  const upstream = createUpstream({ baseUrl: BASE_URL, platform, fetchImpl });
  const controller = new AbortController();

  const pending = upstream.chatCompletions({ model: "m" }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  releaseToken(TOKEN);
  await tick();
  assert.equal(calls.length, 0, "no gateway call after the abort");
});

test("abort: while the gateway call is in flight, a late response is cancelled", async () => {
  let releaseFetch;
  const fetchImpl = () => new Promise((resolve) => {
    releaseFetch = resolve;
  });
  const upstream = createUpstream({ baseUrl: BASE_URL, platform: fakePlatform(), fetchImpl });
  const controller = new AbortController();

  const pending = upstream.chatCompletions({ model: "m" }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });

  const late = controlledStream();
  releaseFetch(new Response(late.stream, { status: 200 }));
  await tick();
  await tick();
  assert.equal(late.cancelled, true);
});

test("abort: after the response was returned, the body is cancelled", async () => {
  const state = controlledStream();
  state.push(encode("data: 1\n\n"));
  const upstream = createUpstream({
    baseUrl: BASE_URL,
    platform: fakePlatform(),
    fetchImpl: async () => new Response(state.stream, { status: 200 }),
  });
  const controller = new AbortController();

  const response = await upstream.chatCompletions({ model: "m", stream: true }, { signal: controller.signal });
  assert.equal(state.cancelled, false);
  controller.abort();
  await tick();
  assert.equal(state.cancelled, true);
  assert.equal(state.cancelReason?.name, "AbortError");
});

test("abort: a custom reason is thrown as-is and the signal is passed through", async () => {
  const platform = fakePlatform();
  const seen = [];
  let releaseFetch;
  const fetchImpl = (url, init) => {
    seen.push({ url, init });
    return new Promise((resolve) => {
      releaseFetch = () => resolve(jsonResponse(200, {}));
    });
  };
  const upstream = createUpstream({ baseUrl: BASE_URL, platform, fetchImpl });
  const controller = new AbortController();
  const reason = new Error("client went away");

  const pending = upstream.chatCompletions({ model: "m" }, { signal: controller.signal });
  await tick(); // the token has resolved, the gateway call is in flight
  assert.equal(platform.calls[0].signal, controller.signal);
  assert.equal(seen[0].init.signal, controller.signal);

  controller.abort(reason);
  await assert.rejects(pending, (err) => err === reason);

  releaseFetch();
  await tick();
});

test("works against a local fake gateway over HTTP", async (t) => {
  const seen = [];
  const gateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n');
      res.end();
    }, 20);
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    gateway.closeAllConnections();
    gateway.close();
  });

  const upstream = createUpstream({
    baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`,
    platform: fakePlatform(),
  });
  const body = { model: "m", messages: [{ role: "user", content: "只回复 OK" }], stream: true };
  const response = await upstream.chatCompletions(body);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.equal(
    text,
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/v1/chat/completions");
  assert.equal(seen[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].headers["content-type"], "application/json");
  assert.equal(seen[0].headers.accept, "text/event-stream");
  assert.match(seen[0].headers["x-request-id"], UUID_RE);
  assert.equal(seen[0].body, JSON.stringify(body));
});
