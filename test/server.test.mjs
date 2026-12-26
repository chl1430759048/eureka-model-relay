// server.mjs 的测试：全部打本地 127.0.0.1:0 上的真实 HTTP 服务，路由是测试自带的假路由。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createRelayServer } from "../src/server.mjs";

const KEY = "local-test-key";
const AUTH = { Authorization: `Bearer ${KEY}` };
const JSON_HEADERS = { ...AUTH, "Content-Type": "application/json" };

async function waitFor(predicate, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeRoutes(state) {
  const json = (res, status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  return [
    {
      method: "GET",
      path: "/health",
      public: true,
      async handle({ res }) {
        state.healthCalls = (state.healthCalls ?? 0) + 1;
        json(res, 200, { ok: true });
      },
    },
    {
      method: "GET",
      path: "/private",
      async handle(ctx) {
        state.seen.push(ctx);
        json(ctx.res, 200, { ok: true });
      },
    },
    {
      method: "POST",
      path: "/echo",
      async handle(ctx) {
        state.seen.push(ctx);
        json(ctx.res, 200, {
          method: ctx.req.method,
          path: ctx.url.pathname,
          search: ctx.url.search,
          body: ctx.body,
          hasSignal: ctx.signal instanceof AbortSignal,
        });
      },
    },
    {
      method: "POST",
      path: "/public-echo",
      public: true,
      async handle({ res, body }) {
        json(res, 200, { body });
      },
    },
    {
      method: "POST",
      path: "/boom",
      async handle() {
        throw new Error("secret detail");
      },
    },
    {
      method: "POST",
      path: "/boom-after-headers",
      async handle({ res }) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("partial");
        res.flushHeaders();
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("late failure");
      },
    },
    {
      method: "POST",
      path: "/boom-after-end",
      async handle({ res }) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("done");
        throw new Error("too late");
      },
    },
    {
      method: "GET",
      path: "/hang",
      async handle({ res, signal }) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.flushHeaders();
        res.write("start\n");
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        state.hangAborted = true;
        res.destroy();
      },
    },
  ];
}

async function startServer(t, { config = {}, routes, state = { seen: [] }, log } = {}) {
  const lines = [];
  const server = createRelayServer({
    config: { key: KEY, maxBodyBytes: 1024, logBodies: false, ...config },
    routes: routes ?? makeRoutes(state),
    log: log ?? ((line) => lines.push(line)),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { server, port: server.address().port, base: `http://127.0.0.1:${server.address().port}`, lines, state };
}

// Node 自带客户端；响应被服务端掐断时也正常收尾，不抛。
function rawRequest(port, { method = "GET", path = "/", headers = {}, body, agent } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const result = { status: undefined, headers: {}, text: "", complete: false, aborted: false, error: null, timedOut: false };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      result.text = Buffer.concat(chunks).toString("utf8");
      resolve(result);
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      finish();
    }, 5000);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent }, (res) => {
      result.status = res.statusCode;
      result.headers = res.headers;
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        result.complete = res.complete;
        finish();
      });
      res.on("aborted", () => {
        result.aborted = true;
        finish();
      });
      res.on("error", (err) => {
        result.error = err;
        finish();
      });
    });
    req.on("error", (err) => {
      result.error = err;
      finish();
    });
    if (body === undefined) req.end();
    else req.end(body);
  });
}

// 裸套接字：客户端自己不关连接，所以「连接被关闭」一定是服务端做的。
function rawExchange(port, requestText) {
  return new Promise((resolve) => {
    const result = { text: "", closed: false, error: null, timedOut: false };
    const socket = net.connect(port, "127.0.0.1", () => socket.write(requestText));
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (result.text += chunk));
    socket.on("error", (err) => {
      result.error = err.code;
    });
    socket.on("close", () => {
      result.closed = true;
      resolve(result);
    });
    setTimeout(() => {
      if (result.closed) return;
      result.timedOut = true;
      socket.destroy();
      resolve(result);
    }, 5000).unref();
  });
}

test("createRelayServer returns an http.Server that is not listening yet", () => {
  const server = createRelayServer({ config: { key: KEY }, routes: [] });
  assert.ok(server instanceof http.Server);
  assert.equal(server.listening, false);
  assert.throws(() => createRelayServer({ config: { key: KEY }, routes: undefined }), TypeError);
});

test("no key: 401 with the documented body, handler never runs", async (t) => {
  const { base, state } = await startServer(t);

  const get = await fetch(`${base}/private`);
  assert.equal(get.status, 401);
  assert.equal(get.headers.get("content-type"), "application/json");
  assert.deepEqual(await get.json(), { error: { message: "unauthorized", type: "authentication_error" } });

  const post = await fetch(`${base}/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(post.status, 401);
  assert.deepEqual(await post.json(), { error: { message: "unauthorized", type: "authentication_error" } });

  assert.equal(state.seen.length, 0);
});

test("wrong key: 401 whichever header carries it", async (t) => {
  const { base, state } = await startServer(t);
  const wrong = [
    { Authorization: "Bearer wrong-key" },
    { Authorization: `Bearer ${KEY}x` },
    { Authorization: `Bearer ${KEY.slice(0, -1)}` },
    { Authorization: `Basic ${KEY}` },
    { Authorization: KEY },
    { Authorization: "Bearer" },
    { Authorization: "" },
    { "x-api-key": "wrong-key" },
    { "x-api-key": "" },
    { "x-goog-api-key": "wrong-key" },
    { "x-goog-api-key": KEY.toUpperCase() },
  ];
  for (const headers of wrong) {
    const res = await fetch(`${base}/private`, { headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.deepEqual(await res.json(), { error: { message: "unauthorized", type: "authentication_error" } });
  }
  assert.equal(state.seen.length, 0);
});

test("right key: any one of the three headers is enough", async (t) => {
  const { base, state } = await startServer(t);
  const good = [
    { Authorization: `Bearer ${KEY}` },
    { Authorization: `bearer ${KEY}` },
    { Authorization: `Bearer   ${KEY}` },
    { "x-api-key": KEY },
    { "x-goog-api-key": KEY },
    { Authorization: "Bearer wrong", "x-api-key": KEY },
  ];
  for (const headers of good) {
    const res = await fetch(`${base}/private`, { headers });
    assert.equal(res.status, 200, JSON.stringify(headers));
    assert.deepEqual(await res.json(), { ok: true });
  }
  assert.equal(state.seen.length, good.length);
});

test("public routes need no key; everything else does, unknown paths included", async (t) => {
  const { base, state } = await startServer(t);

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${base}/health`, { headers: { Authorization: "Bearer nope" } })).status, 200);
  assert.equal(state.healthCalls, 2);

  const unknownNoKey = await fetch(`${base}/nope`);
  assert.equal(unknownNoKey.status, 401);
  assert.deepEqual(await unknownNoKey.json(), { error: { message: "unauthorized", type: "authentication_error" } });

  const unknownWithKey = await fetch(`${base}/nope`, { headers: { "x-api-key": KEY } });
  assert.equal(unknownWithKey.status, 404);
  assert.equal(unknownWithKey.headers.get("content-type"), "application/json");
  assert.deepEqual(await unknownWithKey.json(), {
    error: { message: "not found", type: "invalid_request_error", code: "not_found" },
  });
  assert.equal(state.seen.length, 0);
});

test("with no key configured, protected routes stay closed", async (t) => {
  const { base } = await startServer(t, { config: { key: undefined } });
  assert.equal((await fetch(`${base}/private`)).status, 401);
  assert.equal((await fetch(`${base}/private`, { headers: { Authorization: "Bearer " } })).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("dispatch is exact on method + path and ignores the query string", async (t) => {
  const { base, state } = await startServer(t);

  const queried = await fetch(`${base}/private?limit=1&key=secret`, { headers: AUTH });
  assert.equal(queried.status, 200);
  const ctx = state.seen[0];
  assert.ok(ctx.url instanceof URL);
  assert.equal(ctx.url.pathname, "/private");
  assert.equal(ctx.url.search, "?limit=1&key=secret");
  assert.equal(ctx.body, undefined, "GET has no body");
  assert.equal(ctx.req.method, "GET");
  assert.ok(ctx.signal instanceof AbortSignal);
  assert.equal(ctx.signal.aborted, false);

  for (const [method, path] of [
    ["POST", "/private"],
    ["GET", "/echo"],
    ["PUT", "/private"],
    ["GET", "/private/"],
    ["GET", "/PRIVATE"],
    ["GET", "/private%20"],
    ["DELETE", "/health"],
  ]) {
    const res = await fetch(`${base}${path}`, { method, headers: AUTH });
    assert.equal(res.status, 404, `${method} ${path}`);
    await res.arrayBuffer();
  }
  assert.equal(state.seen.length, 1);
});

test("POST bodies are parsed and handed to the handler", async (t) => {
  const { base, state } = await startServer(t);
  const payload = { model: "m", messages: [{ role: "user", content: "你好🌍" }], n: 1.5, nested: { a: [1, null, true] } };

  const res = await fetch(`${base}/echo?x=1`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(payload) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    method: "POST",
    path: "/echo",
    search: "?x=1",
    body: payload,
    hasSignal: true,
  });
  assert.deepEqual(state.seen[0].body, payload);
});

test("chunked uploads are parsed", async (t) => {
  const { port, state } = await startServer(t);
  const result = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/echo",
        headers: { ...AUTH, "Transfer-Encoding": "chunked" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.write('{"a":');
    setTimeout(() => {
      req.write('1,"b":"你好"}');
      req.end();
    }, 10);
  });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text).body, { a: 1, b: "你好" });
  assert.equal(state.seen.length, 1);
});

test("invalid JSON is 400 and never reaches the handler", async (t) => {
  const { base, state } = await startServer(t);
  const invalid = ["{not json", "", '{"a":1', '{"a":1}{"b":2}'];
  for (const body of invalid) {
    const res = await fetch(`${base}/echo`, { method: "POST", headers: JSON_HEADERS, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { error: { message: "invalid JSON body", type: "invalid_request_error" } });
  }
  for (const body of ["null", "[]", "42", '"text"', "true"]) {
    const res = await fetch(`${base}/echo`, { method: "POST", headers: JSON_HEADERS, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), {
      error: { message: "request body must be a JSON object", type: "invalid_request_error" },
    });
  }
  assert.equal(state.seen.length, 0);
});

test("public POST routes get the same body handling", async (t) => {
  const { base, state } = await startServer(t);

  const ok = await fetch(`${base}/public-echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"a":1}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { body: { a: 1 } });

  const bad = await fetch(`${base}/public-echo`, { method: "POST", body: "{oops" });
  assert.equal(bad.status, 400);

  const big = await fetch(`${base}/public-echo`, { method: "POST", body: "x".repeat(2000) });
  assert.equal(big.status, 413);
  await big.arrayBuffer();

  assert.equal(state.seen.length, 0);
});

test("a body over maxBodyBytes is 413 and the server closes the connection", async (t) => {
  const { port, state, lines } = await startServer(t); // maxBodyBytes: 1024
  const head = (extra) =>
    `POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\n${extra}\r\n`;
  const cases = [
    { name: "one byte over", request: head("Content-Length: 1025\r\n") + "x".repeat(1025) },
    { name: "far over", request: head("Content-Length: 65536\r\n") + "x".repeat(65536) },
    {
      name: "chunked",
      request: head("Transfer-Encoding: chunked\r\n") + `400\r\n${"x".repeat(1024)}\r\n400\r\n${"x".repeat(1024)}\r\n`,
    },
  ];
  for (const { name, request } of cases) {
    const result = await rawExchange(port, request);
    assert.equal(result.timedOut, false, `${name}: the server did not close the connection`);
    assert.match(result.text, /^HTTP\/1\.1 413 /, name);
    assert.match(result.text, /connection: close/i, name);
    assert.match(result.text, /\{"error":\{"message":"request body too large","type":"invalid_request_error"\}\}/, name);
    assert.equal(result.closed, true, name);
  }
  await waitFor(() => lines.filter((line) => line.startsWith("POST /echo 413 ")).length === 3, "three 413 log lines");
  assert.equal(state.seen.length, 0);
});

test("a body of exactly maxBodyBytes is accepted", async (t) => {
  const { port, state } = await startServer(t);
  const prefix = '{"pad":"';
  const body = prefix + "x".repeat(1024 - prefix.length - 2) + '"}';
  assert.equal(Buffer.byteLength(body), 1024);

  const result = await rawRequest(port, {
    method: "POST",
    path: "/echo",
    headers: { ...JSON_HEADERS, "Content-Length": 1024 },
    body,
  });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).body.pad.length, 1024 - prefix.length - 2);
  assert.equal(state.seen.length, 1);
});

test("a handler that throws before writing gets a generic 500", async (t) => {
  const { base, lines } = await startServer(t);

  const res = await fetch(`${base}/boom`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-type"), "application/json");
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: { message: "internal server error", type: "api_error" } });
  assert.ok(!text.includes("secret detail"), "the error message is not exposed");

  await waitFor(() => lines.length === 1, "the request to be logged");
  assert.match(lines[0], /^POST \/boom 500 \d+ms$/);
});

test("a handler that throws after the headers were sent has its connection destroyed", async (t) => {
  const { port } = await startServer(t);
  const result = await rawRequest(port, { method: "POST", path: "/boom-after-headers", headers: JSON_HEADERS, body: "{}" });

  assert.equal(result.timedOut, false);
  assert.equal(result.status, 200, "no 500 can be sent once the headers went out");
  assert.equal(result.text, "partial");
  assert.equal(result.complete, false, "the response was cut short");
});

test("a handler that throws after ending the response does not disturb it", async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(`${base}/boom-after-end`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "done");
});

test("the signal aborts when the client disconnects before the response is complete", async (t) => {
  const { port, state, lines } = await startServer(t);

  await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/hang", headers: AUTH }, (res) => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
      res.on("error", () => {});
    });
    req.on("error", () => {});
    req.end();
  });

  await waitFor(() => state.hangAborted === true, "the handler's signal to abort");
  await waitFor(() => lines.length === 1, "the request to be logged");
  assert.match(lines[0], /^GET \/hang 200 \d+ms$/);
});

test("a completed request never aborts its signal", async (t) => {
  const { port, state } = await startServer(t);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());

  const result = await rawRequest(port, { path: "/private", headers: AUTH, agent });
  assert.equal(result.status, 200);
  const { signal } = state.seen[0];
  assert.equal(signal.aborted, false);

  agent.destroy(); // the idle keep-alive socket goes away after the response was complete
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(signal.aborted, false);
});

test("a client that disconnects mid-upload gets no handler call", async (t) => {
  const { port, state, lines } = await startServer(t);

  await new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/echo",
      headers: { ...AUTH, "Transfer-Encoding": "chunked" },
    });
    req.on("error", () => {});
    req.write('{"a":1');
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 30);
  });

  await waitFor(() => lines.length === 1, "the request to be logged");
  assert.equal(state.seen.length, 0);
  assert.match(lines[0], /^POST \/echo 499 \d+ms$/);
});

test("one log line per request: method path status ms, nothing else", async (t) => {
  const { base, lines } = await startServer(t);
  const body = '{"secret":"body-secret"}';

  await (await fetch(`${base}/private?key=secret-in-query`, { headers: AUTH })).text();
  await (await fetch(`${base}/private`, { headers: { "x-api-key": KEY } })).text();
  await (await fetch(`${base}/health`)).text();
  await (await fetch(`${base}/private`)).text();
  await (await fetch(`${base}/nope`, { headers: AUTH })).text();
  await (await fetch(`${base}/boom`, { method: "POST", headers: JSON_HEADERS, body })).text();
  await (await fetch(`${base}/echo`, { method: "POST", headers: JSON_HEADERS, body })).text();

  await waitFor(() => lines.length === 7, "seven log lines");
  assert.deepEqual(
    lines.map((line) => line.replace(/ \d+ms$/, "")),
    [
      "GET /private 200",
      "GET /private 200",
      "GET /health 200",
      "GET /private 401",
      "GET /nope 404",
      "POST /boom 500",
      "POST /echo 200",
    ],
  );
  for (const line of lines) {
    assert.match(line, /^(GET|POST) \S+ \d{3} \d+ms$/);
    for (const secret of [KEY, "secret-in-query", "body-secret", "Bearer", "x-api-key"]) {
      assert.ok(!line.includes(secret), line);
    }
  }
});

test("logBodies: bodies stay out of the log unless enabled; enabling warns once at startup", async (t) => {
  const body = '{"secret":"body-secret"}';

  const off = await startServer(t);
  await (await fetch(`${off.base}/echo`, { method: "POST", headers: JSON_HEADERS, body })).text();
  await waitFor(() => off.lines.length === 1, "one log line");
  assert.match(off.lines[0], /^POST \/echo 200 \d+ms$/);
  assert.ok(!off.lines[0].includes("body-secret"));

  const on = await startServer(t, { config: { logBodies: true, maxBodyBytes: 1 << 20 } });
  assert.equal(on.lines.length, 1, "the warning is printed when the server is created");
  assert.match(on.lines[0], /^WARNING/);
  assert.match(on.lines[0], /logBodies/);

  await (await fetch(`${on.base}/echo`, { method: "POST", headers: JSON_HEADERS, body })).text();
  await (await fetch(`${on.base}/private`, { headers: AUTH })).text();
  await (await fetch(`${on.base}/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body })).text();
  const long = JSON.stringify({ pad: "y".repeat(20_000) });
  await (await fetch(`${on.base}/echo`, { method: "POST", headers: JSON_HEADERS, body: long })).text();

  await waitFor(() => on.lines.length === 5, "four request log lines");
  assert.match(on.lines[1], /^POST \/echo 200 \d+ms body=\{"secret":"body-secret"\}$/);
  assert.match(on.lines[2], /^GET \/private 200 \d+ms$/);
  assert.match(on.lines[3], /^POST \/echo 401 \d+ms$/, "a rejected request's body is not logged");
  assert.match(on.lines[4], /^POST \/echo 200 \d+ms body=/);
  // the body is cut at 8 KiB of JSON text
  assert.ok(
    on.lines[4].endsWith(`body={"pad":"${"y".repeat(8192 - '{"pad":"'.length)}…[truncated]`),
    on.lines[4].slice(0, 60),
  );
});

test("without a log function the lines go to stdout", async (t) => {
  const original = process.stdout.write;
  const captured = [];
  process.stdout.write = function (chunk) {
    captured.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stdout.write = original;
  });

  const server = createRelayServer({ config: { key: KEY, maxBodyBytes: 1024, logBodies: false }, routes: makeRoutes({ seen: [] }) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/private`, { headers: AUTH });
  await res.text();
  assert.ok(
    captured.some((chunk) => /^GET \/private 200 \d+ms\n$/.test(chunk)),
    JSON.stringify(captured),
  );
});

test("keep-alive: many requests on one connection, one log line each, no listener leak", async (t) => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));

  const { port, lines } = await startServer(t);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());

  for (let i = 0; i < 25; i++) {
    const result = await rawRequest(port, { path: "/private", headers: AUTH, agent });
    assert.equal(result.status, 200, `request ${i}`);
  }
  await waitFor(() => lines.length === 25, "25 log lines");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    warnings.filter((warning) => warning.name === "MaxListenersExceededWarning"),
    [],
  );
});
