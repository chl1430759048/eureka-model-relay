import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';

const APPDATA = 'C:\\Users\\tester\\AppData\\Roaming';
const DEFAULT_USER_DATA = join(APPDATA, 'eureka-buddy');
const FIELDS = [
  'allowNonLoopback', 'anthropicModel', 'anthropicSmallModel', 'anthropicThinking', 'defaultModel',
  'host', 'key', 'limitEnforce', 'limitTokens', 'logBodies', 'maxBodyBytes', 'mopassBaseUrl', 'origin', 'port', 'userDataDir',
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eureka-relay-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const TEST_ENDPOINTS = { EUREKA_ORIGIN: 'https://platform.example.test', MOPASS_BASE_URL: 'https://gateway.example.test/v1' };
const load = (dir, overrides = {}, env = {}) => loadConfig(overrides, { baseDir: dir, env: { APPDATA, ...TEST_ENDPOINTS, ...env } });
const isolatedLoad = (dir, overrides = {}, env = {}) => loadConfig(overrides, { baseDir: dir, env: { APPDATA, ...env } });
const writeJson = (dir, name, value) => writeFileSync(join(dir, name), JSON.stringify(value));

test('非 endpoint 配置的默认值与必填地址校验', (t) => {
  const cfg = load(tempDir(t));
  assert.match(cfg.key, /^[0-9a-f]{64}$/);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.userDataDir, DEFAULT_USER_DATA);
  assert.equal(cfg.origin, 'https://platform.example.test');
  assert.equal(cfg.mopassBaseUrl, 'https://gateway.example.test/v1');
  assert.equal(cfg.defaultModel, null);
  assert.equal(cfg.anthropicModel, null);
  assert.equal(cfg.anthropicSmallModel, null);
  assert.equal(cfg.anthropicThinking, true);
  assert.equal(cfg.logBodies, false);
  assert.equal(cfg.maxBodyBytes, 33554432);
  assert.equal(cfg.allowNonLoopback, false);
  assert.equal(cfg.limitTokens, null);
  assert.equal(cfg.limitEnforce, false);
  assert.deepEqual(Object.keys(cfg).sort(), FIELDS);
  assert.throws(() => loadConfig({ key: 'k' }, { baseDir: tempDir(t), env: {} }), /必须配置 EUREKA_ORIGIN 和 MOPASS_BASE_URL/);
});

test('优先级：overrides > 环境变量 > config.json > 默认值', (t) => {
  const dir = tempDir(t);
  writeJson(dir, 'config.json', {
    host: 'localhost', port: 1111, defaultModel: 'from-file', anthropicModel: 'file-anthropic',
    logBodies: true, maxBodyBytes: 111, origin: 'https://file.example.test', mopassBaseUrl: 'https://file-gateway.example.test/v1', key: 'file-key',
  });
  const env = { RELAY_PORT: '2222', RELAY_DEFAULT_MODEL: 'from-env', RELAY_LOG_BODIES: 'off', RELAY_KEY: 'env-key' };

  const fileOnly = isolatedLoad(dir);
  assert.equal(fileOnly.host, 'localhost');
  assert.equal(fileOnly.port, 1111);
  assert.equal(fileOnly.defaultModel, 'from-file');
  assert.equal(fileOnly.anthropicModel, 'file-anthropic');
  assert.equal(fileOnly.logBodies, true);
  assert.equal(fileOnly.maxBodyBytes, 111);
  assert.equal(fileOnly.origin, 'https://file.example.test');
  assert.equal(fileOnly.key, 'file-key');

  const withEnv = load(dir, {}, env);
  assert.equal(withEnv.host, 'localhost'); // env 没设 host，仍来自文件
  assert.equal(withEnv.port, 2222);
  assert.equal(withEnv.defaultModel, 'from-env');
  assert.equal(withEnv.anthropicModel, 'file-anthropic');
  assert.equal(withEnv.logBodies, false);
  assert.equal(withEnv.maxBodyBytes, 111);
  assert.equal(withEnv.key, 'env-key');

  const withOverrides = load(dir, { port: 3333, defaultModel: 'from-override', logBodies: true, key: 'ov-key' }, env);
  assert.equal(withOverrides.port, 3333);
  assert.equal(withOverrides.defaultModel, 'from-override');
  assert.equal(withOverrides.logBodies, true);
  assert.equal(withOverrides.key, 'ov-key');
  assert.equal(withOverrides.host, 'localhost');
});

test('每个字段的环境变量名与 config.json 键都按契约生效', (t) => {
  const cases = [
    ['RELAY_HOST', 'localhost', 'host', 'localhost'],
    ['RELAY_PORT', '9001', 'port', 9001],
    ['RELAY_KEY', 'env-key', 'key', 'env-key'],
    ['EUREKA_USER_DATA', 'D:\\eureka', 'userDataDir', 'D:\\eureka'],
    ['EUREKA_ORIGIN', 'https://origin.example.test', 'origin', 'https://origin.example.test'],
    ['MOPASS_BASE_URL', 'https://gw.example.test/v1', 'mopassBaseUrl', 'https://gw.example.test/v1'],
    ['RELAY_DEFAULT_MODEL', 'qwen4-max', 'defaultModel', 'qwen4-max'],
    ['RELAY_ANTHROPIC_MODEL', 'kimi-k3.1-pro', 'anthropicModel', 'kimi-k3.1-pro'],
    ['RELAY_ANTHROPIC_SMALL_MODEL', 'deepseek-v4.1-flash', 'anthropicSmallModel', 'deepseek-v4.1-flash'],
    ['RELAY_ANTHROPIC_THINKING', 'off', 'anthropicThinking', false],
    ['RELAY_LOG_BODIES', 'yes', 'logBodies', true],
    ['RELAY_MAX_BODY_BYTES', '1024', 'maxBodyBytes', 1024],
    ['RELAY_ALLOW_NON_LOOPBACK', '1', 'allowNonLoopback', true],
    ['RELAY_LIMIT_TOKENS', '1000000', 'limitTokens', 1000000],
    ['RELAY_LIMIT_ENFORCE', '1', 'limitEnforce', true],
  ];
  for (const [envName, value, field, expected] of cases) {
    assert.equal(isolatedLoad(tempDir(t), {}, { ...TEST_ENDPOINTS, [envName]: value })[field], expected, `环境变量 ${envName}`);
    const dir = tempDir(t);
    writeJson(dir, 'config.json', { origin: 'https://file-platform.example.test', mopassBaseUrl: 'https://file-gateway.example.test/v1', [field]: value });
    assert.equal(isolatedLoad(dir, {}, { ...TEST_ENDPOINTS, EUREKA_ORIGIN: '', MOPASS_BASE_URL: '' })[field], expected, `config.json 键 ${field}`);
  }
});

test('key：缺失时生成 32 字节随机 hex 写入 .relay-key（0600），再次加载复用', (t) => {
  const a = load(tempDir(t));
  assert.match(a.key, /^[0-9a-f]{64}$/);

  const dir = tempDir(t);
  const b = load(dir);
  const keyFile = join(dir, '.relay-key');
  assert.equal(readFileSync(keyFile, 'utf8').trim(), b.key);
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);

  assert.equal(load(dir).key, b.key); // 复用，不重新生成
  assert.equal(existsSync(keyFile), true);
  assert.notEqual(load(tempDir(t)).key, b.key); // 不同目录各自生成
});

test('key：.relay-key 已有内容则原样复用（去掉首尾空白），不重新生成', (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '.relay-key'), '  hand-written-key\n');
  assert.equal(load(dir).key, 'hand-written-key');
  assert.equal(readFileSync(join(dir, '.relay-key'), 'utf8'), '  hand-written-key\n');
});

test('key：空的 .relay-key 视为没有，重新生成并写入', (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '.relay-key'), '\n');
  const cfg = load(dir);
  assert.match(cfg.key, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(dir, '.relay-key'), 'utf8').trim(), cfg.key);
});

test('key：显式给出时不读也不写 .relay-key', (t) => {
  const dir = tempDir(t);
  assert.equal(load(dir, { key: 'ov-key' }).key, 'ov-key');
  assert.equal(load(dir, {}, { RELAY_KEY: 'env-key' }).key, 'env-key');
  assert.equal(existsSync(join(dir, '.relay-key')), false);
});

test('非回环 host 被拒绝；allowNonLoopback 为真才放行', (t) => {
  const dir = tempDir(t);
  for (const host of ['0.0.0.0', '192.168.1.10', '::', 'example.com', '127.0.0.2']) {
    assert.throws(() => load(dir, { host, key: 'k' }), /不是回环地址/, `host=${host}`);
    assert.throws(() => load(dir, { key: 'k' }, { RELAY_HOST: host }), /不是回环地址/, `RELAY_HOST=${host}`);
    const cfg = load(dir, { host, key: 'k' }, { RELAY_ALLOW_NON_LOOPBACK: 'true' });
    assert.equal(cfg.host, host);
    assert.equal(cfg.allowNonLoopback, true);
  }
  assert.equal(existsSync(join(dir, '.relay-key')), false); // 校验失败不产生 key 文件
});

test('回环 host 放行（不区分大小写）', (t) => {
  for (const host of ['127.0.0.1', '::1', 'localhost', 'LOCALHOST', 'LocalHost']) {
    assert.equal(load(tempDir(t), { host, key: 'k' }).host, host);
  }
});

test('origin / mopassBaseUrl 必须是 https，并去掉末尾斜杠', (t) => {
  const dir = tempDir(t);
  assert.equal(load(dir, { key: 'k', origin: 'https://ee.example.test/' }).origin, 'https://ee.example.test');
  assert.equal(load(dir, { key: 'k', origin: 'https://ee.example.test///' }).origin, 'https://ee.example.test');
  assert.equal(load(dir, { key: 'k', mopassBaseUrl: 'https://gw.example.test/v1/' }).mopassBaseUrl, 'https://gw.example.test/v1');
  assert.equal(load(dir, { key: 'k', origin: 'https://ee.example.test:8443' }).origin, 'https://ee.example.test:8443');

  assert.throws(() => load(dir, { key: 'k', origin: 'http://ee.example.test' }), /origin 必须是 https/);
  assert.throws(() => load(dir, { key: 'k', origin: 'not a url' }), /origin 不是合法的 URL/);
  assert.throws(() => load(dir, { key: 'k' }, { MOPASS_BASE_URL: 'http://gw.example.test/v1' }), /mopassBaseUrl 必须是 https/);
  assert.throws(() => load(dir, { key: 'k' }, { EUREKA_ORIGIN: 'ftp://ee.example.test' }), /origin 必须是 https/);
});

test('布尔值：1 / true / yes / on 为真，其余为假', (t) => {
  const dir = tempDir(t);
  for (const v of ['1', 'true', 'yes', 'on', 'TRUE', 'On', ' yes ']) {
    assert.equal(load(dir, { key: 'k' }, { RELAY_LOG_BODIES: v }).logBodies, true, v);
    assert.equal(load(dir, { key: 'k' }, { RELAY_ANTHROPIC_THINKING: v }).anthropicThinking, true, v);
  }
  for (const v of ['0', 'false', 'no', 'off', 'maybe', '2', '-1', 'y', 'enabled']) {
    assert.equal(load(dir, { key: 'k' }, { RELAY_LOG_BODIES: v }).logBodies, false, v);
    assert.equal(load(dir, { key: 'k' }, { RELAY_ANTHROPIC_THINKING: v }).anthropicThinking, false, v);
  }
  assert.equal(load(dir, { key: 'k', logBodies: true }).logBodies, true);
  assert.equal(load(dir, { key: 'k', logBodies: false }).logBodies, false);
});

test('port / maxBodyBytes 必须是范围内的整数', (t) => {
  const dir = tempDir(t);
  assert.equal(load(dir, { key: 'k' }, { RELAY_PORT: '9001' }).port, 9001);
  assert.equal(load(dir, { key: 'k', port: 3000 }).port, 3000);
  assert.equal(load(dir, { key: 'k', port: 0 }).port, 0);
  for (const v of ['abc', '80.5', '-1', '70000', '0x50']) {
    assert.throws(() => load(dir, { key: 'k' }, { RELAY_PORT: v }), /port/, v);
  }
  assert.throws(() => load(dir, { key: 'k', port: 65536 }), /port/);
  assert.equal(load(dir, { key: 'k' }, { RELAY_MAX_BODY_BYTES: '1024' }).maxBodyBytes, 1024);
  for (const v of ['0', 'abc', '-5', '1.5']) {
    assert.throws(() => load(dir, { key: 'k' }, { RELAY_MAX_BODY_BYTES: v }), /maxBodyBytes/, v);
  }
});

test('空字符串（环境变量、overrides、config.json）视为未设置', (t) => {
  const dir = tempDir(t);
  writeJson(dir, 'config.json', { host: '', defaultModel: '', key: '' });
  const cfg = load(dir, { port: '', origin: '' }, { RELAY_HOST: '   ', RELAY_LOG_BODIES: '', RELAY_KEY: '' });
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.origin, 'https://platform.example.test');
  assert.equal(cfg.defaultModel, null);
  assert.equal(cfg.logBodies, false);
  assert.match(cfg.key, /^[0-9a-f]{64}$/);
});

test('undefined / null 的 override 不遮住下一级；未知键被忽略', (t) => {
  const dir = tempDir(t);
  writeJson(dir, 'config.json', { port: 1111, unknownFileKey: 'x' });
  const cfg = load(dir, { port: undefined, host: null, unknownOverride: 1 }, { RELAY_PORT: '2222' });
  assert.equal(cfg.port, 2222);
  assert.equal(cfg.host, '127.0.0.1');
  assert.deepEqual(Object.keys(cfg).sort(), FIELDS);
});

test('config.json 非法时报错', (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'config.json'), '{ "port": 1');
  assert.throws(() => load(dir), /不是合法的 JSON/);

  writeFileSync(join(dir, 'config.json'), '[1,2]');
  assert.throws(() => load(dir), /必须是 JSON 对象/);

  writeJson(dir, 'config.json', { port: 'abc' });
  assert.throws(() => load(dir), /port/);

  writeJson(dir, 'config.json', { host: 123 });
  assert.throws(() => load(dir), /host 必须是字符串/);
});

test('没有 APPDATA 时 userDataDir 仍有确定默认值', (t) => {
  const cfg = loadConfig({ key: 'k', origin: 'https://platform.example.test', mopassBaseUrl: 'https://gateway.example.test/v1' }, { baseDir: tempDir(t), env: {} });
  assert.ok(cfg.userDataDir.endsWith('eureka-buddy'));
  assert.ok(cfg.userDataDir.length > 'eureka-buddy'.length);
});
