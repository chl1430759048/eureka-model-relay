// 尤里卡登录会话：只读解密 %APPDATA%\eureka-buddy\eureka-session.enc（Electron safeStorage v10 + DPAPI），
// 并在其上封装平台请求（401 → reload → renew → 重试）。
// 本模块对 userDataDir 只读，绝不写文件；不打印任何 token 或密钥。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createDecipheriv } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export class PlatformError extends Error {
  /**
   * @param {number} status HTTP 状态；HTTP 2xx 但业务 code !== 200 时为 502
   * @param {string} message 平台返回的 message（已脱敏，截到 500 字符）
   * @param {{ code?: any }} [opts] code：平台包裹里的业务 code（没有则为 null）
   */
  constructor(status, message, { code = null } = {}) {
    super(message);
    this.name = 'PlatformError';
    this.status = status;
    this.code = code;
  }
}

const READ_FAILED = '无法读取尤里卡登录会话，请在 Eureka Desktop 登录后重试';
const EXPIRED = '尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站';
const RENEW_PATH = '/ee/web/verify/login/token/new';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_MESSAGE = 500;

const oneLine = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** 读取阶段的安全失败原因：只含我们自己写的文字或系统错误码，绝不含文件内容。 */
class ReadFailure extends Error {}

// 待解密的数据从标准输入传给 PowerShell（不进命令行），密钥从 stdout 收回（不落盘、不进日志）。
const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$key = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($key))',
].join('; ');

/**
 * 默认的 DPAPI 解密：Windows CurrentUser 作用域。
 * @param {Buffer} blob 去掉 'DPAPI' 前缀后的 encrypted_key
 * @returns {Buffer} 32 字节 AES 密钥
 */
export function defaultUnprotect(blob) {
  let out;
  try {
    out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', DPAPI_SCRIPT], {
      input: Buffer.from(blob).toString('base64'),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20000,
      windowsHide: true,
    });
  } catch (err) {
    // 只取 stderr 摘要；stdout 里即使有内容也不带进错误消息。
    const detail = oneLine(err?.stderr || err?.message || '', 200);
    throw new Error(`DPAPI 解密失败${detail ? `：${detail}` : ''}`);
  }
  const key = Buffer.from(String(out).trim(), 'base64');
  if (key.length !== 32) throw new Error('DPAPI 解密结果不是 32 字节密钥');
  return key;
}

const isOk = (res) => (typeof res.ok === 'boolean' ? res.ok : res.status >= 200 && res.status < 300);

async function readText(res) {
  if (typeof res.text === 'function') return res.text();
  return JSON.stringify(await res.json());
}

function parseEnvelope(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// HTTP 401 视为登录失效；HTTP 2xx 但业务 code 为 401 也按失效处理（网关常见的返回方式）。
const isAuthFailure = (res, envelope) => [401, 418].includes(res.status) || (isOk(res) && [401, 418].includes(envelope?.code));

/**
 * @param {{ userDataDir: string, origin: string, fetchImpl?: typeof fetch, unprotect?: (blob: Buffer) => Buffer }} options
 */
export function createSession({ userDataDir, origin, fetchImpl = fetch, unprotect = defaultUnprotect } = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir) throw new TypeError('createSession 需要 userDataDir');
  if (typeof origin !== 'string' || !origin) throw new TypeError('createSession 需要 origin');

  const base = origin.replace(/\/+$/, '');
  const statePath = join(userDataDir, 'Local State');
  const sessionPath = join(userDataDir, 'eureka-session.enc');

  let credentialCache = null; // 最近一次成功读取/续期的 Credential
  let cachedBlob = null; // 已解密的 DPAPI blob
  let cachedKey = null; // 对应的 32 字节 AES 密钥
  let renewInFlight = null; // 并发续期共享的 Promise
  const secrets = new Set(); // 出现过的 token，用于错误消息脱敏

  function remember(token) {
    secrets.add(token);
    if (secrets.size > 16) secrets.delete(secrets.values().next().value);
  }

  function redact(text) {
    let out = text;
    for (const s of secrets) if (s.length >= 6) out = out.split(s).join('[REDACTED]');
    return out;
  }

  function keyFor(blob) {
    if (cachedKey && cachedBlob && cachedBlob.equals(blob)) return cachedKey;
    let key;
    try {
      key = unprotect(blob);
    } catch (err) {
      const detail = unprotect === defaultUnprotect ? oneLine(err?.message, 200) : '';
      throw new ReadFailure(`DPAPI 解密失败${detail ? `：${detail}` : ''}`);
    }
    if (!key || key.byteLength !== 32) throw new ReadFailure('DPAPI 解密结果不是 32 字节密钥');
    cachedBlob = Buffer.from(blob);
    cachedKey = Buffer.from(key);
    return cachedKey;
  }

  // 读盘 + 解密 + 校验；任何失败都是 SessionExpiredError。
  function load() {
    try {
      let state;
      try {
        state = JSON.parse(readFileSync(statePath, 'utf8'));
      } catch (err) {
        throw new ReadFailure(err instanceof SyntaxError ? 'Local State 不是合法的 JSON' : (err?.code ?? err?.name));
      }
      const b64 = state?.os_crypt?.encrypted_key;
      if (typeof b64 !== 'string' || !b64) throw new ReadFailure('Local State 缺少 os_crypt.encrypted_key');
      const raw = Buffer.from(b64, 'base64');
      if (raw.length <= 5 || raw.subarray(0, 5).toString('latin1') !== 'DPAPI') {
        throw new ReadFailure('encrypted_key 不是 DPAPI 格式');
      }
      const key = keyFor(raw.subarray(5));

      let enc;
      try {
        enc = readFileSync(sessionPath);
      } catch (err) {
        throw new ReadFailure(err?.code ?? err?.name);
      }
      if (enc.length < 3 + 12 + 16 || enc.subarray(0, 3).toString('latin1') !== 'v10') {
        throw new ReadFailure('会话文件不是 safeStorage v10 格式');
      }
      let plain;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, enc.subarray(3, 15));
        decipher.setAuthTag(enc.subarray(enc.length - 16));
        plain = Buffer.concat([decipher.update(enc.subarray(15, enc.length - 16)), decipher.final()]);
      } catch {
        throw new ReadFailure('AES-GCM 解密失败（密钥不匹配或文件已损坏）');
      }
      let obj;
      try {
        obj = JSON.parse(plain.toString('utf8'));
      } catch {
        throw new ReadFailure('会话明文不是合法的 JSON');
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ReadFailure('会话明文不是 JSON 对象');
      if (typeof obj.token !== 'string' || !obj.token) throw new ReadFailure('会话缺少 token');
      if (typeof obj.clientData !== 'string' || !obj.clientData) throw new ReadFailure('会话缺少 clientData');

      const cred = { token: obj.token, clientData: obj.clientData };
      if (typeof obj.org === 'string' && obj.org) cred.org = obj.org;
      return cred;
    } catch (err) {
      const reason = err instanceof ReadFailure ? err.message : (err?.code ?? err?.name ?? '未知错误');
      throw new SessionExpiredError(`${READ_FAILED}（${reason}）`);
    }
  }

  /** 同步；首次调用时解密，之后用内存缓存。 */
  function credential() {
    if (!credentialCache) credentialCache = load();
    remember(credentialCache.token);
    return { ...credentialCache };
  }

  /** 同步；重新读盘并解密。失败时抛 SessionExpiredError，内存里的旧值保持不变。 */
  function reload() {
    const fresh = load();
    credentialCache = fresh;
    remember(fresh.token);
    return { ...fresh };
  }

  function platformError(res, envelope) {
    const ok = isOk(res);
    const code = envelope ? (envelope.code ?? null) : null;
    const raw = envelope?.message;
    const fallback = ok
      ? `尤里卡平台返回业务错误（code ${String(code)}）`
      : `尤里卡平台请求失败（HTTP ${res.status}）`;
    const message = typeof raw === 'string' && raw.trim() ? raw : fallback;
    return new PlatformError(ok ? 502 : res.status, redact(message).slice(0, MAX_MESSAGE), { code });
  }

  function networkError(err) {
    const code = err?.cause?.code ?? err?.code;
    const why = code ?? oneLine(err?.message ?? '网络错误', 120);
    return new PlatformError(502, redact(`无法连接尤里卡平台（${why}）`).slice(0, MAX_MESSAGE), {
      code: 'PLATFORM_UNREACHABLE',
    });
  }

  async function send(path, { method, body, platform, signal, timeoutMs }) {
    const cred = credential();
    const headers = {
      'x-token': cred.token,
      'x-platform': platform,
      'x-request-id': randomUUID(),
      accept: 'application/json',
    };
    if (cred.org) headers['x-org'] = cred.org;
    let payload;
    if (body !== undefined && body !== null) {
      headers['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }

    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
    const signals = [signal, timeout].filter(Boolean);
    const combined = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    let res;
    let text;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers, body: payload, redirect: 'error', signal: combined });
      text = await readText(res);
    } catch (err) {
      if (signal?.aborted) throw err; // 调用方主动中止：原样抛出
      if (timeout?.aborted) throw new PlatformError(504, '尤里卡平台请求超时', { code: 'PLATFORM_TIMEOUT' });
      throw networkError(err);
    }
    return { res, envelope: parseEnvelope(text) };
  }

  async function doRenew() {
    const cred = credential();
    const headers = {
      'x-token': cred.token,
      'x-platform': 'ai',
      'x-request-id': randomUUID(),
      accept: 'application/json',
    };
    if (cred.org) headers['x-org'] = cred.org;
    const url = `${base}${RENEW_PATH}?clientData=${encodeURIComponent(cred.clientData)}`;
    const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);

    let res;
    let text;
    try {
      res = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: timeout });
      text = await readText(res);
    } catch (err) {
      if (timeout.aborted) throw new PlatformError(504, '尤里卡平台续期请求超时', { code: 'PLATFORM_TIMEOUT' });
      throw networkError(err);
    }
    const envelope = parseEnvelope(text);
    if (isAuthFailure(res, envelope)) throw new SessionExpiredError(EXPIRED);
    if (!isOk(res) || envelope?.code !== 200) throw platformError(res, envelope);

    const token = envelope.result;
    if (typeof token !== 'string' || !token) throw new PlatformError(502, '尤里卡平台续期返回格式不正确');
    // 只更新内存，绝不写文件。
    credentialCache = { ...(credentialCache ?? cred), token };
    remember(token);
    return token;
  }

  /** 返回新 token；只更新内存。并发调用共享同一次续期请求。 */
  function renew() {
    if (!renewInFlight) {
      renewInFlight = doRenew().finally(() => {
        renewInFlight = null;
      });
    }
    return renewInFlight;
  }

  // 网关拒绝临时密钥时：优先取桌面端已轮换的会话，必要时续期。
  async function refreshCredential() {
    try {
      reload();
    } catch {
      // 文件暂时不可读时保留已验证的内存会话。
    }
    await renew();
    return credential();
  }

  /**
   * @param {string} path 以 / 开头的平台路径
   * @param {{ method?: string, body?: any, platform?: string, signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<any>} {code,message,result} 里的 result
   */
  async function request(path, { method = 'GET', body, platform = 'ab', signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('request 的 path 必须以 / 开头');
    const opts = { method, body, platform, signal, timeoutMs };
    let stage = 0; // 0：首次；1：reload 后重试；2：renew 后重试
    for (;;) {
      const { res, envelope } = await send(path, opts);
      if (!isAuthFailure(res, envelope)) {
        if (!isOk(res) || envelope?.code !== 200) throw platformError(res, envelope);
        return envelope.result;
      }
      if (stage === 0) {
        reload();
        stage = 1;
      } else if (stage === 1) {
        await renew();
        stage = 2;
      } else {
        throw new SessionExpiredError(EXPIRED);
      }
    }
  }

  return { credential, reload, renew, refreshCredential, request };
}
