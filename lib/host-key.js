'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { link, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { stdin, stderr } = require('node:process');
const { createInterface } = require('node:readline/promises');

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

async function askHostTrust({ host, port, fingerprint }, signal) {
  if (!stdin.isTTY || !stderr.isTTY) {
    throw new Error(`SFTP 主机 ${host}:${port} 尚未信任。请先在终端运行一次 --upload 确认主机指纹，或在 config.js 中填写 hostKeySha256`);
  }

  const terminal = createInterface({ input: stdin, output: stderr });
  const closed = new AbortController();
  terminal.once('close', () => closed.abort());
  try {
    const choice = await terminal.question(
      `\n首次连接 SFTP 主机 ${host}:${port}\nSHA256 主机指纹 ${fingerprint}\n` +
      '与管理员提供的指纹核对后，输入 once 仅信任本次，always 保存信任，或回车拒绝。\n> ',
      { signal: AbortSignal.any([signal, closed.signal]) },
    );
    return choice.trim().toLowerCase();
  } catch (error) {
    signal.throwIfAborted();
    if (closed.signal.aborted) return '';
    throw error;
  } finally {
    terminal.close();
  }
}

async function readHostKey(file, host, port) {
  let data;
  try {
    data = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let entry;
  try {
    entry = JSON.parse(data);
  } catch {
    throw new Error(`SFTP 主机信任缓存无效 ${file}`);
  }
  if (entry?.host !== host || entry.port !== port || !FINGERPRINT.test(entry.fingerprint ?? '')) {
    throw new Error(`SFTP 主机信任缓存无效 ${file}`);
  }
  return entry.fingerprint;
}

function assertHostKey(trusted, offered, source) {
  if (trusted !== offered) {
    throw new Error(`SFTP 服务端公钥指纹与${source}不一致（预期 ${trusted}，收到 ${offered}）`);
  }
}

async function verifyHostKey(config, fingerprint, log, signal, ask = askHostTrust) {
  if (config.ignoreKey === true) {
    log('WARN', 'sftp.hostTrust.ignored', { host: config.host, port: config.port ?? 22, fingerprint });
    return;
  }

  const { hostKeySha256 } = config;
  if (hostKeySha256) {
    if (!FINGERPRINT.test(hostKeySha256)) throw new Error('SFTP hostKeySha256 必须填写完整的 SHA256 指纹');
    assertHostKey(hostKeySha256, fingerprint, '配置');
    log('DEBUG', 'sftp.hostTrust.configured', { fingerprint });
    return;
  }

  const host = config.host.toLowerCase();
  const port = config.port ?? 22;
  const endpoint = createHash('sha256').update(JSON.stringify([host, port])).digest('hex');
  const directory = resolve(__dirname, '..', config.knownHostsPath ?? '.sftp-host-keys');
  const file = join(directory, endpoint + '.json');
  const trusted = await readHostKey(file, host, port);
  if (trusted) {
    log('DEBUG', 'sftp.hostTrust.cached', { host, port, fingerprint, file });
    assertHostKey(trusted, fingerprint, '已保存的主机指纹');
    return;
  }

  log('INFO', 'sftp.hostTrust.unknown', { host, port, fingerprint });
  if (config.nonInteractive) {
    throw new Error(`主机尚未信任，请核对指纹 ${fingerprint}，并填写指纹或在终端执行 --check 确认`);
  }
  const entry = { host, port, fingerprint };
  const choice = await ask(entry, signal);
  signal.throwIfAborted();
  if (choice === 'once') {
    log('INFO', 'sftp.hostTrust.once', entry);
    return;
  }
  if (choice !== 'always') throw new Error('已拒绝未信任的 SFTP 主机密钥');

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify(entry) + '\n', { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    try {
      // 发布完整记录，且禁止覆盖另一个进程刚刚确认的密钥。
      await link(temporary, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assertHostKey(await readHostKey(file, host, port), fingerprint, '已保存的主机指纹');
    }
  } finally {
    await rm(temporary, { force: true });
  }
  log('INFO', 'sftp.hostTrust.saved', { ...entry, file });
}

module.exports = { verifyHostKey };
