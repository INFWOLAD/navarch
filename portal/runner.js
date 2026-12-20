'use strict';

const { spawn } = require('node:child_process');
const { root, claim } = require('./schedule');

function tracker(db, job) {
  const { id, owner } = job;
  function update(sql, ...params) {
    const result = db.prepare(`UPDATE runs SET updated=?, ${sql}
      WHERE id=? AND owner=? AND state IN ('running','uploading')`).run(Date.now(), ...params, id, owner);
    if (!result.changes) throw Error('此执行进程已失去任务所有权');
  }
  return {
    heartbeat() { update('owner=owner'); },
    started(file) { update('logfile=?', file); },
    beforeUpload(file) { update("state='uploading',detail=?", file); },
    done(result) {
      update("state='success',detail=?", result.fileName + ' · ' + result.recordCount + ' 条 · ' +
        (result.uploaded ? '已确认上传' : '本地生成'));
    },
    failed(err) {
      update(`state=CASE WHEN state='uploading' THEN 'unknown'
        WHEN manual=0 AND NOT EXISTS (
          SELECT 1 FROM tasks WHERE tasks.id=runs.task AND tasks.since=?
        ) THEN 'failed'
        WHEN attempts<=? THEN 'retry' ELSE 'failed' END, detail=detail || ' ' || ?`,
      job.task.since ?? null, job.task.retries, err.message.slice(0, 500));
    },
  };
}

function launch(db, job) {
  return new Promise(resolve => {
    function failed(err) {
      console.error(job.id, err.message);
      try { tracker(db, job).failed(err); } catch (error) { console.error(error.message); }
      resolve(false);
    }
    try {
      console.log(new Date().toISOString(), job.id, job.task.name, job.date);
      const child = spawn(process.execPath, ['portal/worker.js', job.id, job.owner],
        { cwd: root, stdio: ['ignore','inherit','inherit'], windowsHide: true });
      child.once('error', failed);
      child.once('exit', code => resolve(code === 0));
    } catch (err) { failed(err); }
  });
}

function tick(db, source, manualId) {
  const alerts = [];
  const jobs = claim(db, source, Date.now(), manualId, alerts);
  const results = Promise.all(jobs.map(job => launch(db,job)));
  if (!alerts.length) return results;
  return Promise.all(alerts.map(async alert => {
    console.error(alert.name, alert.date, alert.detail);
    const { notifyWebhook } = require('../lib/webhook');
    await notifyWebhook(require('../lib/settings').settings().webhook, {
      status: 'failure', stage: '定时调度', date: alert.date, logFileName: alert.logFileName,
      errorMessage: alert.name + ' · ' + alert.detail,
    }, (level,event) => console.log(level,event));
  })).then(() => results);
}

module.exports = { tracker, tick };
