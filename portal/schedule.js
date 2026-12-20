'use strict';

const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { selectDate, datesFor, formatFileName } = require('../lib/export');

const root = path.resolve(__dirname, '..');
const minute = 60000;
const day = 1440 * minute;
const presets = [
  ['staff-yesterday', '员工昨日', '00:10', 'staff-daily'],
  ['contractor-yesterday', '外协昨日', '00:15', 'contractor-daily'],
  ['staff-morning', '员工早间', '09:00', 'staff-morning'],
  ['contractor-morning', '外协早间', '09:05', 'contractor-morning'],
  ['staff-afternoon', '员工晚间', '18:00', 'staff-afternoon'],
  ['contractor-afternoon', '外协晚间', '18:05', 'contractor-afternoon'],
].map(([id, name, time, prefix]) => ({
  id, name, time: time + ':00', fileName: prefix + '-${date}.txt', fileTemplate: id,
  oaMatch: 'users/' + id.split('-')[0] + '.xlsx', date: id.endsWith('yesterday') ? '-1' : '0',
  enabled: false, upload: false, silence: true, fallback: true, delay: 2, window: 30, retries: 3,
}));

// 旧计划只有时、分。仅在读写时规范格式，保留历史执行记录和生效时间。
function normalizeTime(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)) {
    throw Error('每日执行时间应为 HH:mm:ss');
  }
  return value.length === 5 ? value + ':00' : value;
}

function parseTask(json) {
  const t = JSON.parse(json);
  t.time = normalizeTime(t.time);
  return t;
}

function rosterFiles(directory = path.join(root, 'users')) {
  try {
    return readdirSync(directory, { withFileTypes:true })
      .filter(entry => entry.isFile() && !/^(?:contractor\.)?template\.xlsx$/i.test(entry.name) && !/^(?:~\$|\.)/.test(entry.name) &&
        !/[\\:\x00-\x1f]/.test(entry.name) && /\.xlsx$/i.test(entry.name))
      .map(entry => 'users/' + entry.name)
      .sort((a,b)=>a.localeCompare(b,'zh-CN'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function validate(t, previousRoster) {
  normalizeTime(t.time);
  // 名册在部署后被移走时，仍允许原任务关停；启用和执行始终需要有效文件。
  const disabling = t.enabled === false && previousRoster && t.oaMatch === previousRoster;
  if (!disabling && !rosterFiles().includes(t.oaMatch)) throw Error('请在 users 目录选择有效的 XLSX 名册');
  if (!presets.some(p => p.id === t.fileTemplate)
    || !['0', '-1'].includes(t.date)
    || typeof t.name !== 'string' || !t.name.trim() || t.name.length > 60
    || ['enabled','upload','silence','fallback'].some(k => typeof t[k] !== 'boolean')
    || ![t.delay,t.window,t.retries].every(Number.isInteger) || t.delay < 0 || t.window < 1
    || t.window > 1440 || t.retries < 0 || t.retries > 3) throw Error('请检查任务参数，最大允许延迟应为 1 至 1440 分钟，重试次数应为 0 至 3 次');
  if (t.fallback && t.window <= t.delay) throw Error('最大允许延迟须大于兜底接管延迟');
  outputName(t.fileTemplate, t.fileName, '20261219');
}

function outputName(template, pattern, compactDate) {
  if (!presets.some(t=>t.id===template)) throw Error('请选择有效模板');
  if (typeof compactDate!=='string' || !/^\d{8}$/.test(compactDate)) throw Error('请选择考勤日期');
  const date = selectDate(compactDate);
  const {fileDateOffsetDays} = JSON.parse(readFileSync(path.join(root,'template',template+'.json'),'utf8'));
  if (!Number.isSafeInteger(fileDateOffsetDays) || Math.abs(fileDateOffsetDays)>366) throw Error('模板文件日期偏移无效');
  if (typeof pattern !== 'string' || !/^[\p{L}\d_$+{}. -]{1,150}\.txt$/iu.test(pattern)
    || pattern.startsWith('--')) throw Error('请输入有效的 TXT 文件名');
  const name = formatFileName(pattern,date,datesFor(date,fileDateOffsetDays).fileDate);
  if (/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name) || /[{}$]/.test(name)) throw Error('文件名无效');
  return name;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function open(file = path.join(root, 'data', 'scheduler.db')) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, config TEXT, since INTEGER);
    CREATE TABLE IF NOT EXISTS runs(
      id TEXT PRIMARY KEY, task TEXT, due INTEGER, config TEXT, date TEXT,
      state TEXT, owner TEXT, source TEXT, updated INTEGER, attempts INTEGER DEFAULT 0,
      detail TEXT DEFAULT '', logfile TEXT, manual INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS runs_state_due ON runs(state,due);
    CREATE INDEX IF NOT EXISTS runs_updated ON runs(updated);
    CREATE TABLE IF NOT EXISTS checks(source TEXT PRIMARY KEY, at INTEGER);`);
  transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM tasks LIMIT 1').get()) {
      const insert = db.prepare('INSERT INTO tasks VALUES(?,?,?)');
      for (const t of presets) insert.run(t.id, JSON.stringify(t), Date.now());
    }
  });
  return db;
}

function tasks(db) {
  return db.prepare('SELECT * FROM tasks ORDER BY rowid').all().map(r => ({ ...parseTask(r.config), since: r.since }));
}

function save(db, t, now = Date.now(), expectedSince) {
  return transaction(db, () => {
    const previous = t.id && db.prepare('SELECT config,since FROM tasks WHERE id=?').get(t.id);
    validate(t, previous && JSON.parse(previous.config).oaMatch);
    const config = Object.fromEntries(Object.keys(presets[0]).map(k => [k, t[k]]));
    config.time = normalizeTime(t.time);
    if (!t.id) config.id = randomUUID();
    else {
      if (!previous) throw Error('找不到任务');
      if (expectedSince !== undefined && expectedSince !== previous.since) {
        throw Error('任务已被修改，请关闭设置并刷新后重新编辑');
      }
      // 重复保存相同配置不能取消等待中的补跑。
      if (JSON.stringify(parseTask(previous.config)) === JSON.stringify(config)) return t.id;
    }
    db.prepare('INSERT INTO tasks VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config,since=excluded.since').run(config.id, JSON.stringify(config), now);
    db.prepare("UPDATE runs SET state='cancelled', updated=? WHERE task=? AND state IN ('pending','retry') AND manual=0")
      .run(now, config.id);
    return config.id;
  });
}

function insert(db, t, due, date, manual) {
  const id = manual ? randomUUID() : t.id + ':' + selectDate('0', due);
  // 从未领取的取消记录可由当天新计划替换，已有执行尝试的记录必须保留。
  db.prepare(`INSERT INTO runs(id,task,due,config,date,state,updated,manual)
    VALUES(?,?,?,?,?,'pending',?,?)
    ON CONFLICT(id) DO UPDATE SET due=excluded.due,config=excluded.config,date=excluded.date,
      state='pending',updated=excluded.updated,detail=''
    WHERE runs.state='cancelled' AND runs.attempts=0 AND runs.manual=0`).run(id, t.id, due, JSON.stringify(t), date, due, Number(manual));
  return id;
}

function manualRun(db, t, date, now = Date.now()) {
  validate(t);
  if (typeof date !== 'string' || !/^\d{8}$/.test(date)) throw Error('请选择考勤日期');
  return insert(db, { ...t, retries: 0 }, now, selectDate(date), true);
}

// 调度和领取在同一短事务内完成，网络操作全部在独立进程中进行。
function claim(db, source, now = Date.now(), manualId = null, alerts = []) {
  return transaction(db, () => {
    const plans = new Map();
    if (!manualId) {
      // 秒级扫描不需要每秒落盘心跳。兜底仍记录每次外部启动。
      db.prepare(`INSERT INTO checks VALUES(?,?) ON CONFLICT(source) DO UPDATE SET at=excluded.at
        WHERE excluded.source!='primary' OR excluded.at-checks.at>=10000 OR excluded.at<checks.at`).run(source, now);
      const today = datesFor(selectDate('0', now)).start * 1000;
      for (const t of tasks(db)) {
        if (!t.enabled) continue;
        plans.set(t.id, t);
        const [h,m,s] = t.time.split(':').map(Number);
        for (const base of [today - day, today]) {
          const due = base + (60*h + m)*minute + s*1000;
          if (due >= t.since && due <= now) insert(db, t, due, selectDate(t.date, due), false);
        }
      }
    }
    const jobs = [];
    const rows = db.prepare("SELECT * FROM runs WHERE state IN ('pending','running','uploading','retry') ORDER BY due").all();
    for (const r of rows) {
      if (manualId && r.id !== manualId) continue;
      const t = JSON.parse(r.config);
      const finish = (state, detail) => {
        db.prepare('UPDATE runs SET state=?,detail=?,updated=? WHERE id=?').run(state,detail,now,r.id);
        alerts.push({ name: t.name, date: r.date, detail, logFileName: r.logfile });
      };
      if (['running','uploading'].includes(r.state)) {
        if (now - r.updated < 2*minute) continue;
        if (r.state === 'uploading') {
          finish('unknown', '上传中断，需核查远端 ' + r.detail);
          continue;
        }
        if (r.attempts > t.retries) {
          finish('failed', '执行进程失联，已达重试上限');
          continue;
        }
      }
      if (now >= r.due + t.window*minute) {
        finish('expired', '已达到最大允许延迟');
        continue;
      }
      // 运行中的任务允许完成，但停用或修改计划后不再重试旧配置。
      if (!r.manual && plans.get(r.task)?.since !== t.since) {
        db.prepare("UPDATE runs SET state='cancelled',updated=? WHERE id=?").run(now,r.id);
        continue;
      }
      // 手动任务只能由原请求领取，避免后台扫描抢先运行。
      if (r.manual && !manualId) continue;
      if (source === 'fallback' && (!t.fallback || now < r.due + t.delay*minute)) continue;
      if (r.state === 'retry' && now - r.updated < minute) continue;
      const owner = randomUUID();
      db.prepare(`UPDATE runs SET owner=?,source=?,state='running',attempts=attempts+1,updated=?,detail='',logfile=NULL WHERE id=?`)
        .run(owner, source, now, r.id);
      jobs.push({ id: r.id, owner, task: t, date: r.date });
    }
    return jobs;
  });
}

function argsFor({task: t, date}) {
  validate(t);
  return ['--fileName', t.fileName, '--oaMatch', t.oaMatch, '--date', date.replaceAll('-', ''),
    '--fileTemplate', t.fileTemplate, ...(t.upload ? ['--upload'] : []), ...(t.silence ? ['--silence'] : [])];
}

module.exports = { root, open, tasks, save, claim, manualRun, argsFor, presets, outputName, rosterFiles };
