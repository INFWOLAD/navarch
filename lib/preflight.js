'use strict';

const { datesFor, selectDate, loadRoster, encodeGbk } = require('./export');
const { resolve, join } = require('node:path');
const { mkdir, mkdtemp, rmdir } = require('node:fs/promises');
const { checkAttendanceDevice } = require('./device');
const { checkSftp } = require('./sftp');
const { checkWebhook } = require('./webhook');

async function runPreflight(config, log, loadTemplate) {
  const { start, end } = datesFor(selectDate('0'), 0);
  const devices = config.attendance?.devices;
  const checks = Array.isArray(devices) && devices.length
    ? devices.map((device, index) => ({
      label: `考勤机 ${index + 1}${device?.host ? ' ' + device.host : ''}`,
      summary: '读取接口响应正常',
      run: () => checkAttendanceDevice(device, config.attendance, start, end, log),
    }))
    : [{ label: '考勤机', run: () => { throw new Error('请配置至少一台考勤机'); } }];

  checks.push({
    label: 'SFTP',
    summary: '登录、远端写入、确认和清理成功',
    run: () => checkSftp(config.sftp, log),
  }, {
    label: '政务钉钉',
    summary: '地址与密钥配置已检查，网关可达，未验证投递',
    run: () => checkWebhook(config.webhook, log),
  });

  const base = resolve(__dirname, '..');
  checks.push({
    label: '本地输出目录',
    summary: '目录可写',
    async run() {
      const dir = resolve(base, config.filePath);
      await mkdir(dir, { recursive: true });
      await rmdir(await mkdtemp(join(dir, '.attendance-check-')));
    },
  }, {
    label: 'GBK 编码', summary: '编码正常',
    run: () => encodeGbk('示例'),
  });
  const { templateFiles, rosterFiles } = require('./catalog');
  const templates = templateFiles();
  const rosters = rosterFiles();
  if (!templates.length || !rosters.length) {
    checks.push({ label: '导出文件', run() { throw Error('请在 template 和 users 目录分别提供至少一份实际模板和名册'); } });
  }
  for (const name of templates) {
    checks.push({ label: name, summary: '模板有效', run: () => loadTemplate(join(base, 'template', name + '.json')) });
  }
  for (const file of rosters) {
    checks.push({
      label: file, summary: '名册有效',
      async run() {
        const { people } = await loadRoster(join(base, file), { row: '${employeeId}' }, log);
        const rows = [...people.values()].filter(person => !person.employeeId).map(person => person.row);
        if (rows.length) {
          log('WARN', 'roster.emptyEmployeeId', { file, rows });
          console.warn(`[提示] ${file} 第 ${rows.join('、')} 行工号为空，导出时将保留空值`);
        }
      },
    });
  }

  let failures = 0;
  for (const { label, summary, run } of checks) {
    log('INFO', 'check.start', { check: label });
    try {
      await run();
      log('INFO', 'check.passed', { check: label, summary });
      console.log(`[通过] ${label} ${summary}`);
    } catch (error) {
      failures++;
      log('ERROR', 'check.failed', { check: label, message: error.message,
        code: error.code ?? error.cause?.code, cause: error.cause?.message });
      console.error(`[失败] ${label} ${error.message}`);
    }
  }
  log('INFO', 'check.summary', { passed: checks.length - failures, failed: failures });
  console.log(`预校验结束，${checks.length - failures} 项通过，${failures} 项失败`);
  return failures;
}

module.exports = { runPreflight };
