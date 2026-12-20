'use strict';

const http = require('node:http');
const { name, version, banner } = require('./lib/navarch');
const { openPanel, url } = require('./portal/browser');
const { queryAttendance } = require('./portal/query');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { open, tasks, save, manualRun, defaultTask, templateFiles, outputName, rosterFiles } = require('./portal/schedule');
const { tick } = require('./portal/runner');

const { validateFile, probe } = require('./portal/checks');
const { connections } = require('./portal/connections');

function createPanel(db, config = connections(), query = queryAttendance) {
  const checks = () => {
    const rows = db.prepare('SELECT * FROM checks').all();
    if (lastScan) return [...rows.filter(r=>r.source!=='primary'),{source:'primary',at:lastScan}];
    return rows;
  };
  let lastScan = 0;
  const select = readFileSync(join(__dirname, 'portal/vendor/select-0.3.10.js'));
  const css = readFileSync(join(__dirname, 'portal/vendor/basecoat-0.3.10.min.css'));
  const page = readFileSync(join(__dirname, 'portal/index.html'), 'utf8')
    .replaceAll('{{name}}', name).replaceAll('{{version}}', version);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('X-Content-Type-Options','nosniff');
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      return res.writeHead(403).end();
    }
    if (req.method === 'GET' && req.url === '/') return res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(page);
    if (req.method === 'GET' && req.url === '/basecoat.css') return res.writeHead(200, {'Content-Type':'text/css'}).end(css);
    if (req.method === 'GET' && req.url === '/select.js') return res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8'}).end(select);
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.method === 'POST' && req.headers['content-type']?.split(';')[0] !== 'application/json')) {
      return res.writeHead(403).end();
    }
    res.setHeader('Content-Type','application/json');
    try {
      if (req.method === 'GET' && req.url === '/health') return res.end(JSON.stringify(checks()));
      if (req.method === 'GET' && req.url === '/connections') return res.end(JSON.stringify(config.view()));
      if (req.method === 'GET' && req.url === '/status') {
        const runs = db.prepare(`SELECT id,config,due,date,source,state,attempts,detail,logfile,updated,manual
          FROM runs ORDER BY updated DESC LIMIT 100`).all().map(({config,...r}) => ({...r,name: JSON.parse(config).name}));
        const templates = templateFiles();
        const rosters = rosterFiles();
        return res.end(JSON.stringify({ tasks: tasks(db), runs, defaults:defaultTask(templates, rosters), templates, rosters, checks:checks() }));
      }
      if (req.method !== 'POST' || !['/save','/run','/preview','/connections','/query','/validate','/probe'].includes(req.url)) return res.writeHead(404).end();
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) throw Error('数据过长');
      }
      let payload;
      try { payload = JSON.parse(body); } catch { throw Error('请求格式无效'); }
      if (req.url === '/validate') return res.end(JSON.stringify(await validateFile(payload)));
      if (req.url === '/probe') return res.end(JSON.stringify(await probe(payload.group,config.draft(payload))));
      if (req.url === '/query') return res.end(JSON.stringify(await query(payload)));
      if (req.url === '/connections') return res.end(JSON.stringify(config.save(payload)));
      const {task,date} = payload;
      if (req.url === '/preview') return res.end(JSON.stringify({name:outputName(task.fileTemplate,task.fileName,date)}));
      if (req.url === '/save') save(db, task, Date.now(), task.since);
      else {
        const id = manualRun(db, task, date);
        tick(db, 'manual', id).catch(console.error);
      }
      res.end('{}');
    } catch (err) { res.writeHead(400).end(JSON.stringify({error: err.message})); }
  });
  // 主进程内的最近成功扫描时间无需每秒写入 SQLite。
  server.recordScan = at => { lastScan = at; };
  return server;
}

if (require.main === module) {
  const db = open();
  const server = createPanel(db);
  server.listen(9527,'127.0.0.1', () => {
    console.log(banner({ mode: '考勤管理面板', url }));
    if (!process.argv.includes('--no-open')) openPanel();
    function scan() {
      try {
        const at = Date.now();
        tick(db,'primary').catch(console.error);
        server.recordScan(at);
      } catch (err) { console.error('主调度检查失败', err.message); }
      // 每次对齐下一个整秒，不累计上一轮检查的耗时。
      setTimeout(scan, 1000 - Date.now() % 1000);
    }
    scan();
  });
}

module.exports = { createPanel };
