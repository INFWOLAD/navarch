'use strict';

const { open, argsFor } = require('./schedule');
const { tracker } = require('./runner');

async function run() {
  const db = open();
  const [id, owner] = process.argv.slice(2);
  const row = db.prepare("SELECT * FROM runs WHERE id=? AND owner=? AND state='running'").get(id, owner);
  if (!row) throw Error('无有效任务');
  const job = { id, owner, task: JSON.parse(row.config), date: row.date };
  const hooks = tracker(db, job);
  const timer = setInterval(() => {
    try { hooks.heartbeat(); } catch (err) { console.error(err.message); clearInterval(timer); }
  }, 15000);
  try {
    let args;
    try { args = argsFor(job); }
    catch (error) {
      hooks.failed(error);
      throw error;
    }
    await require('../index').main(hooks,args);
  } finally {
    clearInterval(timer);
    db.close();
  }
}

run().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
