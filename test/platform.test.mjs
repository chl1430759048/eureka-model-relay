import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlatform } from '../src/platform.mjs';
import { PlatformError } from '../src/session.mjs';

const CATALOG_PATH = '/ee/proxy/ab/desktop/api/v1/client/models';
const EPHEMERAL_PATH = '/ee/proxy/ab/desktop/api/v1/client/model-authorization/ephemeral';
const BAD_CATALOG = '模型列表格式不正确';
const BAD_EPHEMERAL = '临时密钥返回格式不正确';

const FULL = {
  code: 'qwen4-max',
  displayName: 'Qwen4 Max',
  description: '旗舰模型',
  icon: 'https://cdn.example.test/qwen.png',
  defaultModel: true,
  contextWindow: 128000,
  maxOutputTokens: 8192,
  input: ['text', 'image'],
  protocol: 'OPENAI_COMPATIBLE',
  thinking: 'BOTH',
  reasoningEfforts: ['LOW', 'HIGH'],
  reasoningEffort: 'HIGH',
  toolCalling: 'TOOL_CALL',
  unsupportedParameters: ['temperature'],
};
const MINIMAL = { code: 'deepseek-v4.1-flash', contextWindow: 64000, maxOutputTokens: 4096 };
const MINIMAL_NORMALIZED = {
  code: 'deepseek-v4.1-flash',
  displayName: 'deepseek-v4.1-flash',
  defaultModel: false,
  contextWindow: 64000,
  maxOutputTokens: 4096,
  input: ['text'],
  protocol: 'OPENAI_COMPATIBLE',
  reasoningEfforts: [],
  unsupportedParameters: [],
};

/** 假 session：记录每次 request 的 path 与 opts，由 responder 决定返回什么。 */
function fakeSession(responder) {
  const calls = [];
  return {
    calls,
    request: async (path, opts = {}) => {
      calls.push({ path, opts });
      return responder(path, opts, calls.length);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const isBadCatalog = (err) => err instanceof PlatformError && err.status === 502 && err.message === BAD_CATALOG;

test('目录规范化：补默认值，保留已给字段，丢弃未知字段', async () => {
  const session = fakeSession(() => [
    { ...FULL, vendor: 'aliyun', quota: { left: 10 } },
    MINIMAL,
    { ...MINIMAL, code: 'kimi-k3.1-pro', defaultModel: false, input: [], reasoningEfforts: ['MAX', 7, ''], unsupportedParameters: 'temperature', thinking: 1, toolCalling: null, description: '' },
  ]);
  const platform = createPlatform({ session });
  const list = await platform.catalog();

  assert.deepEqual(list[0], FULL); // 已给字段原样保留，未知字段 vendor / quota 被丢弃
  assert.deepEqual(list[1], MINIMAL_NORMALIZED);
  assert.deepEqual(list[2], {
    ...MINIMAL_NORMALIZED,
    code: 'kimi-k3.1-pro',
    displayName: 'kimi-k3.1-pro', // 缺 displayName 时回落到自己的 code
    reasoningEfforts: ['MAX'], // 非字符串项被过滤
    unsupportedParameters: [], // 不是数组 → 默认 []
  });
  assert.deepEqual(platform.models(), list);
  assert.deepEqual(platform.defaultModel(), FULL);
});

test('目录：路径与方法；空目录是合法的', async () => {
  const session = fakeSession(() => []);
  const platform = createPlatform({ session });
  assert.deepEqual(await platform.catalog(), []);
  assert.deepEqual(session.calls, [{ path: CATALOG_PATH, opts: { method: 'GET' } }]);
  assert.deepEqual(platform.models(), []);
  assert.equal(platform.defaultModel(), undefined);
});

test('目录：默认走缓存，refresh: true 强制重新拉取', async () => {
  let version = 1;
  const session = fakeSession(() => (version === 1 ? [FULL] : [FULL, MINIMAL]));
  const platform = createPlatform({ session });

  assert.deepEqual(platform.models(), []); // 还没拉过
  assert.deepEqual(await platform.catalog(), [FULL]);
  assert.deepEqual(await platform.catalog(), [FULL]);
  assert.deepEqual(await platform.catalog({ refresh: false }), [FULL]);
  assert.equal(session.calls.length, 1);

  version = 2;
  assert.deepEqual(await platform.catalog({ refresh: true }), [FULL, MINIMAL_NORMALIZED]);
  assert.equal(session.calls.length, 2);
  assert.deepEqual(await platform.catalog(), [FULL, MINIMAL_NORMALIZED]);
  assert.equal(session.calls.length, 2);
  assert.deepEqual(platform.models(), [FULL, MINIMAL_NORMALIZED]);
});

test('目录：并发调用共享同一个请求（含 refresh）', async () => {
  const gate = deferred();
  const session = fakeSession(() => gate.promise);
  const platform = createPlatform({ session });

  const p1 = platform.catalog();
  const p2 = platform.catalog();
  const p3 = platform.catalog({ refresh: true });
  assert.equal(session.calls.length, 1);

  gate.resolve([FULL]);
  assert.deepEqual(await p1, [FULL]);
  assert.deepEqual(await p2, [FULL]);
  assert.deepEqual(await p3, [FULL]);
  assert.equal(session.calls.length, 1);
  assert.deepEqual(platform.models(), [FULL]);
});

test('目录：拉取失败不污染缓存，之后可以重试', async () => {
  let fail = true;
  const session = fakeSession(() => {
    if (fail) throw new PlatformError(500, '平台错误');
    return [MINIMAL];
  });
  const platform = createPlatform({ session });

  await assert.rejects(platform.catalog(), (err) => err instanceof PlatformError && err.status === 500);
  assert.deepEqual(platform.models(), []);

  fail = false;
  assert.deepEqual(await platform.catalog(), [MINIMAL_NORMALIZED]);

  // 刷新失败：保留上一次成功的目录
  fail = true;
  await assert.rejects(platform.catalog({ refresh: true }), PlatformError);
  assert.deepEqual(platform.models(), [MINIMAL_NORMALIZED]);
  assert.deepEqual(await platform.catalog(), [MINIMAL_NORMALIZED]); // 命中缓存，不再请求
  assert.equal(session.calls.length, 3);
});

test('目录：并发请求失败时所有调用者都拿到同一个错误，之后重新发请求', async () => {
  const gate = deferred();
  let n = 0;
  const session = fakeSession(() => {
    n++;
    return n === 1 ? gate.promise : Promise.resolve([MINIMAL]);
  });
  const platform = createPlatform({ session });

  const p1 = platform.catalog();
  const p2 = platform.catalog();
  gate.reject(new PlatformError(503, '忙'));
  await assert.rejects(p1, (err) => err instanceof PlatformError && err.status === 503);
  await assert.rejects(p2, (err) => err instanceof PlatformError && err.status === 503);
  assert.deepEqual(platform.models(), []);

  assert.deepEqual(await platform.catalog(), [MINIMAL_NORMALIZED]);
  assert.equal(session.calls.length, 2);
});

test('目录格式错误：result 不是数组 / 缺字段 / code 重复 → PlatformError(502, "模型列表格式不正确")', async () => {
  const bad = [
    null,
    undefined,
    'x',
    123,
    {},
    [null],
    ['qwen4-max'],
    [{ ...MINIMAL, code: '' }],
    [{ ...MINIMAL, code: 7 }],
    [{ contextWindow: 1, maxOutputTokens: 1 }],
    [{ code: 'a', maxOutputTokens: 1 }],
    [{ code: 'a', contextWindow: 1 }],
    [{ code: 'a', contextWindow: null, maxOutputTokens: 1 }],
    [{ code: 'a', contextWindow: '128000', maxOutputTokens: 1 }],
    [{ code: 'a', contextWindow: 1, maxOutputTokens: NaN }],
    [{ code: 'a', contextWindow: -1, maxOutputTokens: 1 }],
    [MINIMAL, { ...MINIMAL }],
    [MINIMAL, FULL, { ...FULL }],
  ];
  for (const result of bad) {
    const session = fakeSession(() => result);
    const platform = createPlatform({ session });
    await assert.rejects(platform.catalog(), isBadCatalog, JSON.stringify(result));
    assert.deepEqual(platform.models(), []);
    assert.equal(platform.defaultModel(), undefined);
  }

  // code 只在大小写上不同不算重复
  const session = fakeSession(() => [MINIMAL, { ...MINIMAL, code: 'DeepSeek-V4.1-Flash' }]);
  assert.equal((await createPlatform({ session }).catalog()).length, 2);
});

test('defaultModel()：取 defaultModel 为 true 的那个，否则第一个', async () => {
  const both = await createPlatform({ session: fakeSession(() => [MINIMAL, FULL]) }).catalog();
  const platform = createPlatform({ session: fakeSession(() => [MINIMAL, FULL]) });
  await platform.catalog();
  assert.deepEqual(platform.defaultModel(), FULL);
  assert.deepEqual(both[1], FULL);

  const none = createPlatform({ session: fakeSession(() => [MINIMAL, { ...FULL, defaultModel: false }]) });
  await none.catalog();
  assert.deepEqual(none.defaultModel(), MINIMAL_NORMALIZED);

  // 多个为 true 时取第一个
  const multi = createPlatform({ session: fakeSession(() => [{ ...MINIMAL, defaultModel: true }, FULL]) });
  await multi.catalog();
  assert.equal(multi.defaultModel().code, 'deepseek-v4.1-flash');
});

test('返回的是副本：改动结果不影响缓存', async () => {
  const session = fakeSession(() => [{ ...FULL, input: ['text'], reasoningEfforts: ['LOW'], unsupportedParameters: [] }]);
  const platform = createPlatform({ session });
  const list = await platform.catalog();
  list[0].code = 'changed';
  list[0].input.push('video');
  list[0].reasoningEfforts.length = 0;
  list.length = 0;

  const again = platform.models();
  assert.equal(again.length, 1);
  assert.equal(again[0].code, 'qwen4-max');
  assert.deepEqual(again[0].input, ['text']);
  assert.deepEqual(again[0].reasoningEfforts, ['LOW']);

  const def = platform.defaultModel();
  def.displayName = 'changed';
  assert.equal(platform.defaultModel().displayName, 'Qwen4 Max');
  assert.deepEqual(await platform.catalog(), again);
  assert.equal(session.calls.length, 1);
});

test('catalog 的 signal：只中止调用者自己的等待，共享的拉取仍会完成并填好缓存', async () => {
  const gate = deferred();
  const session = fakeSession(() => gate.promise);
  const platform = createPlatform({ session });

  const ac = new AbortController();
  const cancelled = platform.catalog({ signal: ac.signal });
  const other = platform.catalog();
  ac.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });

  gate.resolve([FULL]);
  assert.deepEqual(await other, [FULL]);
  assert.deepEqual(platform.models(), [FULL]);
  assert.equal(session.calls.length, 1);

  // 已中止的 signal：直接拒绝，不发请求
  await assert.rejects(platform.catalog({ refresh: true, signal: ac.signal }), { name: 'AbortError' });
  assert.equal(session.calls.length, 1);
});

test('临时密钥：POST 取 result.credential.token，不缓存，signal 透传', async () => {
  let n = 0;
  const session = fakeSession((path) => {
    n++;
    return { quota: { left: n }, credential: { token: `ephemeral-${n}` } };
  });
  const platform = createPlatform({ session });
  const ac = new AbortController();

  assert.equal(await platform.ephemeralToken(), 'ephemeral-1');
  assert.equal(await platform.ephemeralToken({ signal: ac.signal }), 'ephemeral-2');
  assert.deepEqual(session.calls, [
    { path: EPHEMERAL_PATH, opts: { method: 'POST', signal: undefined } },
    { path: EPHEMERAL_PATH, opts: { method: 'POST', signal: ac.signal } },
  ]);
  assert.deepEqual(platform.models(), []); // 不碰目录缓存
});

test('临时密钥：请求失败原样抛出；返回格式不对 → PlatformError(502)', async () => {
  const failing = createPlatform({
    session: fakeSession(() => {
      throw new PlatformError(401, '未登录');
    }),
  });
  await assert.rejects(failing.ephemeralToken(), (err) => err instanceof PlatformError && err.status === 401);

  for (const result of [null, undefined, 'x', {}, { credential: null }, { credential: {} }, { credential: { token: '' } }, { credential: { token: 123 } }]) {
    const platform = createPlatform({ session: fakeSession(() => result) });
    await assert.rejects(
      platform.ephemeralToken(),
      (err) => err instanceof PlatformError && err.status === 502 && err.message === BAD_EPHEMERAL,
      JSON.stringify(result),
    );
  }
});

test('createPlatform 需要 session.request', () => {
  assert.throws(() => createPlatform(), TypeError);
  assert.throws(() => createPlatform({ session: {} }), TypeError);
  const platform = createPlatform({ session: fakeSession(() => []) });
  assert.deepEqual(Object.keys(platform).sort(), ['catalog', 'catalogStatus', 'defaultModel', 'ephemeralToken', 'models']);
});
