'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, cpSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { connections } = require('../portal/connections');
const { open, outputName } = require('../portal/schedule');
const { createPanel } = require('../server');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'attendance-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'config.local.json');
  const defaults = {
    filePath:'out',
    sftp:{host:'files.example',port:22,user:'test',password:'file-pass',remotePath:'/in',timeoutMs:3000,knownHostsPath:'private'},
    attendance:{encoding:'auto',timeoutMs:5000,count:10,maxPages:20,devices:[1,2].map(i=>({
      host:'dev'+i,user:'worker',port:80,password:'dev-pass-'+i,recordName:'custom'+i,channel:null,
    }))},
    webhook:{url:'https://example.org/robot/send?access_token=my-token',signingSecret:'robot-secret',timeoutMs:1000,sendOnFailure:true},
  };
  const store=connections(path,defaults);
  return {dir,path,store,defaults};
}

test('三类配置按组覆盖，重新读取、隐藏凭据及恢复默认配置', t=>{
  const {dir,path,store,defaults}=fixture(t);
  const initial=store.view();
  assert.doesNotMatch(JSON.stringify(initial),/file-pass|dev-pass|robot-secret|my-token|access_token/);
  const next=store.save({revision:initial.revision,group:'sftp',value:{...initial.sftp,remotePath:'/new',password:''}});
  assert.throws(()=>store.save({revision:initial.revision,group:'sftp',value:initial.sftp}),/已经变化/);
  const final=store.save({revision:next.revision,group:'webhook',value:{...next.webhook,sendOnSuccess:true}});
  assert.equal(final.webhook.sendOnSuccess,true);
  const saved=JSON.parse(readFileSync(path));
  assert.equal(saved.sftp.password,'file-pass');
  assert.equal(saved.sftp.knownHostsPath,'private');
  assert.equal(saved.webhook.url,defaults.webhook.url);
  assert.equal(saved.webhook.signingSecret,'robot-secret');
  assert.equal(saved.attendance,undefined);
  assert.deepEqual(readdirSync(dir),['config.local.json']);
  writeFileSync(join(dir,'config.js'),'module.exports='+JSON.stringify(defaults));
  cpSync(join(__dirname,'../lib/settings.js'),join(dir,'lib/settings.js'));
  const {settings}=require(join(dir,'lib/settings'));
  assert.equal(settings().sftp.remotePath,'/new');
  assert.equal(settings().attendance.devices.length,2);
  store.save({revision:final.revision,group:'sftp',reset:true});
  assert.equal(settings().sftp.remotePath,'/in');
  assert.equal(settings().webhook.sendOnSuccess,true);
  writeFileSync(path,'invalid');
  assert.throws(()=>settings(),/config.local.json/);
});

test('设备增删、重排按原设备保留口令，改主机不可沿用凭据', t=>{
  const {store,path}=fixture(t);
  const {attendance,revision}=store.view();
  const value=structuredClone(attendance);
  const save=()=>store.save({group:'attendance',value,revision});
  value.devices=[];
  assert.throws(save,/至少保留/);
  value.devices=[{...attendance.devices[1],host:'other'}];
  assert.throws(save,/重新填写密码/);
  value.devices=[attendance.devices[1],{index:null,host:'new',protocol:'https',port:443,user:'test',password:'added'}];
  const result=save();
  assert.doesNotMatch(JSON.stringify(result),/dev-pass|added/);
  const saved=JSON.parse(readFileSync(path)).attendance.devices;
  assert.equal(saved[0].password,'dev-pass-2');
  assert.equal(saved[0].recordName,'custom2');
  assert.equal(saved[1].password,'added');
  assert.equal(saved[1].protocol,'https');
});

test('拒绝无效配置，保持磁盘原状', t=>{
  const {dir,store}=fixture(t);
  const initial=store.view();
  for (const [group,bad] of [
    ['sftp',{host:'evil.example'}],['sftp',{port:65536}],['sftp',{hostKeySha256:'short'}],
    ['attendance',{encoding:'bad-codec'}],['attendance',{retryDelayMs:-1}],
    ['webhook',{url:'https://example.org/send?access_token=changed'}],
    ['webhook',{url:'http://example.org/send?access_token=123',signingSecret:'new'}],
    ['webhook',{sendOnFailure:'true'}],['other',{}],
  ]) assert.throws(()=>store.save({group,revision:initial.revision,value:{...initial[group],...bad}}));
  assert.deepEqual(readdirSync(dir),[]);
});

test('文件预览支持昨日、日期加减、闰年、跨年以及非法模板拦截',()=>{
  assert.equal(outputName('staff-yesterday','staff-daily-${date}.txt','20261209'),'staff-daily-2026-12-10.txt');
  assert.equal(outputName('contractor-yesterday','${date-1}-${date+1}-${dataDateCompact}.txt','20261231'),'2026-12-31-2027-01-02-20261231.txt');
  assert.equal(outputName('staff-morning','${date+1}.txt','20240228'),'2024-02-29.txt');
  assert.throws(()=>outputName('../config','demo.txt','20261209'));
  assert.throws(()=>outputName('contractor-morning','${fake}.txt','20261209'));
  assert.throws(()=>outputName('contractor-morning','demo.txt','20260229'));
});

test('面板接口免令牌且拦截跨站表单，配置读写不泄露口令，组件库样式随服务加载',async t=>{
  const {store}=fixture(t);
  const db=open(':memory:');
  const server=createPanel(db,store).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();db.close();});
  const url='http://127.0.0.1:'+server.address().port;
  const headers={'content-type':'application/json'};
  assert.equal((await fetch(url+'/connections')).status,200);
  assert.equal((await fetch(url+'/connections',{method:'POST',body:'{}'})).status,403);
  const css=await fetch(url+'/basecoat.css');
  assert.match(css.headers.get('content-type'),/text\/css/);
  const home=await fetch(url);
  assert.match(home.headers.get('content-security-policy'),/style-src 'self'/);
  const state=await (await fetch(url+'/connections',{headers})).json();
  const post=async(path,payload)=>fetch(url+path,{method:'POST',headers,body:JSON.stringify(payload)});
  const saved=await post('/connections',{group:'sftp',revision:state.revision,value:{...state.sftp,password:'new-password'}});
  assert.equal(saved.status,200);
  assert.doesNotMatch(await saved.text(),/new-password|dev-pass|robot-secret|my-token/);
  const result=await post('/preview',{task:{fileTemplate:'contractor-afternoon',fileName:'a-${date}.txt'},date:'20261231'});
  assert.deepEqual(await result.json(),{name:'a-2026-12-31.txt'});
});
