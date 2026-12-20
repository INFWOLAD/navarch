'use strict';

const { rosterFiles } = require('../lib/catalog');
const { join } = require('node:path');
const { loadRoster, selectDate, datesFor } = require('../lib/export');
const { pullAttendance } = require('../lib/device');
const { settings } = require('../lib/settings');

function parseTime(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value);
  if (!match) throw Error('请填写有效的北京时间');
  const [,year,month,day,hour,minute,second='00'] = match;
  const { start } = datesFor(selectDate(year+month+day));
  return start + Number(hour)*3600 + Number(minute)*60 + Number(second);
}

async function readPeople() {
  const people = [];
  for (const file of rosterFiles()) {
    const { people: list, excludes } = await loadRoster(join(__dirname,'..',file),
      {row:'${employeeId}'},()=>{});
    for (const person of list.values()) {
      people.push({ name:person.name.trim(), oa:person.employeeId.trim(), excluded:excludes.has(person.name) });
    }
  }
  return people;
}

async function queryAttendance({oa,from,to}, {rosters=readPeople, pull=pullAttendance, config=settings} = {}) {
  if (typeof oa !== 'string' || !oa.trim() || oa.length > 128) throw Error('请填写 OA 工号');
  const start = parseTime(from);
  const end = parseTime(to);
  if (start > end) throw Error('开始时间不能晚于结束时间');
  const people = await rosters();
  const matches = people.filter(p=>p.oa.toUpperCase() === oa.trim().toUpperCase());
  if (!matches.length) throw Error('名册中未找到该 OA 工号');
  const [person] = matches;
  if (matches.length !== 1 || people.some(p=>p!==person && p.name===person.name)) {
    throw Error('名册中存在同名或重复工号，无法唯一确定人员');
  }
  if (!person.name || person.excluded) throw Error('该人员不在可查询范围内');
  // 设备可能包含结束边界，按秒再次筛选。保留同分钟多次、不同设备的打卡。
  const rows = await pull(config().attendance,start,end+1,()=>{},true);
  const records = [];
  for (const row of rows) {
    const stamp = Number(row.CreateTime);
    if (row.CardName?.trim() !== person.name || !Number.isSafeInteger(stamp) || stamp < start || stamp > end) continue;
    records.push({timestamp:stamp*1000, device:row.deviceIndex});
  }
  records.sort((a,b)=>a.timestamp-b.timestamp);
  return { name:person.name, oa:person.oa, records };
}

module.exports = { queryAttendance, parseTime };
