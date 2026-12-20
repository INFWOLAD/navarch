'use strict';

const { join } = require('node:path');
const { root, templateFiles, rosterFiles } = require('./schedule');
const { loadTemplate } = require('../lib/template');
const { loadRoster, datesFor, selectDate } = require('../lib/export');
const { checkAttendanceDevice } = require('../lib/device');
const { checkWebhook } = require('../lib/webhook');
const { testSftpConnection } = require('../lib/sftp');

const log = () => {};

async function validateFile({kind,fileTemplate,oaMatch}) {
  if (!templateFiles().includes(fileTemplate)) throw Error('请选择有效模板');
  const { template } = await loadTemplate(join(root,'template',fileTemplate+'.json'));
  if (kind==='template') {
    return {ok:true,message:`模板有效 · ${template.encoding.toUpperCase()} · ${template.lineEnding} · 日期偏移 ${template.fileDateOffsetDays} 天`};
  }
  if (kind!=='roster' || !rosterFiles().includes(oaMatch)) throw Error('请在 users 目录选择有效的 XLSX 名册');
  const {people,excludes} = await loadRoster(join(root,oaMatch),template,log);
  const missing = [...people.values()].filter(p=>!p.employeeId).map(p=>p.row);
  const warning = missing.length ? `；第 ${missing.join('、')} 行工号为空，导出时保留空值` : '';
  return {ok:true,message:`名册符合当前模板要求 · ${people.size} 人 · 排除名单 ${excludes.size} 人${warning}`};
}

async function probe(group, value, drivers={checkAttendanceDevice,testSftpConnection,checkWebhook}) {
  if (group==='attendance') {
    const {start,end} = datesFor(selectDate('0'));
    const results = await Promise.allSettled(value.devices.map(d=>drivers.checkAttendanceDevice(d,value,start,end,log)));
    const message = results.map((r,i)=>'考勤机 '+(i+1)+' · '+(r.status==='fulfilled'?'读取成功':'失败，'+r.reason.message)).join('\n');
    return {ok:results.every(r=>r.status==='fulfilled'),message};
  }
  if (group==='sftp') {
    await drivers.testSftpConnection(value,log);
    return {ok:true,message:'SFTP 登录成功，远端路径可访问。未测试写入权限。'};
  }
  if (group==='webhook') {
    await drivers.checkWebhook(value,log);
    return {ok:true,message:'政务钉钉网关可达。未发送群消息，未验证令牌或签名能否投递。'};
  }
  throw Error('未知配置项');
}

module.exports = { validateFile, probe };
