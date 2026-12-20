'use strict';

const { readWorkbook } = require('./xlsx');
const DAY = 24 * 60 * 60 * 1000;
const CHINA_OFFSET = 8 * 60 * 60 * 1000;

function isoDate(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function selectDate(value, now = Date.now()) {
  if (value === '0' || value === '-1') return isoDate(now + CHINA_OFFSET + Number(value) * DAY);
  if (!/^\d{8}$/.test(value)) throw new Error('--date 必须是 YYYYMMDD、-1 或 0');
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || isoDate(midnight) !== date || value.startsWith('0000')) {
    throw new Error('无效的考勤日期 ' + value);
  }
  return date;
}

function datesFor(dataDate, offset = 0) {
  const midnight = Date.parse(dataDate);
  return {
    start: (midnight - CHINA_OFFSET) / 1000,
    end: (midnight + DAY - CHINA_OFFSET) / 1000,
    fileDate: isoDate(midnight + offset * DAY),
  };
}

function formatFileName(pattern, date, fileDate) {
  return expand(pattern, {
    date: fileDate,
    dateCompact: fileDate.replaceAll('-', ''),
    dataDate: date,
    dataDateCompact: date.replaceAll('-', ''),
  }, (key) => {
    const offset = /^date([+-]\d+)$/.exec(key);
    if (!offset) return undefined;

    const shifted = new Date(Date.parse(fileDate) + Number(offset[1]) * DAY);
    const year = shifted.getUTCFullYear();
    if (!(year >= 1 && year <= 9999)) throw new Error('文件日期偏移超出有效范围 ' + key);
    return shifted.toISOString().slice(0, 10);
  });
}

function expand(pattern, values, resolveVariable) {
  return pattern.replace(/\$\{([^{}]+)\}/g, (_, key) => {
    const value = Object.hasOwn(values, key) ? values[key] : resolveVariable?.(key);
    if (value === undefined) throw new Error('未知模板变量 ' + key);
    return value;
  });
}

function sheetIndex(workbook, selector) {
  const index = typeof selector === 'number' ? selector - 1 : workbook.sheets.indexOf(selector);
  if (!Number.isInteger(index) || !workbook.sheets[index]) throw new Error('找不到人员工作表 ' + selector);
  return index;
}

const rosterFields = { name: '姓名', employeeId: '工号', projectGroup: '项目组', attendanceCard: '考勤IC卡' };

function templateFields(row) {
  const fields = new Set(['name']);
  expand(row, { date: '', dateCompact: '', time: '', timeSeconds: '' }, (key) => {
    if (!Object.hasOwn(rosterFields, key)) return undefined;
    fields.add(key);
    return '';
  });
  return [...fields];
}

function validatePerson(person, fields) {
  for (const key of fields) {
    const value = person[key] ?? '';
    if ((!value.trim() && key !== 'projectGroup' && key !== 'employeeId') || /[\t\r\n]/.test(value)) {
      throw new Error(`人员表第 ${person.row} 行的${rosterFields[key]}为空或含制表符、换行`);
    }
  }
}

async function loadRoster(path, template, log) {
  const workbook = await readWorkbook(path);
  const { roster, matchSheet, excludeSheet } = template;
  // 保留旧三表合并名册的默认选择，独立名册按第一张表取人。
  const fallback = workbook.sheets.length >= 3 && roster === 'contractor' ? 3 : 1;
  const rosterIndex = sheetIndex(workbook, matchSheet ?? fallback);
  const branch = excludeSheet === undefined && rosterIndex === 0 && workbook.sheets.length > 1
    ? 2 : excludeSheet;
  const excludes = new Set();
  if (branch !== undefined && branch !== null) {
    const excludeIndex = sheetIndex(workbook, branch);
    if (excludeIndex === rosterIndex) throw new Error('人员表和排除表不能指向同一张工作表');
    for (const { values: [name] } of workbook.readColumns(excludeIndex, 1)) {
      if (name) excludes.add(name);
    }
  }
  const people = new Map();
  const headers = Object.values(rosterFields);
  const fields = templateFields(template.row);
  const ids = new Map();
  const rows = workbook.readColumns(rosterIndex, headers.length);
  const header = rows.find(({ number }) => number === 1);
  if (!headers.every((label, index) => header?.values[index]?.replace(/\s/g, '').toUpperCase() === label)) {
    throw new Error('人员表第 1 行的 A 到 D 列必须依次为：姓名、工号、项目组、考勤IC卡');
  }
  for (const { number, values: [name, employeeId, projectGroup, attendanceCard] } of rows) {
    if (number === 1 || ![name, employeeId, projectGroup, attendanceCard].some(v => v.trim())) continue;
    const person = { name, employeeId: employeeId.trim() ? employeeId : '', projectGroup, attendanceCard, row: number };
    if (!excludes.has(name)) validatePerson(person, fields);
    if (people.has(name)) {
      const first = people.get(name);
      if (fields.some(key => first[key] !== person[key])) {
        throw new Error(`人员表第 ${first.row}、${number} 行重名且导出字段冲突`);
      }
      log('WARN', 'roster.duplicate', { row: number, firstRow: people.get(name).row });
    } else {
      if (person.employeeId && ids.has(employeeId)) {
        throw new Error(`人员表第 ${ids.get(employeeId)}、${number} 行工号重复`);
      }
      if (person.employeeId) ids.set(employeeId, number);
      people.set(name, person);
    }
  }
  if (!people.size) throw new Error('人员表没有有效人员');
  log('INFO', 'roster.loaded', { path, sheets: workbook.sheets.length, matchSheet: rosterIndex + 1, people: people.size, excluded: excludes.size });
  return { people, excludes };
}

let gbkCodes;
function buildGbkCodes() {
  // TextDecoder 提供 ICU 的 GBK 解码表。逆向构造双字节映射，避免调用外部转码器。
  const decoder = new TextDecoder('gbk', { fatal: true });
  const codes = new Map();
  const pair = Buffer.alloc(2);
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    pair[0] = lead;
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue;
      pair[1] = trail;
      try {
        const char = decoder.decode(pair);
        if (!codes.has(char)) codes.set(char, lead * 256 + trail);
      } catch {
        // 跳过未分配的双字节序列。
      }
    }
  }
  codes.set('€', 0x80);
  return codes;
}

function encodeGbk(text) {
  const codes = gbkCodes ??= buildGbkCodes();
  const bytes = Buffer.allocUnsafe(text.length * 2);
  let offset = 0;
  for (const char of text) {
    const code = char.codePointAt(0) < 0x80 ? char.codePointAt(0) : codes.get(char);
    if (code === undefined) {
      throw new Error(`GBK 无法编码 U+${char.codePointAt(0).toString(16).toUpperCase()}，字符位置 ${offset}（字节）`);
    }
    if (code > 0xff) bytes[offset++] = code >> 8;
    bytes[offset++] = code & 0xff;
  }
  return bytes.subarray(0, offset);
}

function formatRows(rows, roster, template, date, log) {
  const lines = [];
  const stats = { invalidTime: 0, outOfRange: 0, branch: 0, unmatched: 0, duplicateMinute: 0, written: 0 };
  const { start, end } = datesFor(date);
  const fields = templateFields(template.row);
  const seen = new Map();
  const dateCompact = date.replaceAll('-', '');
  // 按原始秒数稳定排序后再按分钟去重，日志仍使用合并前后可追溯的原始序号。
  const ordered = rows.map((row, index) => ({ row, index, stamp: Number(row.CreateTime) }));
  ordered.sort((a, b) => (a.stamp || 0) - (b.stamp || 0));
  for (const { index, row, stamp } of ordered) {
    const name = (row.CardName ?? '').trim();
    let reason;
    if (!/^\d+$/.test(row.CreateTime?.trim() ?? '') || !stamp || !Number.isSafeInteger(stamp) ||
      Math.abs(stamp * 1000 + CHINA_OFFSET) > 8.64e15) reason = 'invalidTime';
    else if (stamp < start || stamp >= end) reason = 'outOfRange';
    else if (roster.excludes.has(name)) reason = 'branch';
    else if (!name || !roster.people.has(name)) reason = 'unmatched';
    const time = reason ? null : new Date(stamp * 1000 + CHINA_OFFSET).toISOString().slice(11, 16);
    if (!reason && seen.get(name)?.has(time)) reason = 'duplicateMinute';
    if (reason) {
      stats[reason]++;
      log(reason === 'unmatched' && template.roster === 'staff' || reason === 'invalidTime' ? 'WARN' : 'DEBUG',
        'row.skipped', { record: index + 1, name, timestamp: row.CreateTime, reason });
      continue;
    }

    if (!seen.has(name)) seen.set(name, new Set());
    seen.get(name).add(time);
    const person = roster.people.get(name);
    const { employeeId, projectGroup, attendanceCard } = person;
    validatePerson({ ...person, name }, fields);
    const line = expand(template.row, {
      date, dateCompact, time, timeSeconds: time + ':00', name,
      employeeId, projectGroup, attendanceCard,
    });
    lines.push(line);
    stats.written++;
    log('DEBUG', 'row.written', { record: index + 1, rosterRow: person.row, name, time });
  }
  log('INFO', 'rows.summary', { date, input: rows.length, ...stats });
  const eol = template.lineEnding === 'CRLF' ? '\r\n' : '\n';
  const output = lines.length ? lines.join(eol) + eol : '';
  const bytes = template.encoding === 'gbk' && output ? encodeGbk(output) : Buffer.from(output, 'utf8');
  return { bytes, recordCount: stats.written };
}

module.exports = { selectDate, datesFor, formatFileName, expand, loadRoster, formatRows, templateFields, encodeGbk };
