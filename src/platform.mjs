// 平台接口：模型目录（带缓存）与每次请求现换的临时模型密钥。
import { PlatformError } from './session.mjs';

const CATALOG_TTL_MS = 60 * 1000;
const CATALOG_PATH = '/ee/proxy/ab/desktop/api/v1/client/models';
const EPHEMERAL_PATH = '/ee/proxy/ab/desktop/api/v1/client/model-authorization/ephemeral';
const BAD_CATALOG = '模型列表格式不正确';
const BAD_EPHEMERAL = '临时密钥返回格式不正确';

const badCatalog = () => new PlatformError(502, BAD_CATALOG);
const str = (v) => (typeof v === 'string' && v !== '' ? v : undefined);
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function strList(v, fallback) {
  const list = Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '') : [];
  return list.length > 0 || fallback.length === 0 ? list : [...fallback];
}

function normalizeModel(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw badCatalog();
  if (typeof item.code !== 'string' || !item.code) throw badCatalog();
  if (!isCount(item.contextWindow) || !isCount(item.maxOutputTokens)) throw badCatalog();

  const model = {
    code: item.code,
    displayName: str(item.displayName) ?? item.code,
    defaultModel: item.defaultModel === true,
    contextWindow: item.contextWindow,
    maxOutputTokens: item.maxOutputTokens,
    input: strList(item.input, ['text']),
    protocol: str(item.protocol) ?? 'OPENAI_COMPATIBLE',
    reasoningEfforts: strList(item.reasoningEfforts, []),
    unsupportedParameters: strList(item.unsupportedParameters, []),
  };
  for (const field of ['description', 'icon', 'thinking', 'reasoningEffort', 'toolCalling']) {
    const value = str(item[field]);
    if (value !== undefined) model[field] = value;
  }
  return model;
}

function normalizeCatalog(raw) {
  if (!Array.isArray(raw)) throw badCatalog();
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const model = normalizeModel(item);
    if (seen.has(model.code)) throw badCatalog();
    seen.add(model.code);
    out.push(model);
  }
  return out;
}

// 交给调用方的是副本，避免外部改动污染缓存。
const cloneModel = (m) => ({
  ...m,
  input: [...m.input],
  reasoningEfforts: [...m.reasoningEfforts],
  unsupportedParameters: [...m.unsupportedParameters],
});
const cloneModels = (list) => list.map(cloneModel);

const abortReason = (signal) => signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');

/** 调用方的 signal 只中止它自己的等待；共享的拉取继续跑完并填好缓存。 */
function withSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** @param {{ session: { request(path: string, opts?: object): Promise<any> } }} options */
export function createPlatform({ session } = {}) {
  if (!session || typeof session.request !== 'function') throw new TypeError('createPlatform 需要 session.request');

  let cache = null; // 最近一次成功拉到的目录（已规范化）
  let cacheAt = 0;
  let inFlight = null; // 正在进行的拉取，并发调用共享

  function catalog({ refresh = false, signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (!refresh && cache) return Promise.resolve(cloneModels(cache));
    if (!inFlight) {
      inFlight = (async () => {
        const list = normalizeCatalog(await session.request(CATALOG_PATH, { method: 'GET' }));
        cache = list;
        cacheAt = Date.now();
        return list;
      })().finally(() => {
        inFlight = null;
      });
    }
    return withSignal(inFlight.then(cloneModels), signal);
  }

  async function ephemeralToken({ signal, refresh = false, timeoutMs } = {}) {
    if (refresh) await session.refreshCredential();
    const result = await session.request(EPHEMERAL_PATH, { method: 'POST', signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    const token = result?.credential?.token;
    if (typeof token !== 'string' || !token) throw new PlatformError(502, BAD_EPHEMERAL);
    return token;
  }

  async function catalogStatus() {
    const ageMs = cache ? Date.now() - cacheAt : null;
    let check;
    if (cache && ageMs < CATALOG_TTL_MS) check = { ok: true, models: cache.length };
    else {
      try {
        check = { ok: true, models: (await catalog({ refresh: true })).length };
      } catch (error) {
        check = { ok: false, models: cache?.length ?? 0, message: error?.message ?? '模型目录不可用' };
      }
    }
    return {
      ok: check.ok, stage: 'catalog', session: check.ok ? 'ok' : 'unknown',
      models: check.models, cacheAgeMs: cache ? Date.now() - cacheAt : null,
      catalog: check.ok ? 'ok' : 'error', credential: check.ok ? 'ok' : 'unknown',
      ephemeral: 'unchecked', upstream: 'unchecked',
      message: check.message,
    };
  }

  function models() {
    return cache ? cloneModels(cache) : [];
  }

  function defaultModel() {
    if (!cache || cache.length === 0) return undefined;
    return cloneModel(cache.find((m) => m.defaultModel) ?? cache[0]);
  }

  return { catalog, catalogStatus, ephemeralToken, models, defaultModel };
}
