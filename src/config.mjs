// 中转站配置：overrides > 环境变量 > config.json（可选） > 默认值。
// 只读 config.json；唯一可能的写操作是首次生成 .relay-key。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';

/** 项目根目录（本文件在 src/ 下）。 */
const RELAY_DIR = fileURLToPath(new URL('..', import.meta.url));

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const TRUE_WORDS = new Set(['1', 'true', 'yes', 'on']);

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  defaultModel: null,
  anthropicModel: null,
  anthropicSmallModel: null,
  anthropicThinking: true,
  logBodies: false,
  maxBodyBytes: 33554432,
  allowNonLoopback: false,
  limitTokens: null,
  limitEnforce: false,
};

// 字段 -> 环境变量名（config.json 的键与字段同名）。
const ENV_NAMES = {
  host: 'RELAY_HOST',
  port: 'RELAY_PORT',
  key: 'RELAY_KEY',
  userDataDir: 'EUREKA_USER_DATA',
  origin: 'EUREKA_ORIGIN',
  mopassBaseUrl: 'MOPASS_BASE_URL',
  defaultModel: 'RELAY_DEFAULT_MODEL',
  anthropicModel: 'RELAY_ANTHROPIC_MODEL',
  anthropicSmallModel: 'RELAY_ANTHROPIC_SMALL_MODEL',
  anthropicThinking: 'RELAY_ANTHROPIC_THINKING',
  logBodies: 'RELAY_LOG_BODIES',
  maxBodyBytes: 'RELAY_MAX_BODY_BYTES',
  allowNonLoopback: 'RELAY_ALLOW_NON_LOOPBACK',
  limitTokens: 'RELAY_LIMIT_TOKENS',
  limitEnforce: 'RELAY_LIMIT_ENFORCE',
};

const isBlank = (v) => typeof v === 'string' && v.trim() === '';
const isPresent = (v) => v !== undefined && v !== null && !isBlank(v);

function asString(field, v) {
  if (typeof v !== 'string') throw new Error(`配置项 ${field} 必须是字符串`);
  return v.trim();
}

function asInt(field, v, min, max) {
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d+$/.test(v.trim())) n = Number(v.trim());
  else throw new Error(`配置项 ${field} 必须是整数（收到 ${JSON.stringify(v)}）`);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`配置项 ${field} 超出范围 ${min}–${max}（收到 ${JSON.stringify(v)}）`);
  }
  return n;
}

/** `1` / `true` / `yes` / `on` 为真，其余为假。 */
function asBool(field, v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1;
  if (typeof v === 'string') return TRUE_WORDS.has(v.trim().toLowerCase());
  throw new Error(`配置项 ${field} 必须是布尔值`);
}

function asHttps(field, v) {
  const s = asString(field, v);
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`配置项 ${field} 不是合法的 URL：${s}`);
  }
  if (url.protocol !== 'https:') throw new Error(`配置项 ${field} 必须是 https 地址（收到 ${s}）`);
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function defaultUserDataDir(env) {
  if (typeof env.APPDATA === 'string' && env.APPDATA.trim()) return join(env.APPDATA.trim(), 'eureka-buddy');
  if (process.platform === 'win32') return join(homedir(), 'AppData', 'Roaming', 'eureka-buddy');
  return join(homedir(), '.config', 'eureka-buddy');
}

function readConfigFile(baseDir) {
  const file = join(baseDir, 'config.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw new Error(`无法读取配置文件 ${file}（${err?.code ?? err?.name}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`配置文件 ${file} 不是合法的 JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件 ${file} 必须是 JSON 对象`);
  }
  return parsed;
}

/** key 缺失时：先读 relay/.relay-key；没有就生成 32 字节随机 hex 并写入（0600）。 */
function resolveKey(explicit, baseDir) {
  if (explicit !== undefined) return explicit;
  const keyFile = join(baseDir, '.relay-key');
  const read = () => {
    try {
      return readFileSync(keyFile, 'utf8').trim();
    } catch (err) {
      if (err?.code === 'ENOENT') return '';
      throw new Error(`无法读取本地 key 文件 ${keyFile}（${err?.code ?? err?.name}）`);
    }
  };
  const existing = read();
  if (existing) return existing;

  const key = randomBytes(32).toString('hex');
  const write = (flag) => writeFileSync(keyFile, `${key}\n`, { mode: 0o600, flag });
  try {
    write('wx'); // 另一个进程抢先创建时不会覆盖它
  } catch (err) {
    if (err?.code !== 'EEXIST') throw new Error(`无法写入本地 key 文件 ${keyFile}（${err?.code ?? err?.name}）`);
    if (read()) return read();
    write('w');
  }
  return key;
}

/**
 * @param {object} [overrides] 最高优先级的覆盖值（字段名与返回对象一致）
 * @param {{ baseDir?: string, env?: Record<string, string|undefined> }} [options]
 *   baseDir：存放 config.json 与 .relay-key 的目录，默认 relay/；
 *   env：环境变量来源，默认 process.env。两者只为测试与嵌入使用而设。
 */
export function loadConfig(overrides = {}, { baseDir = RELAY_DIR, env = process.env } = {}) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const e = env && typeof env === 'object' ? env : {};
  const file = readConfigFile(baseDir);

  const get = (field) => {
    if (isPresent(ov[field])) return ov[field];
    if (isPresent(e[ENV_NAMES[field]])) return e[ENV_NAMES[field]];
    if (isPresent(file[field])) return file[field];
    return undefined;
  };

  const host = asString('host', get('host') ?? DEFAULTS.host);
  const port = asInt('port', get('port') ?? DEFAULTS.port, 0, 65535);
  const userDataDir = asString('userDataDir', get('userDataDir') ?? defaultUserDataDir(e));
  const origin = asHttps('origin', get('origin') ?? 'https://your-platform.example.com');
  const mopassBaseUrl = asHttps('mopassBaseUrl', get('mopassBaseUrl') ?? 'https://your-gateway.example.com/v1');
  if (origin === 'https://your-platform.example.com' || mopassBaseUrl === 'https://your-gateway.example.com/v1') {
    throw new Error('必须配置 EUREKA_ORIGIN 和 MOPASS_BASE_URL（或 config.json 的 origin、mopassBaseUrl）');
  }
  const optString = (field) => {
    const v = get(field);
    return v === undefined ? null : asString(field, v);
  };
  const defaultModel = optString('defaultModel');
  const anthropicModel = optString('anthropicModel');
  const anthropicSmallModel = optString('anthropicSmallModel');
  const anthropicThinking = asBool('anthropicThinking', get('anthropicThinking') ?? DEFAULTS.anthropicThinking);
  const logBodies = asBool('logBodies', get('logBodies') ?? DEFAULTS.logBodies);
  const maxBodyBytes = asInt('maxBodyBytes', get('maxBodyBytes') ?? DEFAULTS.maxBodyBytes, 1, Number.MAX_SAFE_INTEGER);
  const allowNonLoopback = asBool('allowNonLoopback', get('allowNonLoopback') ?? DEFAULTS.allowNonLoopback);
  const limitRaw = get('limitTokens');
  const limitTokens = limitRaw === undefined ? null : asInt('limitTokens', limitRaw, 1, Number.MAX_SAFE_INTEGER);
  const limitEnforce = asBool('limitEnforce', get('limitEnforce') ?? DEFAULTS.limitEnforce);

  if (!LOOPBACK_HOSTS.has(host.toLowerCase()) && !allowNonLoopback) {
    throw new Error(
      `host "${host}" 不是回环地址：中转站只允许监听 127.0.0.1、::1 或 localhost。` +
        '如确需对外监听，请同时设置 RELAY_ALLOW_NON_LOOPBACK=1（或 config.json 的 allowNonLoopback: true）。',
    );
  }

  // 校验全部通过后才可能写 key 文件。
  const explicitKey = get('key');
  const key = resolveKey(explicitKey === undefined ? undefined : asString('key', explicitKey), baseDir);

  return {
    host,
    port,
    key,
    userDataDir,
    origin,
    mopassBaseUrl,
    defaultModel,
    anthropicModel,
    anthropicSmallModel,
    anthropicThinking,
    logBodies,
    maxBodyBytes,
    allowNonLoopback,
    limitTokens,
    limitEnforce,
  };
}
