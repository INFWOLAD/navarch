#!/usr/bin/env node
'use strict';

const { appendFileSync, mkdirSync, openSync, closeSync } = require('node:fs');
const { mkdir, rename, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { selectDate, datesFor, formatFileName, loadRoster, formatRows } = require('./lib/export');
const { loadTemplate } = require('./lib/template');
const { pullAttendance } = require('./lib/device');
const { uploadSftp } = require('./lib/sftp');
const { notifyWebhook } = require('./lib/webhook');
const { runPreflight } = require('./lib/preflight');

const { name, version, banner } = require('./lib/navarch');
const required = ['fileName', 'oaMatch', 'date', 'fileTemplate'];
const switches = ['upload', 'check', 'silence'];
const help = `用法
  node index.js --version
  node index.js --fileName 'staff-daily-\${date}.txt' --oaMatch users/staff.xlsx --date -1 --fileTemplate staff-yesterday
  node index.js --check

四项参数必填。--date 支持 YYYYMMDD、-1、0。
--fileName 支持 \${date}、\${date+N} 和 \${date-N}，N 为整数天数。
--fileTemplate 可填 template 下的模板名或 JSON 路径。
--upload 可选。传入时上传 SFTP 并确认远端文件。
--silence 跳过成功通知，失败通知仍由 webhook.sendOnFailure 控制。
--check 独立检查考勤机、SFTP 和政务钉钉配置。
运行详情写入 logs/。`;

function parseArgs(args) {
  const values = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const [, option, inline] = /^--([a-zA-Z-]+)(?:=([\s\S]*))?$/.exec(args[i]) ?? [];
    if (!required.includes(option) && !switches.includes(option)) throw new Error('未知参数 ' + args[i]);
    if (Object.hasOwn(values, option)) throw new Error(`参数 --${option} 重复`);
    if (switches.includes(option)) {
      if (inline !== undefined) throw new Error(`--${option} 是开关，无需传值`);
      values[option] = true;
      continue;
    }
    const value = inline ?? args[++i];
    if (!value || (inline === undefined && value.startsWith('--'))) throw new Error(`参数 --${option} 缺少值`);
    values[option] = value;
  }
  if (values.check) {
    if (Object.keys(values).length !== 1) {
      throw new Error('--check 必须单独使用');
    }
    return values;
  }
  for (const option of required) {
    if (!values[option]) throw new Error(`缺少必填参数 --${option}`);
  }
  return values;
}

function createLogger() {
  const directory = path.join(__dirname, 'logs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filePath = path.join(directory, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.log`);
  const fd = openSync(filePath, 'ax', 0o600);
  process.once('exit', () => closeSync(fd));
  const write = (level, event, details = {}) => {
    const entry = { at: new Date().toISOString(), level, event, ...details };
    appendFileSync(fd, JSON.stringify(entry) + '\n');
  };
  return { filePath, write };
}

async function writeOutput(file, content) {
  const folder = path.dirname(file);
  await mkdir(folder, { recursive: true });
  const temporary = path.join(folder, '.attendance-' + randomUUID() + '.part');
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function main(hooks = {}, rawArgs = process.argv.slice(2)) {
  if (rawArgs.length === 1 && rawArgs[0] === '--version') {
    console.log(version);
    return;
  }
  if (rawArgs.length === 1 && rawArgs[0] === '--help') {
    console.log(name + ' v' + version + '\n' + help);
    return;
  }
  const config = require('./lib/settings').settings();
  if (require.main === module) console.log(banner({ mode: rawArgs.includes('--check') ? '配置预校验' : '考勤导出' }));
  const { filePath: logPath, write: log } = createLogger();
  const checkInvocation = rawArgs.some((argument) => /^--check(?:=|$)/.test(argument));
  const result = { uploadRequested: false, pulled: false, uploaded: false, stage: 'arguments' };
  try {
    hooks.started?.(path.basename(logPath));
    log('INFO', 'job.start', { node: process.version, cwd: process.cwd(), pid: process.pid });
    const args = parseArgs(rawArgs);
    if (args.check) {
      if (await runPreflight(config, log, loadTemplate)) process.exitCode = 1;
      console.log(`运行日志 ${logPath}`);
      return;
    }
    result.uploadRequested = args.upload === true;
    result.silence = args.silence === true;
    const date = selectDate(args.date);
    result.date = date;
    result.stage = 'template';
    const { file, template } = await loadTemplate(args.fileTemplate);
    const { start, end, fileDate } = datesFor(date, template.fileDateOffsetDays);
    const name = formatFileName(args.fileName, date, fileDate);
    if (!name.trim() || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name)) {
      throw new Error('--fileName 必须是单个有效文件名');
    }
    result.fileName = name;
    const output = path.resolve(__dirname, config.filePath, name);
    const rosterPath = path.resolve(args.oaMatch);
    log('INFO', 'job.inputs', { date, fileDate, start, end, rosterPath, template: file, output,
      encoding: template.encoding, lineEnding: template.lineEnding, uploadRequested: result.uploadRequested });

    result.stage = 'roster';
    const roster = await loadRoster(rosterPath, template, log);
    result.stage = 'attendance';
    const records = await pullAttendance(config.attendance, start, end, log);
    result.pulled = true;
    result.stage = 'export';
    const { bytes, recordCount } = formatRows(records, roster, template, date, log);
    hooks.heartbeat?.();
    await writeOutput(output, bytes);
    result.bytes = bytes.length;
    result.recordCount = recordCount;
    log('INFO', 'file.written', { output, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    if (result.uploadRequested) {
      result.stage = 'sftp';
      await uploadSftp(config.sftp, name, bytes, log, hooks.beforeUpload);
      result.uploaded = true;
    } else {
      log('INFO', 'sftp.skipped');
    }
    result.stage = 'done';
    result.status = 'success';
    hooks.done?.(result);
    log('INFO', 'job.done');
    console.log(`输出文件 ${output}\n运行日志 ${logPath}`);
  } catch (error) {
    try {
      hooks.failed?.(error);
    } catch (trackingError) {
      log('ERROR', 'job.trackingFailed', { message: trackingError.message });
    }
    result.status = 'failure';
    result.errorMessage = error.message;
    result.logFileName = path.basename(logPath);
    log('ERROR', 'job.failed', { stage: result.stage, message: error.message, code: error.code, stack: error.stack });
    console.error(`处理失败 ${error.message}\n运行日志 ${logPath}`);
    process.exitCode = 1;
  }
  if (!checkInvocation) await notifyWebhook(config.webhook, result, log);
}

module.exports = { main };
if (require.main === module) main().catch((error) => {
  console.error(`启动失败 ${error.message}`);
  process.exitCode = 1;
});
