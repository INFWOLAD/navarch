'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, cpSync, rmSync, writeFileSync, statSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { open, tasks, save, claim, argsFor, root } = require('../portal/schedule');
const { tracker } = require('../portal/runner');
const { createPanel } = require('../server');
const minute = 60000;
const due = Date.parse('2026-12-09T23:59:00+08:00');

function fixture(t, overrides={}) {
  const db = open(':memory:');
  t.after(()=>db.close());
  const task = {...tasks(db)[0], time:'23:59',enabled:true,upload:true,...overrides};
  save(db,task,due-minute);
  return {db,task};
}

test('兜底延迟和跨日日期，成功后修改时间也不二次领取', t=>{
  const { db, task } = fixture(t);
  assert.equal(claim(db,'fallback',due+minute).length,0);
  const [job] = claim(db,'fallback',due+2*minute);
  assert.equal(job.date,'2026-12-08');
  assert.deepEqual(argsFor(job), ['--fileName','staff-daily-${date}.txt','--oaMatch','users/staff.xlsx',
    '--date','20261208','--fileTemplate','staff-yesterday','--upload','--silence']);
  const hooks = tracker(db,job);
  hooks.beforeUpload('file');
  hooks.done({fileName:'file',uploaded:true,recordCount:0});
  assert.equal(claim(db,'primary',due+3*minute).length,0);
  save(db,{...task,time:'00:02'},due+3*minute);
  assert.equal(claim(db,'primary',due+3*minute).length,1); // 新的一天
  save(db,{...task,time:'00:03'},due+3*minute);
  assert.equal(claim(db,'fallback',due+4*minute).length,0);
});

test('失联重领后旧进程不能上传，写入中断后不会盲目重传', t=>{
  const { db } = fixture(t);
  const [first] = claim(db,'primary',due);
  const [second] = claim(db,'fallback',due+2*minute);
  assert.throws(()=>tracker(db,first).beforeUpload('old'),/所有权/);
  tracker(db,second).beforeUpload('new');
  db.exec("UPDATE runs SET updated=0");
  assert.equal(claim(db,'fallback',due+3*minute).length,0);
  assert.equal(db.prepare('SELECT state FROM runs').get().state,'unknown');
});

test('失败重试间隔和次数，窗口过期不补发', t=>{
  const { db } = fixture(t,{retries:1});
  const [job] = claim(db,'primary',due);
  tracker(db,job).failed(Error('断线'));
  db.prepare('UPDATE runs SET updated=?').run(due);
  assert.equal(claim(db,'primary',due+minute-1).length,0);
  const [retry] = claim(db,'primary',due+minute);
  tracker(db,retry).failed(Error('断线'));
  assert.equal(claim(db,'fallback',due+3*minute).length,0);
  assert.equal(claim(db,'primary',due+1471*minute).length,0);
  assert.deepEqual(db.prepare('SELECT state FROM runs ORDER BY due').all().map(r=>r.state),['failed','expired']);
});

test('禁用兜底、停用计划、无效名册和路径', t=>{
  const {db,task}=fixture(t,{fallback:false});
  assert.equal(claim(db,'fallback',due+2*minute).length,0);
  save(db,{...task,enabled:false},due+2*minute);
  assert.equal(claim(db,'primary',due+3*minute).length,0);
  for(const bad of [{oaMatch:'../a.xlsx'},{time:'24:00'},{fileName:'../file.txt'},{fileTemplate:'evil'},{window:0},{window:1441}]) {
    assert.throws(()=>save(db,{...task,...bad}));
  }
});

test('关闭兜底可缩短最大允许延迟，主调度仍受截止时间约束', t=>{
  const {db,task}=fixture(t,{fallback:false,delay:2,window:1});
  assert.equal(claim(db,'fallback',due).length,0);
  assert.equal(claim(db,'primary',due+minute).length,0);
  assert.equal(db.prepare('SELECT state FROM runs').get().state,'expired');
  assert.equal(claim(db,'primary',due+1440*minute).length,1);
  for (const window of [1,2]) {
    assert.throws(()=>save(db,{...task,fallback:true,window}),/最大允许延迟须大于兜底接管延迟/);
  }
  assert.doesNotThrow(()=>save(db,{...task,fallback:true,window:3}));
});

test('面板免令牌、读取与保存，不允许跨站请求',async t=>{
  const db=open(':memory:');
  const server=createPanel(db).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();db.close();});
  const url='http://127.0.0.1:'+server.address().port;
  assert.equal((await fetch(url+'/status')).status,200);
  const headers={'content-type':'application/json'};
  assert.equal((await fetch(url+'/status',{headers:{...headers,origin:'http://example.org'}})).status,403);
  const {tasks:list}=await (await fetch(url+'/status',{headers})).json();
  assert.equal(list.length,6);
  assert(list.every(t=>!t.enabled && !t.upload));
  const task={...list[0],time:'10:29'};
  assert.equal((await fetch(url+'/save',{method:'POST',headers,body:JSON.stringify({task})})).status,200);
  assert.equal(tasks(db)[0].time,'10:29:00');
  const stale=await fetch(url+'/save',{method:'POST',headers,body:JSON.stringify({task:{...task,time:'12:00'}})});
  assert.equal(stale.status,400);
  assert.match((await stale.json()).error,/已被修改/);
  assert.equal(tasks(db)[0].time,'10:29:00');
  const html=await (await fetch(url)).text();
  assert.doesNotThrow(()=>new Function(html.split('<script>')[1].split('</script>')[0]));
});

test('并发启动两个兜底进程，模拟两台设备，仅生成一份文件，重复检查跳过',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'attendance-schedule-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const item of ['portal','lib','index.js','fallback.js','template','users']) cpSync(join(root,item),join(dir,item),{recursive:true});
  let hits=0;
  const server=createServer((req,res)=>{hits++;res.end('found=0');}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const device={host:'127.0.0.1',port:server.address().port,user:'test'};
  writeFileSync(join(dir,'config.js'),'module.exports='+JSON.stringify({filePath:'out',
    attendance:{devices:[device,device],count:10,timeoutMs:1500,maxPages:3,encoding:'auto'}}));
  const db=open(join(dir,'data/scheduler.db'));
  t.after(()=>db.close());
  const now=Date.now();
  const time=new Date(now+8*3600000-3*minute).toISOString().slice(11,16);
  save(db,{...tasks(db)[0],enabled:true,time,fileName:'demo.txt'},now-5*minute);
  async function check(){
    const child=spawn(process.execPath,['fallback.js'],{cwd:dir});
    let errors='';
    child.stderr.on('data',chunk=>errors+=chunk);
    const [code]=await once(child,'close');
    assert.equal(code,0,errors);
  }
  await Promise.all([check(),check()]);
  await check();
  const rows=db.prepare('SELECT * FROM runs').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].state,'success');
  assert.equal(rows[0].attempts,1);
  assert.equal(hits,2);
  assert.equal(statSync(join(dir,'out/demo.txt')).size,0);
  assert.match(readFileSync(join(dir,'logs',rows[0].logfile),'utf8'),/job.done/);
});

test('主调度已领取时兜底跳过，同一任务当天改时间仍跳过，上传失败进入待核查', t=>{
  const clock = Date.parse('2026-12-09T09:00:00+08:00');
  const db = open(':memory:');
  t.after(()=>db.close());
  const task = {...tasks(db)[2],enabled:true,delay:0,upload:true};
  save(db,task,clock-minute);
  const [job] = claim(db,'primary',clock);
  assert.equal(claim(db,'fallback',clock).length,0);
  const hooks = tracker(db,job);
  hooks.beforeUpload('morning.txt');
  hooks.done({fileName:'morning.txt',uploaded:true,recordCount:1});
  save(db,{...task,time:'09:10'},clock+minute);
  assert.equal(claim(db,'fallback',clock+10*minute).length,0);
  const [tomorrow]=claim(db,'primary',clock+1450*minute);
  const next=tracker(db,tomorrow);
  next.beforeUpload('tomorrow.txt');
  next.failed(Error('远端确认超时'));
  assert.equal(claim(db,'fallback',clock+1455*minute).length,0);
  assert.equal(db.prepare('SELECT state FROM runs WHERE id=?').get(tomorrow.id).state,'unknown');
});

test('停用计划不会中断正在执行的任务，也不会重试本次失败', t=>{
  for (const outcome of ['done','failed','lost']) {
    const {db,task}=fixture(t);
    const [job]=claim(db,'primary',due);
    save(db,{...task,enabled:false},due+1000);
    const hooks=tracker(db,job);
    if (outcome==='done') {
      hooks.beforeUpload('result.txt');
      hooks.done({fileName:'result.txt',uploaded:true,recordCount:1});
    }
    if (outcome==='failed') hooks.failed(Error('断开'));
    assert.equal(claim(db,'fallback',due+3*minute).length,0);
    assert.equal(claim(db,'primary',due+4*minute).length,0);
    const row=db.prepare('SELECT state,attempts FROM runs').get();
    assert.equal(row.state,{done:'success',failed:'failed',lost:'cancelled'}[outcome]);
    assert.equal(row.attempts,1);
  }
});

test('未领取的任务改时间后按新配置执行，重复保存不取消待补跑', t=>{
  const now=Date.parse('2026-12-09T09:00:00+08:00');
  const db=open(':memory:');
  t.after(()=>db.close());
  const task={...tasks(db)[2],enabled:true};
  save(db,task,now-minute);
  assert.equal(claim(db,'fallback',now).length,0);
  save(db,task,now+1000);
  assert.equal(db.prepare('SELECT state FROM runs').get().state,'pending');
  save(db,{...task,time:'09:10',fileName:'new.txt'},now+minute);
  assert.equal(claim(db,'primary',now+2*minute).length,0);
  const [job]=claim(db,'primary',now+10*minute);
  assert.equal(job.task.fileName,'new.txt');
  assert.equal(claim(db,'fallback',now+11*minute).length,0);
});

test('手动执行和后台调度互不抢占，手动失败不自动重试', t=>{
  const {manualRun}=require('../portal/schedule');
  const {db,task}=fixture(t,{enabled:false});
  const id=manualRun(db,task,'20261208',due);
  assert.deepEqual(claim(db,'primary',due),[]);
  assert.deepEqual(claim(db,'fallback',due+2*minute),[]);
  const [job]=claim(db,'manual',due+2*minute,id);
  assert.equal(job.date,'2026-12-08');
  tracker(db,job).failed(Error('手动失败'));
  assert.equal(db.prepare('SELECT state FROM runs').get().state,'failed');
  assert.deepEqual(claim(db,'primary',due+3*minute),[]);
});

test('停用期间上传失联仍标为待核查，只触发一次告警', t=>{
  const {db,task}=fixture(t);
  const [job]=claim(db,'primary',due);
  tracker(db,job).beforeUpload('remote.txt');
  save(db,{...task,enabled:false},due+minute);
  db.prepare('UPDATE runs SET updated=?').run(due);
  const alerts=[];
  assert.deepEqual(claim(db,'primary',due+2*minute,null,alerts),[]);
  assert.deepEqual(claim(db,'fallback',due+3*minute,null,alerts),[]);
  assert.equal(alerts.length,1);
  assert.match(alerts[0].detail,/remote.txt/);
  assert.equal(db.prepare('SELECT state FROM runs').get().state,'unknown');
});

test('模拟双机，六项手动调度与独立 CLI 文件逐字节一致，模板和名册保持独立',async t=>{
  const {execFile}=require('node:child_process');
  const exec=require('node:util').promisify(execFile);
  const {readWorkbook}=require('../lib/xlsx');
  const dir=mkdtempSync(join(tmpdir(),'attendance-compare-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const item of ['portal','lib','index.js','template','users']) cpSync(join(root,item),join(dir,item),{recursive:true});
  const local=require(join(dir,'portal/schedule'));
  const {tick}=require(join(dir,'portal/runner'));
  const db=local.open();
  t.after(()=>db.close());
  let person;
  const start=Date.parse('2026-12-09T08:30:20+08:00')/1000;
  const server=createServer((req,res)=>{
    res.end('found=1\nrecords[0].CardName='+person+'\nrecords[0].CreateTime='+start);
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const device={host:'127.0.0.1',port:server.address().port,user:'test'};
  writeFileSync(join(dir,'config.js'),'module.exports='+JSON.stringify({filePath:'out',
    attendance:{devices:[device,device],count:10,timeoutMs:1500,maxPages:3,encoding:'auto'}}));
  for (const task of local.tasks(db)) {
    const book=await readWorkbook(join(dir,task.oaMatch));
    const excluded=new Set(task.oaMatch.includes('staff')?book.readColumns(1,1).map(r=>r.values[0]):[]);
    person=book.readColumns(0,4).find(r=>r.number>1 && r.values[0] && !excluded.has(r.values[0])).values[0];
    await exec(process.execPath,['index.js','--date','20261209','--oaMatch',task.oaMatch,
      '--fileTemplate',task.fileTemplate,'--fileName','reference.txt'],{cwd:dir});
    const id=local.manualRun(db,task,'20261209');
    assert.deepEqual(await tick(db,'manual',id),[true]);
    const expected=readFileSync(join(dir,'out/reference.txt'));
    assert(expected.length>0);
    const file=task.fileName.replace('${date}',task.date==='-1'?'2026-12-10':'2026-12-09');
    assert.deepEqual(readFileSync(join(dir,'out',file)),expected,task.id);
    assert.equal(db.prepare('SELECT state FROM runs WHERE id=?').get(id).state,'success');
  }
});

test('每日定时精确到秒，不提前、同秒不重领，跨日兜底按原定秒计算', t=>{
  const scheduled = due + 59000;
  const {db,task}=fixture(t,{time:'23:59:59'});
  for (const time of ['12:00:60','24:00:00','01:90:01','12:00:01.5','9:10:01']) {
    assert.throws(()=>save(db,{...task,time}),/HH:mm:ss/);
  }
  assert.deepEqual(claim(db,'primary',scheduled-1),[]);
  const [job]=claim(db,'primary',scheduled);
  assert.equal(job.task.time,'23:59:59');
  assert.equal(db.prepare('SELECT due FROM runs').get().due,scheduled);
  assert.deepEqual(claim(db,'primary',scheduled+100),[]);
  const second=fixture(t,{time:'23:59:59'});
  assert.deepEqual(claim(second.db,'fallback',scheduled+2*minute-1),[]);
  const [retry]=claim(second.db,'fallback',scheduled+2*minute);
  assert.equal(retry.date,'2026-12-08');
  assert.equal(second.db.prepare('SELECT due FROM runs').get().due,scheduled);
});

test('旧分钟计划展示秒数，原样保存不取消已排队的任务', t=>{
  const {db,task}=fixture(t);
  const previous={...task};
  delete previous.since;
  db.prepare('UPDATE tasks SET config=? WHERE id=?').run(JSON.stringify(previous),task.id);
  assert.deepEqual(claim(db,'fallback',due),[]);
  const normalized=tasks(db)[0];
  assert.equal(normalized.time,'23:59:00');
  save(db,normalized,due+1000,normalized.since);
  assert.equal(tasks(db)[0].since,normalized.since);
  assert.equal(claim(db,'primary',due+1000).length,1);
});

test('Navarch 启动信息使用北京时间，CLI 和面板共用版本', async t=>{
  const {name,version,banner}=require('../lib/navarch');
  const {url}=require('../portal/browser');
  const {execFileSync}=require('node:child_process');
  const cli=execFileSync(process.execPath,['index.js','--version'],{cwd:root,encoding:'utf8'}).trim();
  assert.equal(cli,version);
  const output=banner({mode:'管理面板',url,now:due+59000,color:false,columns:80});
  for (const part of [name,'v'+version,'2026-12-09 23:59:59',url,'███╗']) assert(output.includes(part));
  assert.doesNotMatch(output,/每秒检查一次|\x1b/);
  const compact=banner({mode:'管理面板',url,columns:48,color:false});
  assert(!compact.includes('███') && compact.includes(name) && compact.includes(url));
  assert.match(banner({mode:'管理面板',columns:80,color:true,depth:8}),/\x1b\[38;5;/);
  const db=open(':memory:');
  const server=createPanel(db).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();db.close();});
  const html=await (await fetch('http://127.0.0.1:'+server.address().port)).text();
  assert(html.includes('v'+version));
  assert(html.includes('Navarch'));
  assert.match(html,/name="time" type="time" step="1"/);
  assert.doesNotMatch(html,/启用前请停用|本机管理　\/　北京时间|\{\{version\}\}/);
});
