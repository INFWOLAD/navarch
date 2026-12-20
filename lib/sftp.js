'use strict';

const { randomUUID } = require('node:crypto');
const { posix } = require('node:path');
const { SshConnection, Reader, packet, str, u32 } = require('./ssh');

const SFTP = {
  INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, WRITE: 6, REMOVE: 13,
  STAT: 17, RENAME: 18, STATUS: 101, HANDLE: 102, ATTRS: 105, EXTENDED: 200,
};
const POSIX_RENAME = 'posix-rename@openssh.com';
const WRITE_CHUNK = 28 * 1024;

class FileTransfer {
  constructor(ssh) {
    this.ssh = ssh;
    this.id = 0;
  }

  async exchange(payload) {
    await this.ssh.writeData(Buffer.concat([u32(payload.length), payload]));
    const length = (await this.ssh.readData(4)).readUInt32BE();
    if (length < 1 || length > 256 * 1024) throw new Error('SFTP 响应长度无效');
    return new Reader(await this.ssh.readData(length));
  }

  async initialize() {
    const reply = await this.exchange(packet(SFTP.INIT, u32(3)));
    if (reply.byte() !== SFTP.VERSION || reply.uint() !== 3) throw new Error('SFTP 服务端不支持协议版本 3');
    this.extensions = new Map();
    while (reply.left) this.extensions.set(reply.text(), reply.text());
  }

  async request(operation, expected, ...fields) {
    const requestId = ++this.id;
    const reply = await this.exchange(packet(SFTP[operation], u32(requestId), ...fields));
    const type = reply.byte();
    if (reply.uint() !== requestId) throw new Error('SFTP 响应编号不匹配');
    if (type === SFTP.STATUS) {
      const code = reply.uint();
      if (code !== 0 || expected !== SFTP.STATUS) throw new Error(`SFTP ${operation} 失败（状态码 ${code}）`);
    } else if (type !== expected) {
      throw new Error(`SFTP ${operation} 响应类型无效 ${type}`);
    }
    return reply;
  }

  async upload(remoteFile, data, log) {
    const staged = posix.join(posix.dirname(remoteFile), '.attendance-' + randomUUID() + '.part');
    let handle;
    let created = false;
    try {
      // WRITE | CREAT | EXCL，权限 0600。
      const reply = await this.request('OPEN', SFTP.HANDLE, str(staged), u32(0x2a), u32(4), u32(0o600));
      created = true;
      handle = reply.string();
      for (let offset = 0; offset < data.length; offset += WRITE_CHUNK) {
        const chunk = data.subarray(offset, offset + WRITE_CHUNK);
        const fileOffset = Buffer.alloc(8);
        fileOffset.writeBigUInt64BE(BigInt(offset));
        await this.request('WRITE', SFTP.STATUS, str(handle), fileOffset, str(chunk));
        log('DEBUG', 'sftp.write', { bytes: chunk.length, total: offset + chunk.length });
      }
      await this.request('CLOSE', SFTP.STATUS, str(handle));
      handle = undefined;
      if (this.extensions.get(POSIX_RENAME) === '1') {
        await this.request('EXTENDED', SFTP.STATUS, str(POSIX_RENAME), str(staged), str(remoteFile));
      } else {
        await this.request('RENAME', SFTP.STATUS, str(staged), str(remoteFile));
      }
      created = false;
    } catch (error) {
      for (const [operation, value] of [['CLOSE', handle], ['REMOVE', created && staged]]) {
        if (!value) continue;
        try {
          await this.request(operation, SFTP.STATUS, str(value));
        } catch (cleanup) {
          log('WARN', 'sftp.cleanupFailed', { operation, staged, message: cleanup.message });
        }
      }
      throw error;
    }
  }

  async verifyUpload(remoteFile, expectedBytes, log) {
    log('DEBUG', 'sftp.verify.start', { remoteFile, expectedBytes });
    const reply = await this.request('STAT', SFTP.ATTRS, str(remoteFile));
    const flags = reply.uint();
    const size = flags & 1 ? reply.take(8).readBigUInt64BE() : null;
    if (size !== null && size !== BigInt(expectedBytes)) {
      throw new Error(`SFTP 远端文件大小不符（期望 ${expectedBytes} 字节，实际 ${size} 字节）`);
    }
    log('INFO', 'sftp.verify.done', { remoteFile, expectedBytes, remoteBytes: size === null ? null : Number(size) });
  }
}

function validateSftp(config) {
  if (!config?.host || !config.user ||
    !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0 || typeof config.remotePath !== 'string' ||
    typeof config.password !== 'string' || !config.password) {
    throw new Error('请配置 SFTP 主机、用户、密码、远端目录及超时');
  }
}

async function withSftp(config, log, action) {
  const ssh = new SshConnection(config, log);
  try {
    await ssh.handshake();
    await ssh.authenticate();
    await ssh.openSftp();
    const client = new FileTransfer(ssh);
    await client.initialize();
    log('DEBUG', 'sftp.initialized', { version: 3, atomicOverwrite: client.extensions.get(POSIX_RENAME) === '1' });
    return await action(client);
  } finally {
    ssh.close();
  }
}

async function uploadSftp(config, fileName, bytes, log, beforeUpload) {
  validateSftp(config);
  if (bytes.length > 64 * 1024 * 1024) throw new Error('单次 SFTP 文件不能超过 64 MiB');
  const remoteFile = posix.join(config.remotePath, fileName);
  log('INFO', 'sftp.start', { host: config.host, port: config.port, remoteFile, bytes: bytes.length });
  await withSftp(config, log, async (client) => {
    beforeUpload?.(remoteFile);
    await client.upload(remoteFile, bytes, log);
    await client.verifyUpload(remoteFile, bytes.length, log);
    log('INFO', 'sftp.done', { remoteFile, bytes: bytes.length });
  });
}

// 面板连接测试只读取目标目录属性，不创建、修改或删除任何文件。
async function testSftpConnection(config, log) {
  validateSftp(config);
  await withSftp({ ...config, nonInteractive:true }, log, async client => {
    const attrs = await client.request('STAT', SFTP.ATTRS, str(config.remotePath || '.'));
    const flags = attrs.uint();
    if (flags & 1) attrs.take(8);
    if (flags & 2) attrs.take(8);
    if (flags & 4) {
      const type = attrs.uint() & 0o170000;
      if (type && type !== 0o040000) throw Error('SFTP 远端路径不是目录');
    }
  });
}

async function checkSftp(config, log) {
  validateSftp(config);
  const remoteFile = posix.join(config.remotePath, '.attendance-check-' + randomUUID() + '.tmp');
  const bytes = Buffer.from('Attendance SFTP check\n');
  log('INFO', 'sftp.check.start', { host: config.host, port: config.port, remoteFile });
  await withSftp(config, log, async (client) => {
    await client.upload(remoteFile, bytes, log);
    try {
      await client.verifyUpload(remoteFile, bytes.length, log);
    } finally {
      try {
        await client.request('REMOVE', SFTP.STATUS, str(remoteFile));
      } catch (error) {
        throw new Error(`SFTP 检查文件清理失败 ${remoteFile}`, { cause: error });
      }
    }
  });
  log('INFO', 'sftp.check.done', { remoteFile });
}

module.exports = { uploadSftp, checkSftp, testSftpConnection };
