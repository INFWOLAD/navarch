'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { createServer: createHttpServer } = require('node:http');
const { createServer: createTcpServer } = require('node:net');
const { once } = require('node:events');
const { test } = require('node:test');
const { notifyWebhook } = require('../lib/webhook');
const { pullAttendance } = require('../lib/device');
const { uploadSftp } = require('../lib/sftp');

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function logger() {
  const entries = [];
  const log = (level, event, details) => entries.push({ level, event, ...details });
  return { entries, log };
}

const secret = 'SEC_test_secret';
const token = 'test_token';
const success = { status: 'success', stage: 'done', date: '2026-12-09', fileName: 'staff-daily-2026-12-10.txt',
  pulled: true, uploadRequested: true, uploaded: true, bytes: 204_800, recordCount: 30 };
const failure = { ...success, status: 'failure', stage: 'sftp', uploaded: false,
  errorMessage: 'SFTP 登录失败', logFileName: 'demo.log' };

test('政务钉钉成功与失败通知均发送带签名的 Markdown，通知开关独立', async (t) => {
  const received = [];
  const port = await listen(t, createHttpServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    received.push({ method: req.method, headers: req.headers, url: new URL(req.url, 'http://localhost'),
      message: JSON.parse(Buffer.concat(data)) });
    res.end(JSON.stringify({ success: true, errorCode: null }));
  }));
  const config = {
    url: `http://127.0.0.1:${port}/robot/send?access_token=${token}&tenant=fixture`,
    signingSecret: secret, sendOnSuccess: true, sendOnFailure: false, timeoutMs: 2000,
  };
  const { entries, log } = logger();
  await notifyWebhook(config, success, log);
  await notifyWebhook(config, failure, log);
  await notifyWebhook({ ...config, sendOnSuccess: false, sendOnFailure: true }, failure, log);
  await notifyWebhook({ ...config, signingSecret: '' }, success, log);
  assert.equal(received.length, 2);
  for (const { method, headers, url } of received) {
    assert.equal(method, 'POST');
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(url.pathname, '/robot/send');
    assert.equal(url.searchParams.get('access_token'), token);
    assert.equal(url.searchParams.get('tenant'), 'fixture');
    const timestamp = url.searchParams.get('timestamp');
    assert.match(timestamp, /^\d{13}$/);
    assert.equal(url.searchParams.get('sign'),
      createHmac('sha256', secret).update(timestamp + '\n' + secret).digest('base64'));
  }
  const fileSummary = ['- **考勤日期** 2026-12-09', '- **文件** staff-daily-2026-12-10.txt',
    '- **文件大小** 200k', '- **考勤数据** 30 条'];
  assert.deepEqual(received[0].message, { msgtype: 'markdown', markdown: {
    title: '考勤上传结果（成功）',
    text: ['### 考勤上传结果', '', `> <font color="#16803C">拉取 ✓</font>　<font color="#16803C">生成 ✓</font>　<font color="#16803C">上传 ✓</font>`, '', ...fileSummary].join('\n'),
  } });
  assert.deepEqual(received[1].message, { msgtype: 'markdown', markdown: {
    title: '考勤上传结果（失败）',
    text: ['### 考勤上传结果', '', `> <font color="#16803C">拉取 ✓</font>　<font color="#16803C">生成 ✓</font>　<font color="#D93025">上传 ✗</font>`, '', ...fileSummary,
      '- **失败环节** SFTP 上传或确认', '- **错误** SFTP 登录失败',
      '- **日志文件** demo.log'].join('\n'),
  } });
  assert.deepEqual(entries.filter(({ event }) => event !== 'webhook.start').map(({ event }) => event),
    ['webhook.done', 'webhook.skipped', 'webhook.done', 'webhook.failed']);
  assert.match(entries.at(-1).message, /加签密钥/);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(`${token}|${secret}`));
});

test('政务钉钉分别报告拉取失败、生成失败和仅本地导出', async (t) => {
  const received = [];
  const port = await listen(t, createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks)).markdown.text);
    res.end('{"success":true}');
  }));
  const config = { url: `http://127.0.0.1:${port}/robot/send`, signingSecret: secret,
    sendOnSuccess: true, sendOnFailure: true, timeoutMs: 2000 };
  const { log } = logger();
  await notifyWebhook(config, { ...failure, pulled: false, stage: 'attendance', bytes: undefined,
    recordCount: undefined, fileName: '考勤_文件.txt', errorMessage: '1/2 台考勤机拉取失败\n[错误](test)' }, log);
  await notifyWebhook(config, { ...failure, stage: 'export', bytes: undefined, recordCount: undefined }, log);
  await notifyWebhook(config, { ...success, uploadRequested: false, uploaded: false, bytes: 0, recordCount: 0 }, log);
  assert.equal(received.length, 3);
  assert(received[0].includes(`<font color="#D93025">拉取 ✗</font>　生成 未执行　上传 未执行`));
  assert(received[0].includes('- **失败环节** 拉取考勤\n- **错误** 1/2 台考勤机拉取失败 \\[错误\\](test)'));
  assert(received[0].includes('- **文件** 考勤\\_文件.txt'));
  assert.doesNotMatch(received[0], /\*\*考勤数据\*\*/);
  assert(received[1].includes(`<font color="#16803C">拉取 ✓</font>　<font color="#D93025">生成 ✗</font>　上传 未执行`));
  assert.doesNotMatch(received[1], /\*\*考勤数据\*\*/);
  assert(received[2].includes(`<font color="#16803C">拉取 ✓</font>　<font color="#16803C">生成 ✓</font>　上传 未启用`));
  assert(received[2].endsWith('- **文件大小** 0B\n- **考勤数据** 0 条'));
  assert.doesNotMatch(received[2], /日志信息/);
});

test('政务钉钉回执需要成功标记且没有业务错误码', async (t) => {
  const cases = {
    '/success': { success: true },
    '/success-null': { success: true, errorCode: null, errorMsg: null },
    '/success-zero': { success: true, errorCode: '0' },
    '/rejected': { success: true, errorCode: 'OPF-ROBOT-11-05-0001', errorMsg: 'SECRET_SHOULD_NOT_BE_LOGGED' },
    '/gateway-rejected': { success: true, errorCode: '400100' },
    '/failed': { success: false, errorCode: 0 },
    '/wrong-format': { errcode: 0 },
  };
  const port = await listen(t, createHttpServer((req, res) => {
    req.resume();
    res.end(JSON.stringify(cases[new URL(req.url, 'http://localhost').pathname]));
  }));
  for (const [route, expected] of [
    ['success', 'webhook.done'],
    ['success-null', 'webhook.done'],
    ['success-zero', 'webhook.done'],
    ['rejected', 'webhook.failed'],
    ['gateway-rejected', 'webhook.failed'],
    ['failed', 'webhook.failed'],
    ['wrong-format', 'webhook.failed'],
  ]) {
    const { entries, log } = logger();
    await notifyWebhook({ url: `http://127.0.0.1:${port}/${route}`,
      signingSecret: secret, sendOnSuccess: true, timeoutMs: 2000 }, success, log);
    assert.equal(entries.at(-1).event, expected, route);
    if (route === 'rejected') {
      assert.match(entries.at(-1).message, /OPF-ROBOT-11-05-0001/);
      assert.doesNotMatch(JSON.stringify(entries), /SECRET_SHOULD_NOT_BE_LOGGED/);
    }
  }
});

test('政务钉钉 HTTP 失败、业务拒绝、回执异常、重定向、断开、超时', async (t) => {
  const redirected = [];
  const port = await listen(t, createHttpServer((req, res) => {
    req.resume();
    switch (new URL(req.url, 'http://localhost').pathname) {
      case '/rejected': return res.end('{"success":true,"errorCode":310000,"errorMsg":"SECRET_SHOULD_NOT_BE_LOGGED"}');
      case '/bad-json': return res.end('SECRET_SHOULD_NOT_BE_LOGGED');
      case '/bad-code': return res.end('{"success":"true"}');
      case '/unavailable': return res.writeHead(503).end();
      case '/redirect': return res.writeHead(302, { location: '/target' }).end();
      case '/target': redirected.push(true); return res.end('{"success":true}');
      case '/drop': return req.socket.destroy();
      case '/timeout': return;
      case '/body-timeout': return res.write('{"success":');
      case '/body-drop':
        return res.write('{"success":', () => req.socket.destroy());
      default: return res.writeHead(404).end();
    }
  }));
  for (const [route, message] of [
    ['rejected', /errorCode 310000/],
    ['bad-json', /有效 JSON/],
    ['bad-code', /有效 success/],
    ['unavailable', /503/],
    ['redirect', /302/],
    ['drop', /socket hang up|ECONNRESET/],
    ['timeout', /timeout|timed out/i],
    ['body-timeout', /timeout|timed out/i],
    ['body-drop', /aborted|socket hang up|ECONNRESET/],
  ]) {
    await t.test(route, async () => {
      const { entries, log } = logger();
      await notifyWebhook({
        url: `http://127.0.0.1:${port}/${route}`, signingSecret: secret,
        timeoutMs: route.endsWith('timeout') ? 100 : 2000, sendOnFailure: true,
      }, failure, log);
      assert.equal(entries.at(-1).event, 'webhook.failed');
      assert.match(entries.at(-1).message, message);
      assert.doesNotMatch(JSON.stringify(entries), /SECRET_SHOULD_NOT_BE_LOGGED/);
    });
  }
  assert.equal(redirected.length, 0);
});

const device = { host: '127.0.0.1', user: 'tester', password: 'device-password' };
const attendance = { count: 2, maxPages: 8, pageDelayMs: 0, retryDelayMs: 0, timeoutMs: 1000, encoding: 'auto' };
const md5 = (input) => createHash('md5').update(input).digest('hex');

function attendancePage(res, timestamps, name) {
  res.end(`found=${timestamps.length}\r\n` + timestamps.map((value, i) =>
    `records[${i}].CreateTime=${value}\r\nrecords[${i}].CardName=${name}\r\n`).join(''));
}

test('考勤机 Digest 登录、重叠分页去重和双机汇总', async (t) => {
  const cursors = [];
  const good = await listen(t, createHttpServer((req, res) => {
    if (!req.headers.authorization) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="test", nonce="nonce", qop="auth"' }).end();
    }
    const fields = Object.fromEntries([...req.headers.authorization.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)]
      .map(([, key, quoted, unquoted]) => [key, quoted ?? unquoted]));
    const expected = md5(`${md5('tester:test:device-password')}:nonce:${fields.nc}:${fields.cnonce}:auth:${md5('GET:' + req.url)}`);
    if (fields.response !== expected) return res.writeHead(401).end();
    const url = new URL(req.url, 'http://localhost');
    const start = Number(url.searchParams.get('StartTime'));
    cursors.push(start);
    attendancePage(res, start === 100 ? [100, 101] : [101], '测试');
  }));
  const other = await listen(t, createHttpServer((_req, res) => attendancePage(res, [102], '另一个人')));
  const { entries, log } = logger();
  const settings = { ...attendance, devices: [{ ...device, port: good }, { ...device, port: other }] };
  const rows = await pullAttendance(settings, 100, 200, log);
  assert.deepEqual(rows.map(({ CreateTime, CardName }) => [CreateTime, CardName]),
    [['100', '测试'], ['101', '测试'], ['102', '另一个人']]);
  assert.deepEqual(cursors, [100, 101]);
  assert.deepEqual(entries.at(-1), { level: 'INFO', event: 'attendance.merged', devices: 2, records: 3 });
  assert.doesNotMatch(JSON.stringify(entries), /device-password/);
});

test('单台设备断线后重试三次，成功后只汇总完整拉取结果', async (t) => {
  let firstRequests = 0;
  const first = await listen(t, createHttpServer((_req, res) => {
    firstRequests++;
    attendancePage(res, [105], '稳定设备');
  }));
  let attempts = 0;
  const cursors = [];
  const retrying = await listen(t, createHttpServer((req, res) => {
    const start = Number(new URL(req.url, 'http://localhost').searchParams.get('StartTime'));
    cursors.push(start);
    if (start === 100) {
      attempts++;
      attendancePage(res, [102, 103], attempts === 4 ? '已恢复设备' : '失败页');
    } else if (attempts === 2) {
      res.writeHead(503).end();
    } else if (attempts < 4) {
      req.socket.destroy();
    } else {
      attendancePage(res, [103], '已恢复设备');
    }
  }));
  const { log, entries } = logger();
  const rows = await pullAttendance({
    ...attendance, devices: [{ ...device, port: first }, { ...device, port: retrying }],
  }, 100, 200, log);
  assert.equal(firstRequests, 1);
  assert.equal(attempts, 4);
  assert.deepEqual(cursors, [100, 103, 100, 103, 100, 103, 100, 103]);
  assert.deepEqual(rows.map(({ CreateTime, CardName }) => [CreateTime, CardName]),
    [['105', '稳定设备'], ['102', '已恢复设备'], ['103', '已恢复设备']]);
  const retries = entries.filter(({ event }) => event === 'device.retry');
  assert.deepEqual(retries.map(({ retry }) => retry), [1, 2, 3]);
  assert.equal(retries[1].httpStatus, 503);
});

test('任一设备最终失败则中止汇总，永久失败不重试', async (t) => {
  let goodRequests = 0;
  let temporaryRequests = 0;
  let permanentRequests = 0;
  const good = await listen(t, createHttpServer((_req, res) => {
    goodRequests++;
    attendancePage(res, [105], '稳定设备');
  }));
  const temporary = await listen(t, createHttpServer((_req, res) => {
    temporaryRequests++;
    res.writeHead(503).end();
  }));
  const permanent = await listen(t, createHttpServer((_req, res) => {
    permanentRequests++;
    res.end('error=unavailable\r\n');
  }));
  for (const port of [temporary, permanent]) {
    const { log, entries } = logger();
    const settings = { ...attendance, allowPartialDevices: true, devices: [{ ...device, port: good }, { ...device, port }] };
    await assert.rejects(pullAttendance(settings, 100, 200, log), /1\/2 台考勤机拉取失败/);
    assert(entries.some(({ event }) => event === 'device.failed'));
    assert(!entries.some(({ event }) => event === 'attendance.merged'));
  }
  assert.equal(goodRequests, 2);
  assert.equal(temporaryRequests, 4);
  assert.equal(permanentRequests, 1);
});

test('found 与解析行数不同仍按原分页规则读取', async t => {
  let calls = 0;
  const port = await listen(t, createHttpServer((_req, res) => {
    calls++;
    res.end(calls === 1 ? 'found=2\nrecords[0].CreateTime=101' : 'found=0');
  }));
  const settings = { ...attendance, devices: [{ ...device, port }] };
  const rows = await pullAttendance(settings, 100, 200, logger().log);
  assert.equal(calls, 2);
  assert.equal(rows.length, 1);
});

test('考勤机和 SSH 的断开及超时，SSH 未完成握手时不会认证', async (t) => {
  const closed = await listen(t, createTcpServer((socket) => socket.destroy()));
  const idle = await listen(t, createTcpServer((socket) => socket.resume()));
  for (const [port, sshError] of [[closed, /(?:关闭|ECONNRESET|EPIPE)/], [idle, /超时/]]) {
    const { entries, log } = logger();
    const sftp = { ...device, port, timeoutMs: 100, remotePath: '/', hostKeySha256: 'SHA256:' + 'A'.repeat(43) };
    await assert.rejects(uploadSftp(sftp, 'test.txt', Buffer.from('data'), log), sshError);
    assert.equal(entries.some(({ event }) => event === 'sftp.authenticated'), false);
    await assert.rejects(
      pullAttendance({ ...attendance, timeoutMs: 100, devices: [{ ...device, port }] }, 100, 200, log),
      /1\/1 台考勤机拉取失败/,
    );
  }
});

// 仅模拟 SSH 通道，走实际 SFTP 编解码、分块写入、改名、二次确认和异常清理。
test('SFTP 上传空文件和分块文件，校验远端大小，断线时保留原始错误', async t => {
  const { SshConnection, Reader, packet, str, u32 } = require('../lib/ssh');
  const port = await listen(t,createTcpServer());
  const config = {host:'127.0.0.1',port,user:'demo',password:'test',timeoutMs:1500,remotePath:'/in'};
  for (const method of ['handshake','authenticate','openSftp']) {
    t.mock.method(SshConnection.prototype,method,async()=>{});
  }
  let scenario, reply, staged, data, operations;
  t.mock.method(SshConnection.prototype,'writeData',async bytes=>{
    const input = new Reader(bytes);
    assert.equal(input.uint(),bytes.length-4);
    const type = input.byte();
    operations.push(type);
    if(type===1) {
      reply=str(packet(2,u32(3)));
      return;
    }
    const id=u32(input.uint());
    let response=packet(101,id,u32(0));
    switch(type) {
      case 3:
        staged=input.text();
        assert.match(staged,/^\/in\/\.attendance-.*\.part$/);
        response=packet(102,id,str('handle'));
        break;
      case 6:
        if(scenario==='disconnect') throw Error('连接断开');
        assert.equal(input.text(),'handle');
        assert.equal(input.take(8).readBigUInt64BE(),BigInt(data.length));
        data=Buffer.concat([data,input.string()]);
        break;
      case 4: assert.equal(input.text(),'handle'); break;
      case 13:
        assert.equal(input.text(),staged);
        throw Error('清理失败');
      case 18:
        assert.equal(input.text(),staged);
        assert.equal(input.text(),'/in/demo.txt');
        break;
      case 17:
        assert.equal(input.text(),'/in/demo.txt');
        response=packet(105,id,u32(1),u32(0),u32(data.length+(scenario==='size'?1:0)));
        break;
      default: assert.fail('未知操作 '+type);
    }
    reply=str(response);
  });
  t.mock.method(SshConnection.prototype,'readData',async length=>{
    const result=reply.subarray(0,length);
    reply=reply.subarray(length);
    return result;
  });
  for(scenario of ['empty','chunked','size','disconnect']) {
    data=Buffer.alloc(0);
    operations=[];
    const bytes=Buffer.alloc(scenario==='empty'?0:60000,42);
    const {entries,log}=logger();
    const send=uploadSftp(config,'demo.txt',bytes,log,remote=>{
      assert.equal(remote,'/in/demo.txt');
      assert.deepEqual(operations,[1]);
    });
    if(scenario==='disconnect') {
      await assert.rejects(send,/连接断开/);
      assert.deepEqual(operations,[1,3,6,4,13]);
      assert(entries.some(e=>e.event==='sftp.cleanupFailed'));
    } else {
      if(scenario==='size') await assert.rejects(send,/大小不符/);
      else await send;
      assert.deepEqual(data,bytes);
      assert.deepEqual(operations,[1,3,...(bytes.length?[6,6,6]:[]),4,18,17]);
      assert.equal(entries.some(e=>e.event==='sftp.done'),scenario!=='size');
    }
  }
});

test('面板 SFTP 连接测试仅发 INIT 和 STAT，目录可访问即通过，普通文件拒绝',async t=>{
  const {testSftpConnection}=require('../lib/sftp');
  const {SshConnection,Reader,packet,str,u32}=require('../lib/ssh');
  const port=await listen(t,createTcpServer());
  const config={host:'127.0.0.1',port,user:'test',password:'demo',remotePath:'/incoming',timeoutMs:1000};
  for(const fn of ['handshake','authenticate','openSftp']) t.mock.method(SshConnection.prototype,fn,async()=>{});
  let type=0o040700,reply;
  const operations=[];
  t.mock.method(SshConnection.prototype,'writeData',async bytes=>{
    const input=new Reader(bytes);
    input.uint();
    const op=input.byte();
    operations.push(op);
    if(op===1) reply=str(packet(2,u32(3)));
    else {
      assert.equal(op,17);
      const id=input.uint();
      assert.equal(input.text(),'/incoming');
      reply=str(packet(105,u32(id),u32(4),u32(type)));
    }
  });
  t.mock.method(SshConnection.prototype,'readData',async length=>{
    const result=reply.subarray(0,length);
    reply=reply.subarray(length);
    return result;
  });
  await testSftpConnection(config,()=>{});
  type=0o100600;
  await assert.rejects(testSftpConnection(config,()=>{}),/不是目录/);
  assert.deepEqual(operations,[1,17,1,17]);
});
