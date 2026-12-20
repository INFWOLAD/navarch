'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { datesFor, formatRows, formatFileName, loadRoster } = require('../lib/export');
const { join } = require('node:path');
const date = '2026-12-31';
const { start, end } = datesFor(date);
const name = 'Tester';
const person = { employeeId: '00123', attendanceCard: '00078', projectGroup: 'A\nB', row: 2 };
const roster = { people: new Map([[name, person]]), excludes: new Set() };
const log = () => {};
const punch = stamp => ({ CardName: name, CreateTime: String(stamp) });

for (const kind of ['staff', 'contractor']) {
  for (const period of ['morning', 'afternoon', 'yesterday']) {
    const template = require('../template/' + kind + '-' + period + '.json');
    test(kind + '-' + period + ' 日期边界、分钟去重、GBK 和 CRLF', () => {
      const rows = [end - 1, start + 50, start - 1, end, start].map(punch);
      const result = formatRows(rows, roster, template, date, log);
      const expected = ['00:00', '23:59'].map(time => {
        const prefix = kind === 'staff' && period === 'yesterday'
          ? date + '\t' + time + ':00\t00078\t00123\tTester\t'
          : '00123\t' + date + '\t' + time + '\t';
        return Buffer.concat([Buffer.from(prefix), Buffer.from('cabec0fd0d0a', 'hex')]);
      });
      assert.equal(result.recordCount, 2);
      assert.deepEqual(result.bytes, Buffer.concat(expected));
      const { fileDate } = datesFor(date, template.fileDateOffsetDays);
      assert.equal(fileDate, period === 'yesterday' ? '2027-01-01' : date);
      assert.equal(formatFileName('${date+1}-${date-1}', date, fileDate),
        period === 'yesterday' ? '2027-01-02-2026-12-31' : '2027-01-01-2026-12-30');
    });
  }
}

test('跨设备按秒排序，同秒稳定，同人同分钟保留最早一次', () => {
  const people = new Map(['A', 'B', 'C'].map(name => [name, { ...person, employeeId: name }]));
  const rows = [['A', 59], ['C', 30], ['B', 30], ['A', 10]]
    .map(([CardName, delta]) => ({ CardName, CreateTime: String(start + delta) }));
  const result = formatRows(rows, { ...roster, people }, { row: '${name}', lineEnding: 'CRLF' }, date, log);
  assert.equal(result.bytes.toString(), 'A\r\nC\r\nB\r\n');
});

test('空工号照常导出，缺少必需卡号时中止，外协允许无卡', () => {
  const run = (kind, fields) => formatRows([punch(start)], {
    ...roster, people: new Map([[name, { ...person, ...fields }]]),
  }, require('../template/' + kind + '-yesterday.json'), date, log);
  const decode = result => new TextDecoder('gbk').decode(result.bytes);
  assert.equal(decode(run('contractor', { employeeId: '' })), '\t2026-12-31\t00:00\t示例\r\n');
  assert.equal(decode(run('staff', { employeeId: '' })), '2026-12-31\t00:00:00\t00078\t\tTester\t示例\r\n');
  assert.throws(() => run('staff', { attendanceCard: '' }), /考勤IC卡/);
  assert.equal(run('contractor', { attendanceCard: '' }).recordCount, 1);
});

test('交叉使用早间模板时，人员和排除名单取自传入的名册', async () => {
  for (const kind of ['staff', 'contractor']) {
    const file = join(__dirname, '../users', kind + '.xlsx');
    const other = kind === 'staff' ? 'contractor' : 'staff';
    const normal = await loadRoster(file, require('../template/' + kind + '-morning.json'), log);
    const cross = await loadRoster(file, require('../template/' + other + '-morning.json'), log);
    assert.deepEqual(cross, normal);
  }
});
