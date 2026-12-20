'use strict';

const { constants, createHmac } = require('node:crypto');
const { request: httpRequest } = require('node:http');
const { request: httpsRequest } = require('node:https');

const STAGES = {
  arguments: '参数解析',
  template: '读取模板',
  roster: '读取名册',
  attendance: '拉取考勤',
  export: '生成文件',
  sftp: 'SFTP 上传或确认',
};

function stepStatus(label, completed, failed) {
  if (completed) return `<font color="#16803C">${label} ✓</font>`;
  if (failed) return `<font color="#D93025">${label} ✗</font>`;
  return `${label} 未执行`;
}

function markdownText(value) {
  return value.replace(/[\\`*_\[\]<>]/g, '\\$&');
}

function robotMessage(result) {
  const failed = result.status === 'failure';
  const generated = result.bytes !== undefined;
  const pull = stepStatus('拉取', result.pulled, failed && result.stage === 'attendance');
  const generate = stepStatus('生成', generated, failed && result.stage === 'export');
  const upload = !failed && !result.uploadRequested ? '上传 未启用'
    : stepStatus('上传', result.uploaded, failed && result.stage === 'sftp');
  const title = `考勤上传结果（${failed ? '失败' : '成功'}）`;
  const lines = ['### 考勤上传结果', '',
    `> ${pull}　${generate}　${upload}`, ''];
  if (result.date) lines.push(`- **考勤日期** ${result.date}`);
  if (result.fileName) lines.push(`- **文件** ${markdownText(result.fileName)}`);
  if (generated) {
    const size = result.bytes < 1024 ? `${result.bytes}B` : `${Number((result.bytes / 1024).toFixed(1))}k`;
    lines.push(`- **文件大小** ${size}`, `- **考勤数据** ${result.recordCount} 条`);
  }
  if (failed) {
    lines.push(`- **失败环节** ${STAGES[result.stage] ?? result.stage}`);
    if (result.errorMessage) {
      const error = result.errorMessage.replace(/[\r\n]+/g, ' ').slice(0, 500);
      lines.push(`- **错误** ${markdownText(error)}`);
    }
    if (result.logFileName) lines.push(`- **日志文件** ${markdownText(result.logFileName)}`);
  }
  return { msgtype: 'markdown', markdown: { title, text: lines.join('\n') } };
}

function postWebhook(url, body, signal, legacyTlsHost) {
  const https = url.protocol === 'https:';
  const request = https ? httpsRequest : httpRequest;
  const compatTls = https && url.hostname === legacyTlsHost ? {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT | constants.SSL_OP_NO_RENEGOTIATION,
  } : {};
  return new Promise((resolve, reject) => {
    const rejectRequest = (error) => reject(signal.aborted ? signal.reason : error);
    const req = request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal,
      ...compatTls,
    }, (res) => {
      res.on('error', rejectRequest);
      const status = res.statusCode;
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`Webhook HTTP ${status}`));
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 256 * 1024) req.destroy(new Error('政务钉钉 Webhook 回执过大'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectRequest);
    req.end(body);
  });
}

function parseReceipt(text) {
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    throw new Error('政务钉钉 Webhook 未返回有效 JSON');
  }

  if (typeof reply?.success !== 'boolean') {
    throw new Error('政务钉钉 Webhook 回执缺少有效 success');
  }
  return reply;
}

function verifyReceipt(text) {
  // 部分网关即使在机器人拒收时也可能返回 success: true。
  const { errorCode, success } = parseReceipt(text);
  const noErrorCode = errorCode == null || ['', 0, '0'].includes(errorCode);
  if (success && noErrorCode) return;
  const code = (typeof errorCode === 'string' || Number.isSafeInteger(errorCode)) && /^[\w.-]{1,80}$/.test(errorCode)
    ? `（errorCode ${errorCode}）` : '';
  throw new Error(`政务钉钉机器人拒绝消息${code}`);
}

function webhookUrl(config) {
  const url = URL.parse(config?.url ?? '');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) {
    throw new Error('无效的 Webhook URL 或超时配置');
  }
  if (typeof config.signingSecret !== 'string' || !config.signingSecret.trim()) {
    throw new Error('请在 config.js 中填写政务钉钉机器人的加签密钥 signingSecret');
  }
  return url;
}

async function sendRobotMessage(config, url, message) {
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', config.signingSecret)
    .update(`${timestamp}\n${config.signingSecret}`).digest('base64');
  url.searchParams.set('timestamp', timestamp);
  url.searchParams.set('sign', signature);
  const body = JSON.stringify(message);
  const response = await postWebhook(url, body, AbortSignal.timeout(config.timeoutMs), config.legacyTlsHost);
  verifyReceipt(response.text);
  return response.status;
}

async function checkWebhook(config, log) {
  const url = webhookUrl(config);
  const token = url.searchParams.get('access_token');
  if (!token?.trim()) throw new Error('政务钉钉 Webhook 地址缺少 access_token');
  // 无凭据、无消息内容的请求仅用于验证 HTTPS 和网关回执。
  url.search = '';
  const response = await postWebhook(url, '{}', AbortSignal.timeout(config.timeoutMs), config.legacyTlsHost);
  parseReceipt(response.text);
  log('INFO', 'webhook.check.reachable', { httpStatus: response.status });
}

async function notifyWebhook(config, result, log) {
  if (result.silence && result.status === 'success') {
    log('DEBUG', 'webhook.skipped', { status: result.status, reason: 'silence' });
    return;
  }
  const enabled = result.status === 'success' ? config?.sendOnSuccess : config?.sendOnFailure;
  if (enabled !== true) {
    log('DEBUG', 'webhook.skipped', { status: result.status });
    return;
  }
  try {
    const url = webhookUrl(config);
    log('INFO', 'webhook.start', { status: result.status });
    const httpStatus = await sendRobotMessage(config, url, robotMessage(result));
    log('INFO', 'webhook.done', { status: result.status, httpStatus, success: true });
  } catch (error) {
    log('WARN', 'webhook.failed', { status: result.status, message: error.message, cause: error.code ?? error.cause?.code });
  }
}

module.exports = { notifyWebhook, checkWebhook };
