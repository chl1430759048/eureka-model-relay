import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createCipheriv } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createSession, SessionExpiredError, PlatformError, defaultUnprotect } from '../src/session.mjs';

const ORIGIN = 'https://ee.example.test';
const RENEW_PATH = '/ee/web/verify/login/token/new';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ_FAILED = '无法读取尤里卡登录会话，请在 Eureka Desktop 登录后重试';
const EXPIRED = '尤里卡登录已过期，请在 Eureka Desktop 重新登录后重启中转站';

const KEY = randomBytes(32);
const BLOB = Buffer.from('fake-dpapi-blob');
const unprotect = () => KEY;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eureka-relay-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Electron safeStorage v10：'v10' + 12 字节 IV + AES-256-GCM 密文 + 16 字节 tag。 */
function seal(plaintext, key = KEY) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from('v10'), iv, body, cipher.getAuthTag()]);
}

function writeState(dir, blob = BLOB, prefix = 'DPAPI') {
  const encryptedKey = Buffer.concat([Buffer.from(prefix), blob]).toString('base64');
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: encryptedKey } }));
}

/** 在临时目录里造一份会话夹具（默认用注入的 unprotect 对应的假 blob）。 */
function writeFixture(dir, session, { key = KEY, blob = BLOB, prefix = 'DPAPI' } = {}) {
  writeState(dir, blob, prefix);
  writeFileSync(join(dir, 'eureka-session.enc'), seal(JSON.stringify(session), key));
}

function snapshot(dir) {
  return readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name)).toString('base64')]);
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (result) => json(200, { code: 200, message: 'ok', result });
const unauthorized = () => json(401, { code: 401, message: '登录已失效' });
const isRenew = (url) => url.includes(RENEW_PATH);

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, headers: init.headers });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

const neverCalled = () => {
  throw new Error('fetchImpl 不应被调用');
};

const make = (dir, fetchImpl, extra = {}) =>
  createSession({ userDataDir: dir, origin: ORIGIN, fetchImpl, unprotect, ...extra });

// ---------- 解密 ----------

test('解密（注入 unprotect）：v10 + AES-256-GCM 往返，密钥按 blob 缓存', (t) => {
  const dir = tempDir(t);
  const session = { token: 'tok-1', clientData: 'cd-1', org: 'org-9' };
  writeFixture(dir, session);
  const seen = [];
  const s = make(dir, neverCalled, {
    unprotect: (blob) => {
      seen.push(Buffer.from(blob));
      return KEY;
    },
  });

  assert.deepEqual(s.credential(), session);
  assert.deepEqual(seen, [BLOB]); // 收到的是去掉 'DPAPI' 前缀后的 blob

  s.credential();
  s.reload();
  assert.equal(seen.length, 1); // blob 没变，unprotect 不再调用

  writeFixture(dir, { ...session, token: 'tok-2' }, { blob: Buffer.from('rotated-blob') });
  assert.equal(s.reload().token, 'tok-2');
  assert.equal(seen.length, 2); // blob 变了才重新解
  assert.deepEqual(seen[1], Buffer.from('rotated-blob'));
});

test('解密：没有 org 时 credential 不带 org 字段', (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok', clientData: 'cd' });
  const cred = make(dir, neverCalled).credential();
  assert.deepEqual(cred, { token: 'tok', clientData: 'cd' });
  assert.equal('org' in cred, false);
});

test('解密：credential() 返回副本，改它不影响内存缓存', (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok', clientData: 'cd', org: 'o' });
  const s = make(dir, neverCalled);
  const cred = s.credential();
  cred.token = 'tampered';
  delete cred.org;
  assert.deepEqual(s.credential(), { token: 'tok', clientData: 'cd', org: 'o' });
});

test('文件缺失、格式不对、解密失败：一律 SessionExpiredError，且消息不含 token / 密钥', (t) => {
  const good = { token: 'super-secret-token', clientData: 'cd' };
  const cases = (dir, encPath) => ({
    '目录为空': () => {},
    '只有 Local State': () => writeState(dir),
    '只有会话文件': () => writeFileSync(encPath, seal(JSON.stringify(good))),
    'Local State 不是 JSON': () => {
      writeFixture(dir, good);
      writeFileSync(join(dir, 'Local State'), '{"os_crypt":');
    },
    'Local State 缺 encrypted_key': () => {
      writeFixture(dir, good);
      writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: {} }));
    },
    'encrypted_key 没有 DPAPI 前缀': () => writeFixture(dir, good, { prefix: 'XXXXX' }),
    'unprotect 抛错': () => {
      writeFixture(dir, good);
      return 'throw';
    },
    'unprotect 返回的不是 32 字节': () => {
      writeFixture(dir, good);
      return 'short';
    },
    '会话文件前缀不是 v10': () => {
      writeFixture(dir, good);
      const enc = readFileSync(encPath);
      enc[0] = 0x76; // 'v'
      enc[1] = 0x31; // '1'
      enc[2] = 0x31; // '1'
      writeFileSync(encPath, enc);
    },
    '会话文件太短': () => {
      writeState(dir);
      writeFileSync(encPath, Buffer.from('v10short'));
    },
    '密文被改': () => {
      writeFixture(dir, good);
      const enc = readFileSync(encPath);
      enc[enc.length - 20] ^= 0xff;
      writeFileSync(encPath, enc);
    },
    'tag 被改': () => {
      writeFixture(dir, good);
      const enc = readFileSync(encPath);
      enc[enc.length - 1] ^= 0xff;
      writeFileSync(encPath, enc);
    },
    '密钥不匹配': () => writeFixture(dir, good, { key: randomBytes(32) }),
    '明文不是 JSON': () => {
      writeState(dir);
      writeFileSync(encPath, seal(`super-secret-token ${good.token}`));
    },
    '明文不是对象': () => {
      writeState(dir);
      writeFileSync(encPath, seal(JSON.stringify([good])));
    },
    '明文缺 token': () => writeFixture(dir, { clientData: 'cd' }),
    '明文缺 clientData': () => writeFixture(dir, { token: good.token }),
  });

  for (const name of Object.keys(cases('unused', 'unused'))) {
    const dir = tempDir(t); // 每个用例一个干净的目录
    const encPath = join(dir, 'eureka-session.enc');
    const mode = cases(dir, encPath)[name]();
    const s = createSession({
      userDataDir: dir,
      origin: ORIGIN,
      fetchImpl: neverCalled,
      unprotect: () => {
        if (mode === 'throw') throw new Error('boom');
        if (mode === 'short') return randomBytes(31);
        return KEY;
      },
    });
    assert.throws(() => s.credential(), (err) => {
      assert.ok(err instanceof SessionExpiredError, name);
      assert.ok(err instanceof Error, name);
      assert.equal(err.name, 'SessionExpiredError', name);
      assert.ok(err.message.startsWith(READ_FAILED), `${name}: ${err.message}`);
      assert.ok(!err.message.includes(good.token), `${name}: 消息泄露了 token`);
      assert.ok(!err.message.includes(KEY.toString('hex')), `${name}: 消息泄露了密钥`);
      assert.ok(!err.message.includes(KEY.toString('base64')), `${name}: 消息泄露了密钥`);
      return true;
    }, name);
  }
});

test('reload 失败时抛错，内存里的旧 credential 保持不变', (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok', clientData: 'cd' });
  const s = make(dir, neverCalled);
  assert.equal(s.credential().token, 'tok');
  rmSync(join(dir, 'eureka-session.enc'));
  assert.throws(() => s.reload(), SessionExpiredError);
  assert.equal(s.credential().token, 'tok');
});

// ---------- 真实 DPAPI（仅 Windows） ----------

const powershell = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true });
const havePowerShell = process.platform === 'win32' && !powershell.error && powershell.status === 0;
const skipUnlessWindows = havePowerShell ? false : '需要 Windows 上的 powershell';

// 用 PowerShell 的 ProtectedData.Protect 现造 DPAPI 密文；明文走标准输入。
function dpapiProtect(plain) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$p = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$b = [System.Security.Cryptography.ProtectedData]::Protect($p, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($b))',
  ].join('; ');
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script], {
    input: plain.toString('base64'),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
    windowsHide: true,
  });
  return Buffer.from(out.trim(), 'base64');
}

test('真实 DPAPI + v10 夹具：PowerShell 造密文，默认 unprotect 解密往返', { skip: skipUnlessWindows }, (t) => {
  const dir = tempDir(t);
  const realKey = randomBytes(32);
  const blob = dpapiProtect(realKey);
  assert.ok(blob.length > 32);
  const session = { token: 'real-tok', clientData: 'real-cd', org: 'real-org' };
  writeFixture(dir, session, { key: realKey, blob });

  const s = createSession({ userDataDir: dir, origin: ORIGIN, fetchImpl: neverCalled });
  assert.deepEqual(s.credential(), session);
  assert.deepEqual(s.reload(), session);
  assert.deepEqual(defaultUnprotect(blob), realKey); // 直接调用默认实现，密钥一致

  // 同一 blob（密钥缓存命中）但文件用别的密钥加密：解密失败
  writeFileSync(join(dir, 'eureka-session.enc'), seal(JSON.stringify(session), randomBytes(32)));
  assert.throws(() => s.reload(), (err) => {
    assert.ok(err instanceof SessionExpiredError);
    assert.ok(err.message.startsWith(READ_FAILED));
    assert.match(err.message, /AES-GCM 解密失败/);
    return true;
  });
});

test('真实 DPAPI：密文不是本用户的数据时 defaultUnprotect 抛错，错误里没有密钥', { skip: skipUnlessWindows }, () => {
  const junk = randomBytes(64);
  assert.throws(() => defaultUnprotect(junk), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /DPAPI 解密失败/);
    assert.ok(!err.message.includes(junk.toString('base64')));
    return true;
  });
});

// ---------- request ----------

test('request：URL、方法、请求头、redirect、包裹解包', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd/1+2 &x', org: 'org-9' });
  const f = mockFetch(() => ok({ hello: 'world' }));
  const s = make(dir, f);

  const result = await s.request('/ee/proxy/ab/desktop/api/v1/client/models', { method: 'POST', body: { a: 1 } });
  assert.deepEqual(result, { hello: 'world' });

  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, `${ORIGIN}/ee/proxy/ab/desktop/api/v1/client/models`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['x-token'], 'tok-1');
  assert.equal(init.headers['x-platform'], 'ab');
  assert.equal(init.headers['x-org'], 'org-9');
  assert.match(init.headers['x-request-id'], UUID);
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.body, JSON.stringify({ a: 1 }));
});

test('request：默认 GET、无 body 时不带 Content-Type；没有 org 时不带 x-org；platform 可改；origin 末尾斜杠不叠加', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd' });
  const f = mockFetch(() => ok('r'));
  const s = createSession({ userDataDir: dir, origin: `${ORIGIN}/`, fetchImpl: f, unprotect });

  assert.equal(await s.request('/a'), 'r');
  assert.equal(await s.request('/b', { platform: 'ai' }), 'r');

  assert.deepEqual(f.calls.map((c) => c.url), [`${ORIGIN}/a`, `${ORIGIN}/b`]);
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.body, undefined);
  assert.equal('content-type' in f.calls[0].init.headers, false);
  assert.equal('x-org' in f.calls[0].init.headers, false);
  assert.equal(f.calls[1].init.headers['x-platform'], 'ai');
  assert.notEqual(f.calls[0].init.headers['x-request-id'], f.calls[1].init.headers['x-request-id']);
});

test('request：path 必须以 / 开头', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok', clientData: 'cd' });
  const s = make(dir, neverCalled);
  await assert.rejects(s.request('ee/proxy/x'), TypeError);
  await assert.rejects(s.request(), TypeError);
});

test('request：code !== 200 抛 PlatformError(502, message)，message 截到 500 字符', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd' });
  const long = '错'.repeat(800);
  const s = make(dir, mockFetch(() => json(200, { code: 500, message: long, result: null })));

  await assert.rejects(s.request('/x'), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.ok(!(err instanceof SessionExpiredError));
    assert.equal(err.name, 'PlatformError');
    assert.equal(err.status, 502);
    assert.equal(err.code, 500);
    assert.equal(err.message, long.slice(0, 500));
    return true;
  });
});

test('request：HTTP 非 2xx 抛 PlatformError(status, message)', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd' });
  const s = make(dir, mockFetch((url) => (url.endsWith('/a')
    ? json(503, { code: 503, message: '服务不可用', result: null })
    : json(403, { code: 403, message: '无权访问' }))));

  await assert.rejects(s.request('/a'), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 503);
    assert.equal(err.code, 503);
    assert.equal(err.message, '服务不可用');
    return true;
  });
  await assert.rejects(s.request('/b'), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.message, '无权访问');
    return true;
  });
});

test('request：响应不是合法包裹时也抛 PlatformError', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd' });
  const s = make(dir, mockFetch((url) => {
    if (url.endsWith('/a')) return new Response('not json', { status: 200 });
    if (url.endsWith('/b')) return new Response('oops', { status: 500 });
    if (url.endsWith('/c')) return json(200, { code: 400 });
    if (url.endsWith('/d')) return json(200, [1, 2]);
    return new Response(null, { status: 204 });
  }));

  await assert.rejects(s.request('/a'), (err) => err instanceof PlatformError && err.status === 502 && /业务错误/.test(err.message));
  await assert.rejects(s.request('/b'), (err) => err instanceof PlatformError && err.status === 500 && /HTTP 500/.test(err.message));
  await assert.rejects(s.request('/c'), (err) => err instanceof PlatformError && err.status === 502 && err.code === 400 && /code 400/.test(err.message));
  await assert.rejects(s.request('/d'), (err) => err instanceof PlatformError && err.status === 502);
  await assert.rejects(s.request('/e'), (err) => err instanceof PlatformError && err.status === 502);
});

test('request：网络失败包装成 PlatformError(502)；调用方中止原样抛出；超时报 504', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1', clientData: 'cd' });
  const hang = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));

  const s = make(dir, mockFetch((url, init) => {
    if (url.endsWith('/net')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return hang(url, init);
  }));

  await assert.rejects(s.request('/net'), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 502);
    assert.equal(err.code, 'PLATFORM_UNREACHABLE');
    assert.match(err.message, /ECONNREFUSED/);
    return true;
  });

  const ac = new AbortController();
  const aborted = s.request('/hang', { signal: ac.signal });
  ac.abort();
  await assert.rejects(aborted, { name: 'AbortError' });

  const timedOut = s.request('/hang', { timeoutMs: 30 });
  await assert.rejects(timedOut, (err) => err instanceof PlatformError && err.status === 504 && err.code === 'PLATFORM_TIMEOUT');
});

test('request：错误消息里的 token 被替换成 [REDACTED]', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'tok-1-secret', clientData: 'cd' });
  const s = make(dir, mockFetch(() => json(500, { code: 500, message: 'token tok-1-secret is bad' })));
  await assert.rejects(s.request('/x'), (err) => {
    assert.equal(err.message, 'token [REDACTED] is bad');
    return true;
  });
});

// ---------- 401 恢复 ----------

test('401 → reload 后重试成功（桌面端自己刷新了会话文件），不续期', async (t) => {
  const dir = tempDir(t);
  const session = { token: 'T1', clientData: 'cd', org: 'o' };
  writeFixture(dir, session);
  let rewritten = false;
  const f = mockFetch((url, init) => {
    if (init.headers['x-token'] === 'T1') {
      if (!rewritten) {
        rewritten = true;
        writeFixture(dir, { ...session, token: 'T2' }); // 模拟 Eureka Desktop 重新写了会话文件
      }
      return unauthorized();
    }
    return ok(`ok:${init.headers['x-token']}`);
  });
  const s = make(dir, f);

  assert.equal(await s.request('/x'), 'ok:T2');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.headers['x-token'], 'T1');
  assert.equal(f.calls[1].init.headers['x-token'], 'T2');
  assert.equal(f.calls.some((c) => isRenew(c.url)), false);
  assert.equal(s.credential().token, 'T2');
});

test('401 → reload → renew → 重试成功；续期只改内存，会话目录字节不变', async (t) => {
  const dir = tempDir(t);
  const clientData = 'cd/1+2 &x';
  writeFixture(dir, { token: 'T1', clientData, org: 'o' });
  const before = snapshot(dir);
  const f = mockFetch((url, init) => {
    if (isRenew(url)) return ok('T3');
    return init.headers['x-token'] === 'T3' ? ok('done') : unauthorized();
  });
  const s = make(dir, f);

  assert.equal(await s.request('/x', { method: 'POST', body: { q: 1 } }), 'done');

  assert.deepEqual(f.calls.map((c) => (isRenew(c.url) ? 'renew' : `main:${c.init.headers['x-token']}`)), [
    'main:T1', 'main:T1', 'renew', 'main:T3',
  ]);
  const renewCall = f.calls[2];
  assert.equal(renewCall.url, `${ORIGIN}${RENEW_PATH}?clientData=${encodeURIComponent(clientData)}`);
  assert.equal(renewCall.init.method, 'GET');
  assert.equal(renewCall.init.redirect, 'error');
  assert.equal(renewCall.init.headers['x-token'], 'T1');
  assert.equal(renewCall.init.headers['x-platform'], 'ai');
  assert.equal(renewCall.init.headers['x-org'], 'o');
  assert.match(renewCall.init.headers['x-request-id'], UUID);
  // 重试沿用原来的方法与 body
  assert.equal(f.calls[3].init.method, 'POST');
  assert.equal(f.calls[3].init.body, JSON.stringify({ q: 1 }));

  assert.deepEqual(s.credential(), { token: 'T3', clientData, org: 'o' });
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(readdirSync(dir).sort(), ['Local State', 'eureka-session.enc']);
});

test('401 → reload → renew 后仍 401：抛 SessionExpiredError', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'T1', clientData: 'cd', org: 'o' });
  const f = mockFetch((url) => (isRenew(url) ? ok('T3') : unauthorized()));
  const s = make(dir, f);

  await assert.rejects(s.request('/x'), (err) => {
    assert.ok(err instanceof SessionExpiredError);
    assert.equal(err.message, EXPIRED);
    return true;
  });
  assert.deepEqual(f.calls.map((c) => (isRenew(c.url) ? 'renew' : 'main')), ['main', 'main', 'renew', 'main']);
});

test('401 恢复途中：reload 读不到文件 / 续期 401 / 续期其他失败', async (t) => {
  const dir = tempDir(t);
  const session = { token: 'T1', clientData: 'cd', org: 'o' };
  writeFixture(dir, session);

  // reload 失败：原样抛出「无法读取」
  const f1 = mockFetch((url, init) => {
    rmSync(join(dir, 'eureka-session.enc'));
    return unauthorized();
  });
  await assert.rejects(make(dir, f1).request('/x'), (err) => {
    assert.ok(err instanceof SessionExpiredError);
    assert.ok(err.message.startsWith(READ_FAILED));
    return true;
  });
  assert.equal(f1.calls.length, 1);

  writeFixture(dir, session);
  const before = snapshot(dir);

  // 续期 401（HTTP 401，或 HTTP 200 + code 401）：彻底过期，不再重试
  for (const renewResponse of [unauthorized(), json(200, { code: 401, message: '未登录' })]) {
    const f2 = mockFetch((url) => (isRenew(url) ? renewResponse : unauthorized()));
    const s2 = make(dir, f2);
    await assert.rejects(s2.request('/x'), (err) => {
      assert.ok(err instanceof SessionExpiredError);
      assert.equal(err.message, EXPIRED);
      return true;
    });
    assert.deepEqual(f2.calls.map((c) => (isRenew(c.url) ? 'renew' : 'main')), ['main', 'main', 'renew']);
    assert.equal(s2.credential().token, 'T1');
  }

  // 续期 500：PlatformError 透出，不再重试
  const f3 = mockFetch((url) => (isRenew(url) ? json(500, { code: 500, message: '续期失败' }) : unauthorized()));
  await assert.rejects(make(dir, f3).request('/x'), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 500);
    assert.equal(err.message, '续期失败');
    return true;
  });
  assert.equal(f3.calls.length, 3);

  // 续期返回的不是字符串 token
  const f4 = mockFetch((url) => (isRenew(url) ? ok({ token: 'x' }) : unauthorized()));
  await assert.rejects(make(dir, f4).request('/x'), (err) => err instanceof PlatformError && err.status === 502);

  assert.deepEqual(snapshot(dir), before);
});

test('HTTP 200 + code 401 也按登录失效处理', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'T1', clientData: 'cd', org: 'o' });
  const f = mockFetch((url, init) => {
    if (isRenew(url)) return ok('T2');
    return init.headers['x-token'] === 'T2' ? ok('done') : json(200, { code: 401, message: '未登录' });
  });
  assert.equal(await make(dir, f).request('/x'), 'done');
  assert.equal(f.calls.length, 4);
});

test('并发 401：只续期一次，五个请求都拿到结果', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'T1', clientData: 'cd', org: 'o' });
  const before = snapshot(dir);
  const N = 5;
  let mainCalls = 0;
  let retries = 0;
  let renewCount = 0;
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });

  const f = mockFetch(async (url, init) => {
    if (isRenew(url)) {
      renewCount++;
      await new Promise((resolve) => setTimeout(resolve, 25)); // 跨一个宏任务：此时五个请求都已加入续期
      return ok('T-new');
    }
    mainCalls++;
    if (init.headers['x-token'] === 'T-new') return ok(JSON.parse(init.body).id);
    // 五个首次请求在 Promise.all 的同步阶段就都发出了，之后的 main 调用都是 reload 后的重试
    if (mainCalls <= N) return unauthorized();
    retries++;
    if (retries === N) release(); // 五次重试到齐后一起放行，保证它们同时走到 renew()
    await barrier;
    return unauthorized();
  });
  const s = make(dir, f);

  const ids = Array.from({ length: N }, (_, i) => `req-${i}`);
  const results = await Promise.all(ids.map((id) => s.request('/x', { method: 'POST', body: { id } })));

  assert.equal(renewCount, 1);
  assert.equal(mainCalls, 3 * N);
  assert.deepEqual(results, ids);
  assert.equal(s.credential().token, 'T-new');
  assert.deepEqual(snapshot(dir), before);
});

test('renew()：返回新 token、只改内存；并发调用共享同一次请求；之后 request 用新 token', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'T1', clientData: 'cd', org: 'o' });
  const before = snapshot(dir);
  let renewCount = 0;
  const f = mockFetch(async (url, init) => {
    if (isRenew(url)) {
      renewCount++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return ok('T2');
    }
    return ok(init.headers['x-token']);
  });
  const s = make(dir, f);

  const tokens = await Promise.all([s.renew(), s.renew(), s.renew()]);
  assert.deepEqual(tokens, ['T2', 'T2', 'T2']);
  assert.equal(renewCount, 1);
  assert.equal(f.calls.length, 1);

  assert.deepEqual(s.credential(), { token: 'T2', clientData: 'cd', org: 'o' });
  assert.equal(await s.request('/x'), 'T2');
  assert.equal(renewCount, 1);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(existsSync(join(dir, '.relay-key')), false);
});

test('renew() 失败后可以再次续期（共享的 Promise 不会卡住）', async (t) => {
  const dir = tempDir(t);
  writeFixture(dir, { token: 'T1', clientData: 'cd', org: 'o' });
  let renewCount = 0;
  const f = mockFetch((url) => {
    if (isRenew(url)) {
      renewCount++;
      return renewCount === 1 ? json(500, { code: 500, message: '忙' }) : ok('T2');
    }
    return ok('x');
  });
  const s = make(dir, f);

  await assert.rejects(s.renew(), PlatformError);
  assert.equal(await s.renew(), 'T2');
  assert.equal(renewCount, 2);
});

test('createSession：参数校验与错误类型', (t) => {
  const dir = tempDir(t);
  assert.throws(() => createSession({ origin: ORIGIN }), TypeError);
  assert.throws(() => createSession({ userDataDir: dir }), TypeError);
  const err = new PlatformError(502, 'x');
  assert.ok(err instanceof Error);
  assert.equal(err.status, 502);
  assert.equal(err.code, null);
});
