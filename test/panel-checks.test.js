'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { validateFile, probe } = require('../portal/checks');
const { connections } = require('../portal/connections');
const { rosterFiles, open, claim } = require('../portal/schedule');
const { createPanel } = require('../server');

function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'navarch-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('名册目录自动发现实际 XLSX，排除临时文件、隐藏文件、子目录和跨目录请求',async t=>{
  const dir=temp(t);
  for(const file of ['项目组 A.XLSX','~$临时.xlsx','.备份.xlsx','名单.xls']) writeFileSync(join(dir,file),'');
  mkdirSync(join(dir,'sub.xlsx'));
  assert.deepEqual(rosterFiles(dir),['users/项目组 A.XLSX']);
  const payload={kind:'roster',fileTemplate:'attendance',oaMatch:'../users/roster.xlsx'};
  await assert.rejects(validateFile(payload),/有效的 XLSX/);
  await assert.rejects(validateFile({...payload,kind:'template',fileTemplate:'../config'}),/有效模板/);
  const result=await validateFile({...payload,kind:'template'});
  assert.match(result.message,/GBK.*CRLF/);
  assert((await validateFile({...payload,oaMatch:'users/roster.xlsx'})).ok);
  await assert.rejects(validateFile({...payload,oaMatch:'users/template.xlsx'}),/有效的 XLSX/);
});

test('主调度实时心跳与兜底独立，连接测试读取未保存的设备设置并逐台反馈',async t=>{
  const device=createServer((req,res)=>{
    const args=new URL(req.url,'http://localhost').searchParams;
    if(args.get('channel')==='2') return res.writeHead(403).end();
    res.end('found=0');
  }).listen(0,'127.0.0.1');
  await once(device,'listening');
  t.after(()=>device.close());
  const file=join(temp(t),'config.local.json');
  const db=open(':memory:');
  const store=connections(file,{attendance:{count:10,maxPages:3,timeoutMs:1000,retryDelayMs:0,devices:[]}});
  const app=createPanel(db,store).listen(0,'127.0.0.1');
  await once(app,'listening');
  t.after(()=>{app.close();db.close();});
  const url='http://127.0.0.1:'+app.address().port;
  const health=async()=>Object.fromEntries((await (await fetch(url+'/health')).json()).map(row=>[row.source,row.at]));
  const base=Date.now();
  claim(db,'primary',base);
  app.recordScan(base+1000);
  assert.deepEqual(await health(),{primary:base+1000});
  claim(db,'fallback',base+1500);
  app.recordScan(base+2000);
  assert.deepEqual(await health(),{primary:base+2000,fallback:base+1500});
  assert.equal(db.prepare("SELECT at FROM checks WHERE source='primary'").get().at,base);
  const {attendance,revision}=store.view();
  attendance.devices=[1,2].map(channel=>({index:null,channel,host:'127.0.0.1',port:device.address().port,user:'demo'}));
  const response=await fetch(url+'/probe',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({group:'attendance',revision,value:attendance})});
  const {ok,message}=await response.json();
  assert.equal(ok,false);
  assert.match(message,/考勤机 1 · 读取成功/);
  assert.match(message,/考勤机 2 · 失败.*403/);
  assert.equal(existsSync(file),false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get().n,0);
});

test('SFTP 和 Webhook 探测沿用凭据，拒绝向新主机转移密码，不保存草稿',async t=>{
  const file=join(temp(t),'config.local.json');
  const store=connections(file,{sftp:{host:'files.example',port:22,user:'demo',password:'test-secret',timeoutMs:1000,remotePath:'/in'},
    webhook:{url:'https://example.org/send?access_token=test',signingSecret:'test-secret',timeoutMs:1000}});
  const {revision,sftp,webhook}=store.view();
  const draft=store.draft({group:'sftp',revision,value:sftp});
  const result=await probe('sftp',draft,{testSftpConnection:async cfg=>assert.equal(cfg.password,'test-secret')});
  assert.match(result.message,/未测试写入/);
  assert.throws(()=>store.draft({group:'sftp',revision,value:{...sftp,host:'new.example'}}),/重新填写/);
  const check=await probe('webhook',store.draft({group:'webhook',revision,value:webhook}),{
    checkWebhook:async cfg=>assert.equal(cfg.signingSecret,'test-secret')
  });
  assert.match(check.message,/未发送群消息/);
  assert.equal(existsSync(file),false);
});

test('已保存的名册被移走时仍能关停任务，但不能重新开启或执行',()=>{
  const {tasks,save,manualRun}=require('../portal/schedule');
  const db=open(':memory:');
  try {
    const task={...tasks(db)[0],enabled:true,oaMatch:'users/removed-file.xlsx'};
    delete task.since;
    db.prepare('UPDATE tasks SET config=? WHERE id=?').run(JSON.stringify(task),task.id);
    const paused={...task,enabled:false};
    save(db,paused);
    assert.equal(tasks(db)[0].enabled,false);
    assert.throws(()=>save(db,task),/有效的 XLSX/);
    assert.throws(()=>manualRun(db,paused,'20261220'),/有效的 XLSX/);
  } finally { db.close(); }
});

test('只放样板时没有可选文件，自定义名册和格式按各自目录动态发现', t => {
  const { templateFiles } = require('../lib/catalog');
  const dir = temp(t);
  for (const name of ['template.xlsx','template.json','old.template.json','old.template.xlsx','.hidden.json','~$temp.xlsx']) {
    writeFileSync(join(dir, name), '');
  }
  assert.deepEqual(templateFiles(dir), []);
  assert.deepEqual(rosterFiles(dir), []);
  for (const name of ['A.xlsx','B.xlsx','C.xlsx','报表 A.json','报表 B.json']) {
    writeFileSync(join(dir, name), '');
  }
  assert.deepEqual(templateFiles(dir), ['报表 A', '报表 B']);
  assert.deepEqual(rosterFiles(dir), ['users/A.xlsx','users/B.xlsx','users/C.xlsx']);
});

test('模板移走后可停用原任务，但不能继续手动执行或启用', t => {
  const { tasks, save, manualRun } = require('../portal/schedule');
  const db = open(':memory:');
  t.after(() => db.close());
  const task = { ...tasks(db)[0], enabled:true, fileTemplate:'removed' };
  delete task.since;
  db.prepare('UPDATE tasks SET config=? WHERE id=?').run(JSON.stringify(task), task.id);
  save(db, { ...task, enabled:false });
  assert.equal(tasks(db)[0].enabled, false);
  assert.throws(() => save(db, task));
  assert.throws(() => manualRun(db, task, '20261220'));
});
