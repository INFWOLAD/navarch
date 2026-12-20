'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createServer } = require('node:http');
const { openPanel, url } = require('../portal/browser');
const { queryAttendance, parseTime } = require('../portal/query');
const { createPanel } = require('../server');
const { open } = require('../portal/schedule');

const params = {oa:' 00x7 ',from:'2026-12-09T08:00',to:'2026-12-09T08:00:59'};
const person = {oa:'00X7',name:'测试人员'};
const start = Date.parse('2026-12-09T08:00:00+08:00')/1000;

test('查询使用北京时间，保留前导零，匹配完整 OA；拒绝无效日期与歧义姓名',async()=>{
  assert.equal(parseTime(params.from), start);
  assert.equal(parseTime(params.to), start+59);
  for(const invalid of ['2026-02-29T00:00','2026-01-01T24:00','2026-12-09T08:00Z','bad']) {
    assert.throws(()=>parseTime(invalid));
  }
  await assert.rejects(queryAttendance({...params,from:params.to,to:params.from}),/晚于/);
  await assert.rejects(queryAttendance({...params,oa:' '}),/工号/);
  for (const [people,error] of [
    [[{...person,oa:'X7'}],/未找到/],
    [[person,{...person,name:'另一人'}],/重复工号/],
    [[person,{...person,oa:'OTHER'}],/同名/],
    [[{...person,excluded:true}],/范围/],
  ]) {
    await assert.rejects(queryAttendance(params,{rosters:()=>people,pull:()=>assert.fail('不应连接设备')}),error);
  }
});

test('面板免令牌查询两台设备，过滤首尾秒以外的打卡，保留同分钟记录，不返回其他人员和卡号',async t=>{
  let mode='ok';
  const devices=[];
  const requests=[];
  for (const offsets of [[59,60],[-1,0,27]]) {
    const device=createServer((req,res)=>{
      requests.push(req.url);
      if (mode==='failed' && offsets.length===2) return res.writeHead(403).end();
      if (mode==='empty') return res.end('found=0');
      const rows=offsets.map(s=>[person.name,start+s]).concat([['其他人员',start+20]]);
      res.end('found='+rows.length+'\n'+rows.map(([name,stamp],i)=>
        'records['+i+'].CardName='+name+'\nrecords['+i+'].CreateTime='+stamp+'\nrecords['+i+'].CardNo=private-card'
      ).join('\n'));
    }).listen(0,'127.0.0.1');
    await once(device,'listening');
    t.after(()=>device.close());
    devices.push({host:'127.0.0.1',port:device.address().port,user:'test'});
  }
  const db=open(':memory:');
  const config=()=>({attendance:{devices,encoding:'auto',count:100,maxPages:2,timeoutMs:1000,retryDelayMs:0}});
  const panel=createPanel(db,undefined,payload=>queryAttendance(payload,{config,rosters:()=>[person]})).listen(0,'127.0.0.1');
  await once(panel,'listening');
  t.after(()=>{panel.close();db.close();});
  const root='http://127.0.0.1:'+panel.address().port;
  const headers={'content-type':'application/json'};
  const post=(extra={})=>fetch(root+'/query',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(params)});
  assert.equal((await post({origin:'https://other.example'})).status,403);
  assert.equal((await post({'content-type':'text/plain'})).status,403);
  assert.equal(requests.length,0);
  const html=await (await fetch(root)).text();
  assert.doesNotMatch(html,/Bearer|sessionStorage|<select\b/i);
  assert.match(html,/src="\/select.js"/);
  assert.match(await (await fetch(root+'/select.js')).text(),/initBasecoatSelect/);
  const result=await post();
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{...person,records:[
    {timestamp:start*1000,device:2},{timestamp:(start+27)*1000,device:2},{timestamp:(start+59)*1000,device:1}
  ]});
  assert.equal(requests.length,2);
  mode='empty';
  assert.deepEqual((await (await post()).json()).records,[]);
  mode='failed';
  const failed=await post();
  assert.equal(failed.status,400);
  assert.match((await failed.json()).error,/1\/2/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM runs').get().count,0);
});

test('浏览器启动器按平台只打开固定的本机地址，无 shell',()=>{
  for(const [platform,command] of [['win32',/rundll32\.exe$/],['darwin',/\/usr\/bin\/open$/],['linux',/^xdg-open$/]]) {
    let invocation;
    openPanel(platform,(file,args,options)=>{
      invocation={file,args,options};
      return Object.assign(new EventEmitter(),{unref(){}});
    });
    assert.match(invocation.file,command);
    assert.equal(invocation.args.at(-1),url);
    assert.equal(url,'http://127.0.0.1:9527/');
    assert.equal(invocation.options.shell,false);
  }
});
