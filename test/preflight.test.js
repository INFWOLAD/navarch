'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdtemp, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { readWorkbook } = require('../lib/xlsx');
const { datesFor } = require('../lib/export');

test('自定义 CLI 导出、零字节文件生成和上传流程', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'attendance-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const item of ['index.js', 'lib', 'template']) {
    await cp(join(__dirname, '..', item), join(directory, item), { recursive: true });
  }
  let name;
  const { start } = datesFor('2026-12-09');
  const server = createServer((_req, res) => {
    res.end(name ? `found=1\nrecords[0].CardName=${name}\nrecords[0].CreateTime=${start + 60}` : 'found=0');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const device = { host: '127.0.0.1', port: server.address().port, user: 'test' };
  const config = { filePath: 'out', attendance: { devices: [device, device], count: 10,
    timeoutMs: 1500, maxPages: 3, encoding: 'auto' } };
  const save = () => writeFile(join(directory, 'config.js'), 'module.exports=' + JSON.stringify(config));
  await save();
  const file = join(directory, 'out', 'result.txt');
  async function run(template, ...args) {
    const child = spawn(process.execPath, ['index.js', '--fileName', 'result.txt',
      '--oaMatch', join(__dirname, '../users/roster.xlsx'), '--date', '20261209',
      '--fileTemplate', template, ...args], { cwd: directory });
    let error = '';
    child.stderr.on('data', chunk => error += chunk);
    const [code] = await once(child, 'close');
    return { code, error };
  }
  const book = await readWorkbook(join(__dirname, '../users/roster.xlsx'));
  const [person, id, , card] = book.readColumns(0, 4)[1].values;
  name = person;
  const custom = { ...require('../template/attendance.json'), row: '${date}\t${timeSeconds}\t${attendanceCard}\t${employeeId}\t${name}' };
  await writeFile(join(directory, 'template', '自定义 A.json'), JSON.stringify(custom));
  for (const [template, expected] of [
    ['attendance', `${id}\t2026-12-09\t00:01\t示例\r\n`],
    ['自定义 A', `2026-12-09\t00:01:00\t${card}\t${id}\t${person}\r\n`],
  ]) {
    const result = await run(template);
    assert.equal(result.code, 0, result.error);
    assert.equal(new TextDecoder('gbk').decode(await readFile(file)), expected);
  }
  name = '';
  let notifications = 0;
  const robot = createServer((req, res) => {
    notifications++;
    req.resume();
    res.end('{"success":true}');
  });
  robot.listen(0, '127.0.0.1');
  await once(robot, 'listening');
  t.after(() => robot.close());
  config.webhook = {
    url: `http://127.0.0.1:${robot.address().port}/robot/send?access_token=test`,
    signingSecret: 'test', timeoutMs: 1500, sendOnSuccess: true, sendOnFailure: true,
  };
  await save();
  assert.equal((await run('attendance')).code, 0);
  assert.equal(notifications, 1);
  assert.equal((await run('attendance', '--silence')).code, 0);
  assert.equal(notifications, 1);
  assert.equal((await run('attendance', '--silence', '--upload')).code, 1);
  assert.equal(notifications, 2);
  config.webhook.sendOnFailure = false;
  await save();
  assert.equal((await run('attendance', '--silence', '--upload')).code, 1);
  assert.equal(notifications, 2);
  assert.equal((await readFile(file)).length, 0);
  // 测试配置刻意省略 SFTP，以确认零字节文件也会进入上传流程。
  assert.match((await run('attendance', '--upload')).error, /请配置 SFTP/);
  assert.equal((await readFile(file)).length, 0);
  assert.deepEqual(await readdir(join(directory, 'out')), ['result.txt']);
});

test('--check 逐项检查，单项失败后继续，政务钉钉只探测网关', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'attendance-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const item of ['index.js', 'lib', 'template', 'users']) {
    await cp(join(__dirname, '..', item), join(directory, item), { recursive: true });
  }
  const secret = 'SEC_test_secret';
  const token = 'demo_token';
  const pages = [];
  const messages = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.endsWith('/recordFinder.cgi')) {
      if (url.searchParams.get('channel') === '2') return res.writeHead(403).end();
      if (!req.headers.authorization) {
        return res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="fixture", nonce="test", qop="auth"' }).end();
      }
      pages.push(url.searchParams.get('count'));
      return res.end('found=1\nrecords[0].CardName=模拟\nrecords[0].CreateTime=100');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    messages.push({ url, body: JSON.parse(Buffer.concat(chunks)) });
    if (!url.search) return res.end('{"success":true,"errorCode":"NO_TOKEN"}');
    return res.end('{"success":true,"errorCode":null}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const device = { host: '127.0.0.1', port, user: 'tester', password: 'dummy-password' };
  await writeFile(join(directory, 'config.js'), 'module.exports=' + JSON.stringify({
    filePath: './output',
    attendance: {
      count: 100, maxPages: 5, timeoutMs: 1000, retryDelayMs: 0, encoding: 'auto',
      devices: [device, { ...device, channel: 2 }],
    },
    sftp: {},
    webhook: { url: `http://127.0.0.1:${port}/robot/send?access_token=${token}`, signingSecret: secret,
      timeoutMs: 1000, sendOnSuccess: false, sendOnFailure: true },
  }));
  async function run(...args) {
    const child = spawn(process.execPath, [join(directory, 'index.js'), ...args], { cwd: directory });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    const [code] = await once(child, 'close');
    return { code, output };
  }

  const result = await run('--check');
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /\[通过\] 考勤机 1/);
  assert.match(result.output, /\[失败\] 考勤机 2[\s\S]*403/);
  assert.match(result.output, /\[失败\] SFTP/);
  assert.match(result.output, /\[通过\] 政务钉钉[\s\S]*未验证投递/);
  assert.match(result.output, /6 项通过，2 项失败/);
  assert.deepEqual(pages, ['1']);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].url.search, '');
  assert.deepEqual(messages[0].body, {});
  assert.deepEqual(await readdir(join(directory, 'output')), []);

  const removedSwitch = await run('--check', '--send-test');
  assert.equal(removedSwitch.code, 1);
  assert.match(removedSwitch.output, /未知参数 --send-test/);
  for (const args of [['--check', '--upload'], ['--check=true']]) {
    assert.equal((await run(...args)).code, 1);
  }
  assert.equal(messages.length, 1);
  for (const file of await readdir(join(directory, 'logs'))) {
    const log = await readFile(join(directory, 'logs', file), 'utf8');
    assert.doesNotMatch(log, /demo_token|SEC_test_secret|dummy-password|file\.written/);
  }
});
