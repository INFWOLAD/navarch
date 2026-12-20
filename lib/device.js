'use strict';

const { request: httpRequest } = require('node:http');
const { request: httpsRequest } = require('node:https');
const { createHash, randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const FINGERPRINT_FIELDS = ['CreateTime', 'CardNo', 'CardName', 'Door', 'Method', 'Type', 'Status'];
const MAX_RETRIES = 3;
const RETRYABLE_CODES = new Set([
  'ABORT_ERR', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN',
  'EHOSTUNREACH', 'ENETDOWN', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENOTFOUND', 'ERR_SOCKET_CLOSED', 'ERR_STREAM_PREMATURE_CLOSE',
]);

function request(url, options, authorization) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(url, {
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: authorization ? { Authorization: authorization } : {},
    }, (res) => {
      const chunks = [];
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > 8 * 1024 * 1024) req.destroy(new Error('考勤机响应超过 8 MiB'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function digestChallenge(header) {
  const match = /(?:^|,\s*)Digest\s+(.+)/i.exec(header ?? '');
  if (!match) throw new Error('设备未提供 HTTP Digest 认证');
  const params = Object.create(null);
  for (const [, key, quoted, plain] of match[1].matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g)) {
    params[key.toLowerCase()] = quoted?.replace(/\\(.)/g, '$1') ?? plain;
  }
  if (!params.nonce || params.realm === undefined) throw new Error('设备 Digest 认证缺少 nonce 或 realm');
  return params;
}

function digestHeader({ user, password }, challenge, uri, nonceCount) {
  const { realm, nonce, opaque, algorithm = 'MD5', qop } = challenge;
  const hashName = { 'MD5': 'md5', 'SHA-256': 'sha256', 'SHA-512-256': 'sha512-256' }[algorithm.toUpperCase().replace(/-SESS$/, '')];
  if (!hashName || (qop && !qop.split(',').map((mode) => mode.trim()).includes('auth'))) {
    throw new Error('设备 Digest 认证算法或 qop 不受支持');
  }
  const hash = (text) => createHash(hashName).update(text).digest('hex');
  const quote = (text) => '"' + String(text).replace(/["\\]/g, '\\$&') + '"';
  const cnonce = randomBytes(16).toString('hex');
  const nc = nonceCount.toString(16).padStart(8, '0');
  const session = /-sess$/i.test(algorithm);
  let a1 = hash(`${user}:${realm}:${password}`);
  if (session) a1 = hash(`${a1}:${nonce}:${cnonce}`);
  const a2 = hash(`GET:${uri}`);
  const response = hash(qop ? `${a1}:${nonce}:${nc}:${cnonce}:auth:${a2}` : `${a1}:${nonce}:${a2}`);
  const parts = [
    `username=${quote(user)}`, `realm=${quote(realm)}`, `nonce=${quote(nonce)}`,
    `uri=${quote(uri)}`, `response=${quote(response)}`, `algorithm=${algorithm}`,
  ];
  if (opaque !== undefined) parts.push(`opaque=${quote(opaque)}`);
  if (qop) parts.push('qop=auth', `nc=${nc}`);
  if (qop || session) parts.push(`cnonce=${quote(cnonce)}`);
  return 'Digest ' + parts.join(', ');
}

function decode(body, encoding) {
  if (encoding !== 'auto') return new TextDecoder(encoding, { fatal: true }).decode(body);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(body);
  }
}

function parsePage(text) {
  const records = new Map();
  const meta = Object.create(null);
  for (const line of text.split(/\r\n|\n|\r/)) {
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1);
    if (/^(?:error|errorMessage|errno)$/i.test(key) ||
      (/^result$/i.test(key) && value.trim() && !/^OK\b/i.test(value.trim()))) {
      throw new Error(`考勤机返回错误状态（${key}）`);
    }
    const match = /^records\[(\d+)\]\.(.+)$/.exec(key);
    if (match) {
      const index = Number(match[1]);
      if (!records.has(index)) records.set(index, Object.create(null));
      records.get(index)[match[2]] = value;
    } else {
      meta[key] = value;
    }
  }
  const rows = [...records.keys()].sort((a, b) => a - b).map((key) => records.get(key));
  const found = meta.found?.trim() ? Number(meta.found) : rows.length;
  if (!Number.isSafeInteger(found) || found < 0 || (found > 0 && !rows.length) ||
    (!rows.length && meta.found === undefined && !/^OK\b/i.test(meta.result ?? text.trim()))) {
    throw new Error('考勤机响应缺少有效的记录数量或成功状态');
  }
  return { found, rows };
}

async function pullDevice(device, settings, start, end, log, singlePage) {
  const protocol = device?.protocol ?? 'http';
  if (!['http', 'https'].includes(protocol) || !device?.host || !device.user) throw new Error('无效的考勤机配置');
  const host = device.host.includes(':') && !device.host.startsWith('[') ? '[' + device.host + ']' : device.host;
  const endpoint = new URL(`${protocol}://${host}:${device.port ?? (protocol === 'https' ? 443 : 80)}/cgi-bin/recordFinder.cgi`);
  if (endpoint.username || endpoint.password || endpoint.pathname !== '/cgi-bin/recordFinder.cgi') {
    throw new Error('无效的考勤机地址');
  }
  const deviceId = endpoint.host;
  const all = new Map();
  let cursor = start;
  let challenge;
  let nc = 0;
  log('INFO', 'device.start', { device: deviceId, channel: device.channel, start, end });
  for (let page = 1; cursor <= end; page++) {
    if (page > settings.maxPages) throw new Error(`分页超过 ${settings.maxPages} 页`);
    endpoint.search = new URLSearchParams({
      action: 'find', name: device.recordName ?? 'AccessControlCardRec',
      StartTime: cursor, EndTime: end, count: settings.count,
    });
    if (device.channel) endpoint.searchParams.set('channel', device.channel);
    const uri = endpoint.pathname + endpoint.search;
    let reply = await request(endpoint, settings, challenge && digestHeader(device, challenge, uri, ++nc));
    if (reply.code === 401) {
      if (!device.password) throw new Error('考勤机认证需要配置密码');
      challenge = digestChallenge(reply.headers['www-authenticate']);
      log('DEBUG', 'device.digest', { device: deviceId, page, algorithm: challenge.algorithm ?? 'MD5' });
      nc = 1;
      reply = await request(endpoint, settings, digestHeader(device, challenge, uri, nc));
    }
    if (reply.code !== 200) {
      throw Object.assign(new Error(`考勤机 HTTP ${reply.code}`), { httpStatus: reply.code });
    }
    const { found, rows } = parsePage(decode(reply.body, device.encoding ?? settings.encoding));
    let added = 0;
    let last = 0;
    for (const record of rows) {
      const signature = JSON.stringify(FINGERPRINT_FIELDS.map((key) => record[key]));
      if (!all.has(signature)) {
        all.set(signature, record);
        added++;
      }
      const timestamp = Number(record.CreateTime || 0);
      if (Number.isSafeInteger(timestamp)) last = Math.max(last, timestamp);
    }
    log('DEBUG', 'device.page', { device: deviceId, page, cursor, found, received: rows.length, added, total: all.size, last });
    if (singlePage || !rows.length || found < settings.count) break;
    if (last <= cursor) log('WARN', 'device.advanceSecond', { device: deviceId, page, cursor, last });
    cursor = last > cursor ? last : cursor + 1;
    if (cursor <= end) await delay(settings.pageDelayMs);
  }
  log('INFO', 'device.done', { device: deviceId, records: all.size });
  return [...all.values()];
}

async function pullWithRetries(device, settings, start, end, log, singlePage = false) {
  for (let retries = 0; ; retries++) {
    try {
      return await pullDevice(device, settings, start, end, log, singlePage);
    } catch (error) {
      const code = error.code ?? error.cause?.code;
      const status = error.httpStatus;
      const retryable = RETRYABLE_CODES.has(code) || status === 408 || status === 429 || (status >= 500 && status <= 599);
      if (!retryable || retries === MAX_RETRIES) throw error;
      const delayMs = settings.retryDelayMs ?? 1_000;
      log('WARN', 'device.retry', {
        device: device.host, port: device.port, retry: retries + 1, maxRetries: MAX_RETRIES,
        delayMs, code, httpStatus: status, message: error.message,
      });
      if (delayMs) await delay(delayMs);
    }
  }
}

function validateAttendance(settings) {
  if (!Array.isArray(settings?.devices) || !settings.devices.length) throw new Error('请配置至少一台考勤机');
  for (const key of ['count', 'maxPages', 'timeoutMs']) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] <= 0) throw new Error(`无效的考勤机配置 ${key}`);
  }
  const retryDelayMs = settings.retryDelayMs ?? 1_000;
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 2_147_483_647) {
    throw new Error('无效的考勤机配置 retryDelayMs');
  }
}

async function checkAttendanceDevice(device, settings, start, end, log) {
  validateAttendance(settings);
  await pullWithRetries(device, { ...settings, count: 1 }, start, end, log, true);
}

async function pullAttendance(settings, start, end, log, includeDevice = false) {
  validateAttendance(settings);
  const results = await Promise.allSettled(settings.devices.map(device =>
    pullWithRetries(device, settings, start, end, log)));
  let failures = 0;
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      const device = settings.devices[index];
      const error = result.reason;
      failures++;
      log('ERROR', 'device.failed', { device: device?.host, port: device?.port,
        message: error.message, code: error.code ?? error.cause?.code, httpStatus: error.httpStatus });
    }
  }
  if (failures) {
    throw new Error(`${failures}/${settings.devices.length} 台考勤机拉取失败，详情见日志`);
  }
  const rows = results.flatMap((result,index) => includeDevice
    ? result.value.map(record=>({ ...record, deviceIndex:index+1 }))
    : result.value);
  log('INFO', 'attendance.merged', { devices: settings.devices.length, records: rows.length });
  return rows;
}

module.exports = { pullAttendance, checkAttendanceDevice };
