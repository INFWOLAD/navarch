'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { verifyHostKey } = require('../lib/host-key');

const key = 'SHA256:' + 'A'.repeat(43);
const changedKey = 'SHA256:' + 'B'.repeat(43);
const noPrompt = () => assert.fail('意外的主机信任确认');

async function makeConfig(t) {
  const knownHostsPath = await mkdtemp(join(tmpdir(), 'attendance-hosts-'));
  t.after(() => rm(knownHostsPath, { recursive: true, force: true }));
  return { host: 'SFTP.Example', knownHostsPath };
}

async function check(config, fingerprint, answer = noPrompt, signal = new AbortController().signal) {
  return verifyHostKey(config, fingerprint, () => {}, signal, answer);
}

test('主机信任：拒绝、本次信任和中断均不落盘', async (t) => {
  const config = await makeConfig(t);
  await assert.rejects(check(config, key, () => ''), /已拒绝/);
  await check(config, key, (entry) => {
    assert.deepEqual(entry, { host: 'sftp.example', port: 22, fingerprint: key });
    return 'once';
  });
  const controller = new AbortController();
  await assert.rejects(check(config, key, () => {
    controller.abort(new Error('模拟连接断开'));
    return 'always';
  }, controller.signal), /连接断开/);
  assert.deepEqual(await readdir(config.knownHostsPath), []);
});

test('主机信任：永久缓存、端口隔离、密钥变化、固定指纹覆盖', async (t) => {
  const config = await makeConfig(t);
  await check(config, key, () => 'always');
  const [file] = await readdir(config.knownHostsPath);
  const stored = join(config.knownHostsPath, file);
  const original = await readFile(stored, 'utf8');
  assert.deepEqual(JSON.parse(original), { host: 'sftp.example', port: 22, fingerprint: key });
  await check({ ...config, host: 'sftp.example', port: 22 }, key);
  await assert.rejects(check(config, changedKey), /已保存的主机指纹不一致/);
  assert.equal(await readFile(stored, 'utf8'), original);
  await assert.rejects(check({ ...config, port: 2222 }, key, () => ''), /已拒绝/);
  await check({ ...config, hostKeySha256: changedKey }, changedKey);
  await assert.rejects(check({ ...config, hostKeySha256: changedKey }, key), /与配置不一致/);
  await assert.rejects(check({ ...config, hostKeySha256: 'invalid' }, key), /完整的 SHA256 指纹/);
});

test('主机信任：并发确认不同指纹时只存一份，损坏时停止', async (t) => {
  const config = await makeConfig(t);
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  let prompted = 0;
  const accept = async () => {
    if (++prompted === 2) unblock();
    await gate;
    return 'always';
  };
  const results = await Promise.allSettled([check(config, key, accept), check(config, changedKey, accept)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.match(results.find(({ status }) => status === 'rejected').reason.message, /已保存的主机指纹不一致/);
  const files = await readdir(config.knownHostsPath);
  assert.equal(files.length, 1);
  await writeFile(join(config.knownHostsPath, files[0]), '{');
  await assert.rejects(check(config, key), /主机信任缓存无效/);
});

test('主机信任：布尔 true 跳过固定指纹、缓存和提示，关闭后恢复原校验', async (t) => {
  const config = await makeConfig(t);
  const events = [];
  const log = (level, event, details) => events.push({ level, event, ...details });
  const { signal } = new AbortController();

  await verifyHostKey({ ...config, ignoreKey: true, hostKeySha256: key }, changedKey, log, signal, noPrompt);
  assert.deepEqual(await readdir(config.knownHostsPath), []);
  assert.deepEqual(events, [{
    level: 'WARN', event: 'sftp.hostTrust.ignored', host: config.host, port: 22, fingerprint: changedKey,
  }]);

  await check(config, key, () => 'always');
  const [file] = await readdir(config.knownHostsPath);
  const stored = join(config.knownHostsPath, file);
  const entry = await readFile(stored, 'utf8');
  await check({ ...config, ignoreKey: true }, changedKey);
  assert.equal(await readFile(stored, 'utf8'), entry);
  await assert.rejects(check({ ...config, ignoreKey: false }, changedKey), /已保存的主机指纹不一致/);
  await assert.rejects(check({ ...config, ignoreKey: 'true' }, changedKey), /已保存的主机指纹不一致/);
});
