// 只记生命周期、状态和错误摘要；绝不记 token、key、请求体或完整进程命令行。
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;
const redact = (line) => String(line ?? "")
  .replace(/local key:\s*\S+/gi, "local key: [REDACTED]")
  .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
  .replace(/([?&](?:token|key|clientData)=)[^\s&]+/gi, "$1[REDACTED]")
  .replace(/(["']?(?:token|key|credential|clientData)["']?\s*[:=]\s*["'])[^"']+/gi, "$1[REDACTED]")
  .replace(/\s+/g, " ").trim().slice(0, 1200);

export function createPersistentLog(file) {
  let checkedSize = false;
  const write = (source, message) => {
    try {
      mkdirSync(dirname(file), { recursive: true });
      if (!checkedSize) {
        checkedSize = true;
        if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
      }
      appendFileSync(file, `${new Date().toISOString()} [${source}] ${redact(message)}\n`, { mode: 0o600 });
    } catch {
      // 日志不可写不应影响转发或守护。
    }
  };
  return {
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
    child: (source) => (message) => write(source, message),
  };
}
