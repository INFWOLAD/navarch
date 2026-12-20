'use strict';

const { createConnection } = require('node:net');
const {
  createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual,
  createECDH, generateKeyPairSync, createPublicKey, diffieHellman, verify,
} = require('node:crypto');
const { verifyHostKey } = require('./host-key');

const CLIENT = 'SSH-2.0-NodeAttendance_1.0';
const KEX = ['curve25519-sha256', 'ecdh-sha2-nistp256'];
const STRICT_CLIENT = 'kex-strict-c-v00@openssh.com';
const STRICT_SERVER = 'kex-strict-s-v00@openssh.com';
const RSA_DIGESTS = new Map([
  ['rsa-sha2-512', 'sha512'],
  ['rsa-sha2-256', 'sha256'],
  ['ssh-rsa', 'sha1'],
]);
const HOST_KEYS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', ...RSA_DIGESTS.keys()];
const CIPHER = 'aes128-ctr';
const NODE_CIPHER = 'aes-128-ctr';
const MAC = 'hmac-sha2-256';
const CHANNEL_WINDOW = 1 << 20;
const CHANNEL_PACKET = 32 * 1024;

function u32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function str(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([u32(bytes.length), bytes]);
}

function packet(type, ...fields) {
  return Buffer.concat([Buffer.from([type]), ...fields]);
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  take(length) {
    if (length > this.left) throw new Error('SSH/SFTP 报文被截断');
    const data = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return data;
  }

  get left() { return this.bytes.length - this.offset; }
  byte() { return this.take(1)[0]; }
  uint() { return this.take(4).readUInt32BE(); }
  string() { return this.take(this.uint()); }
  text() { return this.string().toString('utf8'); }
}

class SocketInput {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.wake = null;
    socket.on('data', (data) => {
      if (this.buffer.length + data.length > 4 * 1024 * 1024) {
        socket.destroy(new Error('SSH 接收缓冲区超过 4 MiB'));
        return;
      }
      this.buffer = Buffer.concat([this.buffer, data]);
      this.wake?.();
    });
    socket.on('error', (error) => {
      this.error = error;
      this.wake?.();
    });
    socket.on('close', () => {
      this.error ??= new Error('SSH 连接已关闭');
      this.wake?.();
    });
  }

  async more() {
    if (this.error) throw this.error;
    await new Promise((resolve) => { this.wake = resolve; });
    this.wake = null;
  }

  async take(length) {
    while (this.buffer.length < length) await this.more();
    const data = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return data;
  }

  async line() {
    while (true) {
      const end = this.buffer.indexOf(10);
      if (end >= 0 && end < 1024) return (await this.take(end + 1)).toString('ascii').replace(/\r?\n$/, '');
      if (this.buffer.length >= 1024) throw new Error('SSH 服务端标识行过长');
      await this.more();
    }
  }
}

function hash(...parts) {
  return createHash('sha256').update(Buffer.concat(parts)).digest();
}

function mac(key, sequence, plain) {
  return createHmac('sha256', key).update(u32(sequence)).update(plain).digest();
}

function positiveMpint(bytes) {
  let offset = 0;
  while (offset < bytes.length && bytes[offset] === 0) offset++;
  const value = bytes.subarray(offset);
  return str(value[0] & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function publicKey(curve, bytes) {
  if (bytes.length !== 32) throw new Error(`SSH ${curve} 公钥长度无效`);
  return createPublicKey({ key: { kty: 'OKP', crv: curve, x: bytes.toString('base64url') }, format: 'jwk' });
}

function rawPublic(key) {
  return Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
}

function createExchange(algorithm) {
  if (algorithm === 'ecdh-sha2-nistp256') {
    const ecdh = createECDH('prime256v1');
    return {
      clientPublic: ecdh.generateKeys(),
      sharedSecret(peer) {
        if (peer.length !== 65 || peer[0] !== 4) throw new Error('SSH P-256 公钥格式无效');
        return ecdh.computeSecret(peer);
      },
    };
  }
  const pair = generateKeyPairSync('x25519');
  return {
    clientPublic: rawPublic(pair.publicKey),
    sharedSecret: peer => diffieHellman({
      privateKey: pair.privateKey, publicKey: publicKey('X25519', peer),
    }),
  };
}

function unsignedInteger(reader) {
  const bytes = reader.string();
  if (!bytes.length || bytes[0] & 0x80 || (bytes[0] === 0 && !(bytes[1] & 0x80))) {
    throw new Error('SSH 主机签名或公钥整数格式无效');
  }
  return bytes[0] === 0 ? bytes.subarray(1) : bytes;
}

function verifyExchange(algorithm, hostBlob, signature, exchange) {
  const host = new Reader(hostBlob);
  const rsa = RSA_DIGESTS.has(algorithm);
  // RSA 公钥统一使用 ssh-rsa 格式，签名类型和摘要必须匹配协商结果。
  if (host.text() !== (rsa ? 'ssh-rsa' : algorithm) || signature.text() !== algorithm) {
    throw new Error('SFTP 服务端公钥或签名类型不匹配');
  }
  const bytes = signature.string();
  if (signature.left) throw new Error('SSH 签名含多余数据');
  let valid;
  if (rsa) {
    const e = unsignedInteger(host);
    const n = unsignedInteger(host);
    const key = createPublicKey({ format: 'jwk', key: {
      kty: 'RSA', e: e.toString('base64url'), n: n.toString('base64url'),
    } });
    if (key.asymmetricKeyDetails.modulusLength < 2048) throw new Error('SSH RSA 主机密钥不足 2048 位');
    if (bytes.length > n.length) throw new Error('SSH RSA 签名长度无效');
    const padded = Buffer.concat([Buffer.alloc(n.length - bytes.length), bytes]);
    valid = verify(RSA_DIGESTS.get(algorithm), exchange, key, padded);
  } else if (algorithm === 'ecdsa-sha2-nistp256') {
    if (host.text() !== 'nistp256') throw new Error('SSH ECDSA 曲线不匹配');
    const point = host.string();
    if (point.length !== 65 || point[0] !== 4) throw new Error('SSH ECDSA 公钥格式无效');
    const key = createPublicKey({ format: 'jwk', key: {
      kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    } });
    const parts = new Reader(bytes);
    const raw = Buffer.alloc(64);
    for (const end of [32, 64]) {
      const value = unsignedInteger(parts);
      if (value.length > 32) throw new Error('SSH ECDSA 签名长度无效');
      value.copy(raw, end - value.length);
    }
    if (parts.left) throw new Error('SSH ECDSA 签名含多余数据');
    valid = verify('sha256', exchange, { key, dsaEncoding: 'ieee-p1363' }, raw);
  } else {
    valid = verify(null, exchange, publicKey('Ed25519', host.string()), bytes);
  }
  if (host.left || !valid) throw new Error('SFTP 服务端密钥交换签名验证失败');
}

class SshConnection {
  constructor(config, log) {
    this.socket = createConnection({ host: config.host, port: config.port ?? 22 });
    this.socket.setTimeout(config.timeoutMs, () => this.socket.destroy(new Error('SSH 连接超时')));
    this.input = new SocketInput(this.socket);
    this.config = config;
    this.log = log;
    this.receiveSequence = 0;
    this.sendSequence = 0;
    this.channelData = Buffer.alloc(0);
    this.receiveWindow = CHANNEL_WINDOW;
  }

  send(payload) {
    const block = this.encrypt ? 16 : 8;
    let pad = block - (payload.length + 5) % block;
    if (pad < 4) pad += block;
    const plain = Buffer.concat([u32(payload.length + pad + 1), Buffer.from([pad]), payload, randomBytes(pad)]);
    const data = this.encrypt
      ? Buffer.concat([this.encrypt.update(plain), mac(this.sendMac, this.sendSequence, plain)]) : plain;
    this.sendSequence = (this.sendSequence + 1) >>> 0;
    this.socket.write(data);
  }

  async receive() {
    const block = this.decrypt ? 16 : 8;
    const prefix = await this.input.take(block);
    const first = this.decrypt ? this.decrypt.update(prefix) : prefix;
    const total = first.readUInt32BE() + 4;
    if (total < block || total > 256 * 1024 || total % block) throw new Error('SSH 报文长度无效');
    const rest = await this.input.take(total - block);
    const plain = Buffer.concat([first, this.decrypt ? this.decrypt.update(rest) : rest]);
    if (this.decrypt) {
      const received = await this.input.take(32);
      if (!timingSafeEqual(received, mac(this.receiveMac, this.receiveSequence, plain))) {
        throw new Error('SSH 报文完整性验证失败');
      }
    }
    this.receiveSequence = (this.receiveSequence + 1) >>> 0;
    const padding = plain[4];
    if (padding < 4 || total <= 5 + padding) throw new Error('SSH 填充长度无效');
    return new Reader(plain.subarray(5, total - padding));
  }

  async message() {
    while (true) {
      const msg = await this.receive();
      const type = msg.byte();
      if (type === 1) throw new Error(`SSH 服务端断开连接（原因码 ${msg.uint()}）`);
      if (type === 20) throw new Error('SSH 服务端要求重新换钥，当前单次小文件上传不支持会话中重新换钥');
      if (![2, 4, 7, 53].includes(type)) return { type, msg };
    }
  }

  async expect(type) {
    const reply = await this.message();
    if (reply.type !== type) throw new Error(`SSH 期望报文 ${type}，实际为 ${reply.type}`);
    return reply.msg;
  }

  async handshake() {
    this.socket.write(CLIENT + '\r\n');
    let server;
    for (let i = 0; i < 20; i++) {
      const line = await this.input.line();
      if (line.startsWith('SSH-')) {
        server = line;
        break;
      }
    }
    if (!/^SSH-(?:2\.0|1\.99)-/.test(server ?? '')) throw new Error('服务端没有提供 SSH 2.0 标识');
    const algorithms = [CIPHER, CIPHER, MAC, MAC, 'none', 'none'];
    const clientInit = packet(20, randomBytes(16), str([...KEX, STRICT_CLIENT].join(',')), str(HOST_KEYS.join(',')),
      ...algorithms.map(str), str(''), str(''), Buffer.from([0]), u32(0));
    this.send(clientInit);
    const init = await this.receive();
    if (init.byte() !== 20) throw new Error('SSH 首个报文不是 KEXINIT');
    init.take(16);
    const serverKex = init.text().split(',');
    const keyExchange = KEX.find(name => serverKex.includes(name));
    if (!keyExchange) throw new Error('SFTP 无共同密钥交换算法，客户端支持 ' + KEX.join(', '));
    const serverHostKeys = init.text().split(',');
    const hostKey = HOST_KEYS.find(name => serverHostKeys.includes(name));
    if (!hostKey) throw new Error('SFTP 无共同主机签名算法，客户端支持 ' + HOST_KEYS.join(', '));
    if (hostKey === 'ssh-rsa') {
      this.log('WARN', 'sftp.legacyHostKey', { hostKey, message: '兼容旧服务器，使用 RSA/SHA-1 主机签名' });
    }
    for (const algorithm of algorithms) {
      const list = init.text().split(',');
      if (!list.includes(algorithm)) throw new Error(`SFTP 服务端未提供算法 ${algorithm}`);
    }
    const strict = serverKex.includes(STRICT_SERVER);
    init.string();
    init.string();
    const guess = init.byte();
    init.uint();
    if (guess && (serverKex[0] !== keyExchange || serverHostKeys[0] !== hostKey)) await this.receive();

    const { clientPublic, sharedSecret } = createExchange(keyExchange);
    this.send(packet(30, str(clientPublic)));
    const reply = await this.receive();
    if (reply.byte() !== 31) throw new Error('SSH 服务端密钥交换响应无效');
    const hostBlob = reply.string();
    const serverPublic = reply.string();
    const signature = new Reader(reply.string());
    const fingerprint = 'SHA256:' + hash(hostBlob).toString('base64').replace(/=+$/, '');

    const key = positiveMpint(sharedSecret(serverPublic));
    const exchange = hash(str(CLIENT), str(server), str(clientInit), str(init.bytes),
      str(hostBlob), str(clientPublic), str(serverPublic), key);
    verifyExchange(hostKey, hostBlob, signature, exchange);
    const trust = new AbortController();
    const abortTrust = () => trust.abort(this.input.error ?? new Error('SSH 连接已关闭'));
    this.socket.once('close', abortTrust);
    try {
      await verifyHostKey(this.config, fingerprint, this.log, trust.signal);
      trust.signal.throwIfAborted();
    } finally {
      this.socket.off('close', abortTrust);
    }
    this.sessionId = exchange;
    this.log('DEBUG', 'sftp.sshKeyVerified', { fingerprint, keyExchange, hostKey, strict });
    const derive = (letter) => hash(key, exchange, Buffer.from(letter), this.sessionId);

    this.send(packet(21));
    if (strict) this.sendSequence = 0;
    this.sendMac = derive('E');
    this.encrypt = createCipheriv(NODE_CIPHER, derive('C').subarray(0, 16), derive('A').subarray(0, 16));

    const newKeys = await this.receive();
    if (newKeys.byte() !== 21 || newKeys.left) throw new Error('SSH 服务端未启用新密钥');
    if (strict) this.receiveSequence = 0;
    this.receiveMac = derive('F');
    this.decrypt = createDecipheriv(NODE_CIPHER, derive('D').subarray(0, 16), derive('B').subarray(0, 16));
  }

  async authenticate() {
    const { user, password } = this.config;
    this.send(packet(5, str('ssh-userauth')));
    const service = await this.expect(6);
    if (service.text() !== 'ssh-userauth') throw new Error('SSH 服务端认证协议不匹配');
    this.send(packet(50, str(user), str('ssh-connection'), str('password'), Buffer.from([0]), str(password)));
    const { type, msg } = await this.message();
    if (type === 51) throw new Error(`SFTP 登录失败，服务端提供 ${msg.text() || '无'}`);
    if (type !== 52) throw new Error(`SFTP 认证未完成（SSH 报文 ${type}）`);
    this.log('DEBUG', 'sftp.authenticated', { method: 'password' });
  }

  async openSftp() {
    this.send(packet(90, str('session'), u32(0), u32(CHANNEL_WINDOW), u32(CHANNEL_PACKET)));
    while (true) {
      const { type, msg } = await this.message();
      if (type === 80) {
        this.handleGlobal(msg);
        continue;
      }
      if (type !== 91 || msg.uint() !== 0) throw new Error('无法建立 SSH 会话通道');
      this.channel = msg.uint();
      this.sendWindow = msg.uint();
      this.sendPacketSize = msg.uint();
      if (!this.sendPacketSize) throw new Error('SSH 通道允许的数据包大小无效');
      break;
    }
    this.send(packet(98, u32(this.channel), str('subsystem'), Buffer.from([1]), str('sftp')));
    let type;
    do { type = await this.channelMessage(); } while (type !== 99);
  }

  handleGlobal(msg) {
    msg.string();
    if (msg.byte()) this.send(packet(82));
  }

  async channelMessage() {
    const { type, msg } = await this.message();
    if (type === 80) {
      this.handleGlobal(msg);
      return type;
    }
    if (![93, 94, 95, 96, 97, 98, 99, 100].includes(type) || msg.uint() !== 0) {
      throw new Error(`意外的 SSH 通道报文 ${type}`);
    }
    if (type === 93) this.sendWindow += msg.uint();
    if (type === 94 || type === 95) {
      if (type === 95) msg.uint(); // extended-data type
      const bytes = msg.string();
      if (bytes.length > this.receiveWindow || bytes.length > CHANNEL_PACKET) throw new Error('SSH 通道接收窗口溢出');
      this.receiveWindow -= bytes.length;
      if (type === 94) {
        this.channelData = Buffer.concat([this.channelData, bytes]);
        if (this.channelData.length > CHANNEL_WINDOW) throw new Error('SFTP 响应缓冲区过大');
      }
      if (this.receiveWindow < CHANNEL_WINDOW / 2) {
        this.send(packet(93, u32(this.channel), u32(CHANNEL_WINDOW - this.receiveWindow)));
        this.receiveWindow = CHANNEL_WINDOW;
      }
    }
    if (type === 98) {
      msg.string();
      if (msg.byte()) this.send(packet(100, u32(this.channel)));
    }
    if ([96, 97, 100].includes(type)) throw new Error(`SFTP 子系统关闭或拒绝请求（SSH 报文 ${type}）`);
    return type;
  }

  async writeData(bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      while (!this.sendWindow) await this.channelMessage();
      const size = Math.min(bytes.length - offset, this.sendWindow, this.sendPacketSize, CHANNEL_PACKET);
      this.send(packet(94, u32(this.channel), str(bytes.subarray(offset, offset + size))));
      this.sendWindow -= size;
      offset += size;
    }
  }

  async readData(length) {
    while (this.channelData.length < length) await this.channelMessage();
    const bytes = this.channelData.subarray(0, length);
    this.channelData = this.channelData.subarray(length);
    return bytes;
  }

  close() {
    this.socket.destroy();
  }
}

module.exports = { SshConnection, Reader, packet, str, u32 };
