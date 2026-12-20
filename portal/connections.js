'use strict';

const { writeFileSync, renameSync, rmSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { randomUUID, createHmac, randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const { file, groups, overrides } = require('../lib/settings');

function check(ok, message) {
  if (!ok) throw Error(message);
}

function number(value, label, min = 1, max = 2147483647) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, label + ' 超出范围');
  return value;
}

function text(value, label, optional = false) {
  check(typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) &&
    value.length <= 2048 && (optional || value.trim()), '请检查' + label);
  return value.trim();
}

function flag(value) {
  check(typeof value === 'boolean', '开关值无效');
  return value;
}

function credentials(input, old, device) {
  const host = text(input.host, '主机地址');
  check(isIP(host) || /^[a-z0-9._-]+$/i.test(host), '请输入主机名或 IP 地址，不含协议与端口');
  const port = number(input.port, '端口', 1, 65535);
  const user = text(input.user, '用户名');
  const protocol = input.protocol ?? 'http';
  if (device) check(['http','https'].includes(protocol), '设备协议无效');
  const changed = old.host !== host || (old.port ?? (device ? (protocol === 'https' ? 443 : 80) : 22)) !== port ||
    old.user !== user || (device && (old.protocol ?? 'http') !== protocol);
  check(!changed || !old.password || input.password, '修改连接地址、协议、端口或用户后请重新填写密码');
  const password = input.password || old.password || '';
  check(typeof password === 'string' && (device || password.length), '请填写 SFTP 密码');
  return { host, port, user, password };
}

function validate(group, v, old) {
  const timeoutMs = number(v.timeoutMs, '超时');
  if (group === 'sftp') {
    const hostKeySha256 = text(v.hostKeySha256 ?? '', '主机指纹', true);
    check(!hostKeySha256 || /^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKeySha256),'主机指纹应为完整的 SHA256 指纹');
    return { ...old, ...credentials(v,old,false), timeoutMs, hostKeySha256,
      ignoreKey: flag(v.ignoreKey), remotePath: text(v.remotePath, '远端目录') };
  }
  if (group === 'webhook') {
    const url = text(v.url || old.url || '', 'Webhook 地址', true);
    const signingSecret = v.signingSecret || old.signingSecret || '';
    const sendOnFailure = flag(v.sendOnFailure);
    const sendOnSuccess = flag(v.sendOnSuccess);
    check(!url || url === old.url || !old.signingSecret || v.signingSecret, '更换 Webhook 地址时请重新填写加签密钥');
    if (url || sendOnSuccess || sendOnFailure) {
      const parsed = URL.parse(url);
      check(parsed && parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
        !parsed.hash && parsed.searchParams.get('access_token'), '请填写包含 access_token 的 HTTPS 机器人地址');
      text(signingSecret, '加签密钥');
    }
    return { ...old, url, signingSecret, timeoutMs, sendOnFailure, sendOnSuccess };
  }
  check(Array.isArray(v.devices) && v.devices.length > 0, '至少保留一台考勤机');
  const encoding = text(v.encoding,'设备编码');
  if (encoding !== 'auto') {
    try { new TextDecoder(encoding); } catch { throw Error('不支持该设备编码'); }
  }
  const used = new Set();
  const devices = v.devices.map(d => {
    const index = d.index;
    check(index === null || (Number.isInteger(index) && old.devices[index] && !used.has(index)), '设备序号无效');
    used.add(index);
    const previous = old.devices[index] || {};
    const channel = text(String(d.channel ?? ''),'通道',true);
    check(!channel || /^\d+$/.test(channel), '通道须为空或数字');
    return { ...previous, ...credentials(d,previous,true), protocol:d.protocol ?? 'http',
      channel: channel === '' ? null : channel };
  });
  return { ...old, devices, encoding, timeoutMs, count:number(v.count,'每页条数'),
    maxPages:number(v.maxPages,'最大页数'), pageDelayMs:number(v.pageDelayMs,'翻页间隔',0),
    retryDelayMs:number(v.retryDelayMs,'重试间隔',0) };
}

function connections(path = file, defaults = require('../config')) {
  const key = randomBytes(32);
  function read() {
    const saved = overrides(path);
    const config = { ...defaults, ...saved };
    const revision = createHmac('sha256', key).update(JSON.stringify(config)).digest('hex');
    return { saved, config, revision };
  }
  function view() {
    const { config, saved, revision } = read();
    const {sftp:s = {}, attendance:a = {}, webhook:w = {}} = config;
    // 只返回公开字段，密码、密钥和带令牌的 URL 始终留在服务端。
    return { revision, local:Object.keys(saved),
      sftp:{host:s.host,port:s.port ?? 22,user:s.user,hasPassword:!!s.password,remotePath:s.remotePath,
        timeoutMs:s.timeoutMs,ignoreKey:s.ignoreKey === true,hostKeySha256:s.hostKeySha256 ?? ''},
      webhook:{hasUrl:!!w.url,hasSecret:!!w.signingSecret,domain:URL.parse(w.url ?? '')?.hostname,
        sendOnFailure:!!w.sendOnFailure,sendOnSuccess:!!w.sendOnSuccess,timeoutMs:w.timeoutMs},
      attendance:{count:a.count,maxPages:a.maxPages,timeoutMs:a.timeoutMs,pageDelayMs:a.pageDelayMs ?? 0,
        retryDelayMs:a.retryDelayMs ?? 1000,encoding:a.encoding ?? 'auto',
        devices:(a.devices ?? []).map((d,index)=>({index,host:d.host,user:d.user,port:d.port ?? (d.protocol==='https'?443:80),
          hasPassword:!!d.password,channel:d.channel,protocol:d.protocol ?? 'http'}))} };
  }
  function prepare({group, value, revision, reset}) {
    check(groups.includes(group), '未知配置项');
    const current = read();
    check(revision === current.revision,'配置已经变化，请重新加载后再保存');
    if (reset === true) delete current.saved[group];
    else current.saved[group] = validate(group, value, current.config[group] ?? {});
    return current.saved;
  }
  function draft({group,value,revision}) {
    return prepare({group,value,revision})[group];
  }
  function save(payload) {
    const saved = prepare(payload);
    const temp = join(dirname(path), '.config-' + randomUUID() + '.tmp');
    try {
      writeFileSync(temp, JSON.stringify(saved,null,2)+'\n',{mode:0o600,flag:'wx',flush:true});
      renameSync(temp,path);
    } finally { rmSync(temp,{force:true}); }
    return view();
  }
  return { view, save, draft };
}

module.exports = { connections };
