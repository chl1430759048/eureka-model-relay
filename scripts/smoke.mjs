// Acceptance smoke test against a RUNNING relay. Hits the real gateway with tiny prompts.
// Usage: RELAY_KEY=<local key> node scripts/smoke.mjs [baseUrl] [model]
// Prints PASS/FAIL per check and never prints the key.
import zlib from "node:zlib";

const [baseUrl = "http://127.0.0.1:8787", model = "deepseek-v4.1-flash"] = process.argv.slice(2);
const key = process.env.RELAY_KEY;
if (!key) {
  console.error("usage: RELAY_KEY=<local key> node scripts/smoke.mjs [baseUrl] [model]");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const short = (value) => JSON.stringify(String(value ?? "").slice(0, 60));
const openaiHeaders = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const anthropicHeaders = { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" };
const timeout = { signal: AbortSignal.timeout(180000) };

const post = (path, headers, body) =>
  fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(body), ...timeout });

async function sseEvents(res) {
  const text = await res.text();
  return text.split(/\r?\n\r?\n/).map((block) => block.trim()).filter(Boolean).map((block) => {
    const lines = block.split(/\r?\n/);
    const data = lines.find((line) => line.startsWith("data:"));
    const event = lines.find((line) => line.startsWith("event:"));
    let parsed = null;
    if (data) {
      const payload = data.slice(5).trim();
      if (payload !== "[DONE]") parsed = JSON.parse(payload);
    }
    return { event: event?.slice(6).trim() ?? null, raw: data?.slice(5).trim() ?? null, data: parsed };
  });
}

// Minimal dependency-free PNG encoder: a solid-colour size×size RGB image, base64-encoded.
function solidPng(size, [r, g, b]) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3)]);
  for (let x = 0; x < size; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

// 1. health (public)
{
  const res = await fetch(`${baseUrl}/health`, timeout);
  const body = await res.json().catch(() => ({}));
  check("health", res.status === 200 && body.ok === true && body.models > 0, JSON.stringify(body));
}

// 2. auth: no key / wrong key rejected
{
  const noKey = await fetch(`${baseUrl}/v1/models`, timeout);
  const wrong = await fetch(`${baseUrl}/v1/models`, { headers: { Authorization: "Bearer wrong-key" }, ...timeout });
  check("auth rejects missing and wrong key", noKey.status === 401 && wrong.status === 401, `${noKey.status}/${wrong.status}`);
}

// 3. OpenAI model list
{
  const res = await fetch(`${baseUrl}/v1/models`, { headers: openaiHeaders, ...timeout });
  const body = await res.json().catch(() => ({}));
  const ids = (body.data ?? []).map((entry) => entry.id);
  check("GET /v1/models", res.status === 200 && ids.includes(model), ids.join(","));
}

// 4. OpenAI non-stream
{
  const res = await post("/v1/chat/completions", openaiHeaders, {
    model, max_tokens: 200, messages: [{ role: "user", content: "只回复 OK" }],
  });
  const body = await res.json().catch(() => ({}));
  const content = body.choices?.[0]?.message?.content;
  check("openai non-stream", res.status === 200 && typeof content === "string" && content.length > 0, short(content));
}

// 5. OpenAI stream
{
  const res = await post("/v1/chat/completions", openaiHeaders, {
    model, max_tokens: 200, stream: true, messages: [{ role: "user", content: "只回复 OK" }],
  });
  const events = res.status === 200 ? await sseEvents(res) : [];
  const text = events.map((e) => e.data?.choices?.[0]?.delta?.content ?? "").join("");
  const done = events.some((e) => e.raw === "[DONE]");
  check("openai stream", res.status === 200 && text.length > 0 && done && /text\/event-stream/.test(res.headers.get("content-type") ?? ""), short(text));
}

// 6. Anthropic non-stream (Claude Code sends a claude-* model name)
{
  const res = await post("/v1/messages", anthropicHeaders, {
    model: "claude-sonnet-4-5", max_tokens: 200, messages: [{ role: "user", content: "只回复 OK" }],
  });
  const body = await res.json().catch(() => ({}));
  const text = (body.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
  check("anthropic non-stream", res.status === 200 && body.type === "message" && text.length > 0, short(text));
}

// 7. Anthropic stream: event order and text deltas
{
  const res = await post("/v1/messages", anthropicHeaders, {
    model: "claude-sonnet-4-5", max_tokens: 200, stream: true, messages: [{ role: "user", content: "只回复 OK" }],
  });
  const events = res.status === 200 ? await sseEvents(res) : [];
  const names = events.map((e) => e.event ?? e.data?.type);
  const text = events.filter((e) => e.data?.type === "content_block_delta" && e.data.delta?.type === "text_delta")
    .map((e) => e.data.delta.text).join("");
  const ordered = names[0] === "message_start" && names.at(-1) === "message_stop" && names.includes("message_delta");
  const balanced = names.filter((n) => n === "content_block_start").length === names.filter((n) => n === "content_block_stop").length;
  check("anthropic stream", ordered && balanced && text.length > 0, `${names.join(">")} | ${short(text)}`);
}

// 8. Anthropic tool use round trip
{
  const tools = [{ name: "get_weather", description: "查询城市天气", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];
  const res = await post("/v1/messages", anthropicHeaders, {
    model: "claude-sonnet-4-5", max_tokens: 512, tools, messages: [{ role: "user", content: "北京天气怎么样？必须用工具查" }],
  });
  const body = await res.json().catch(() => ({}));
  const toolUse = (body.content ?? []).find((block) => block.type === "tool_use");
  const ok = res.status === 200 && body.stop_reason === "tool_use" && toolUse
    && typeof toolUse.input === "object" && toolUse.input !== null && !Array.isArray(toolUse.input) && typeof toolUse.id === "string";
  check("anthropic tool_use", ok, JSON.stringify(toolUse?.input));
  if (ok) {
    const follow = await post("/v1/messages", anthropicHeaders, {
      model: "claude-sonnet-4-5", max_tokens: 256, tools,
      messages: [
        { role: "user", content: "北京天气怎么样？" },
        { role: "assistant", content: [{ type: "tool_use", id: toolUse.id, name: toolUse.name, input: toolUse.input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "晴，25℃" }] },
        { role: "user", content: "用一句话总结" },
      ],
    });
    const next = await follow.json().catch(() => ({}));
    const text = (next.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
    check("anthropic tool_result follow-up", follow.status === 200 && text.length > 0, short(text));
  } else {
    check("anthropic tool_result follow-up", false, "skipped: no tool_use");
  }
}

// 9. count_tokens
{
  const res = await post("/v1/messages/count_tokens", anthropicHeaders, {
    model: "claude-sonnet-4-5", messages: [{ role: "user", content: "你好" }],
  });
  const body = await res.json().catch(() => ({}));
  check("anthropic count_tokens", res.status === 200 && Number.isInteger(body.input_tokens) && body.input_tokens > 0, JSON.stringify(body));
}

// 10. Anthropic image input (Claude Code sends screenshots as base64 blocks)
{
  const res = await post("/v1/messages", anthropicHeaders, {
    model: "claude-sonnet-4-5", max_tokens: 200,
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: solidPng(64, [255, 0, 0]) } },
      { type: "text", text: "这张图是什么颜色？只回复一个词" },
    ] }],
  });
  const body = await res.json().catch(() => ({}));
  const text = (body.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
  check("anthropic image input", res.status === 200 && text.length > 0, res.status === 200 ? short(text) : JSON.stringify(body).slice(0, 300));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
