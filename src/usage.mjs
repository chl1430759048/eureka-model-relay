// 用量统计：每次请求结束时记录一次，落盘到 relay/usage.jsonl。
// 只记模型、token 数、耗时和端点，不记任何对话内容。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_LINES = 50000;
const MAX_RECENT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeUsage(usage) {
  const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  const input = count(usage?.prompt_tokens);
  const output = count(usage?.completion_tokens);
  const cached = count(usage?.prompt_tokens_details?.cached_tokens);
  return { input, output, cached: Math.min(cached, input), total: count(usage?.total_tokens) || input + output };
}

export function createUsage({ baseDir, prices, clock = () => Date.now(), limit = null, enforce = false }) {
  const dir = join(baseDir, "usage");
  const file = join(dir, "usage.jsonl");
  let records = [];
  let lines = 0;
  let sequence = 0;
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    lines = text.split("\n").filter((line) => line.trim()).length;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (typeof record?.model === "string" && Number.isFinite(record.ts)) {
          records.push(record);
          sequence = Math.max(sequence, Number(record.id) || 0);
        }
      } catch {
        // 忽略损坏的行
      }
    }
    if (records.length > MAX_RECENT) records = records.slice(-MAX_RECENT);
  }

  function append(record) {
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, JSON.stringify(record) + "\n");
    lines++;
    if (lines > MAX_LINES) {
      // 只保留最近的一半，避免文件无限增长
      const keep = records.slice(-Math.floor(MAX_LINES / 2));
      const text = keep.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      writeFileSync(file + ".tmp", text);
      renameSync(file + ".tmp", file);
      lines = keep.length;
    }
  }

  function record({ model, usage, endpoint, stream, ms, status = "ok" }) {
    load();
    const normalized = normalizeUsage(usage);
    const entry = {
      id: ++sequence,
      ts: clock(),
      model,
      ...normalized,
      endpoint,
      stream: Boolean(stream),
      ms: Math.max(0, Math.round(ms ?? 0)),
      status,
    };
    records.push(entry);
    if (records.length > MAX_RECENT) records.shift();
    try {
      append(entry);
    } catch {
      // 统计写盘失败不影响转发
    }
    return entry;
  }

  function costOf(entry) {
    const price = prices?.[entry.model];
    if (!price) return null;
    const cached = entry.cached ?? 0;
    const fresh = Math.max(0, entry.input - cached);
    return (fresh * price.input + cached * price.cacheRead + entry.output * price.output) / 1_000_000;
  }

  function sum(entries) {
    const total = { requests: 0, input: 0, output: 0, cached: 0, cost: 0, priced: 0, unpriced: 0 };
    for (const entry of entries) {
      total.requests++;
      total.input += entry.input;
      total.output += entry.output;
      total.cached += entry.cached ?? 0;
      const cost = costOf(entry);
      if (cost === null) total.unpriced++;
      else {
        total.cost += cost;
        total.priced++;
      }
    }
    return total;
  }

  function summary() {
    load();
    const now = clock();
    const today = new Date(now).toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    const all = sum(records);
    const byModel = new Map();
    for (const entry of records) {
      if (!byModel.has(entry.model)) byModel.set(entry.model, []);
      byModel.get(entry.model).push(entry);
    }
    return {
      today: sum(records.filter((entry) => new Date(entry.ts).toISOString().slice(0, 10) === today)),
      month: sum(records.filter((entry) => new Date(entry.ts).toISOString().slice(0, 7) === month)),
      all,
      byModel: [...byModel.entries()].map(([model, entries]) => ({ model, ...sum(entries) })).sort((a, b) => b.output - a.output),
      recent: records.slice(-50).reverse(),
      limit,
      enforce,
      over: limit !== null && all.total >= limit,
      prices,
      note: "统计自中转站启动以来经过它的请求，不含尤里卡桌面端和其他客户端的用量。平台额度接口在当前版本不可用。",
    };
  }

  return { record, summary, costOf, normalizeUsage };
}
