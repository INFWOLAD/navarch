'use strict';

const { open } = require('./portal/schedule');
const { tick } = require('./portal/runner');

async function check() {
  const db = open();
  try {
    const outcomes = await tick(db, 'fallback');
    console.log('本次兜底执行', outcomes.length, '项');
    if (outcomes.includes(false)) process.exitCode = 1;
  } finally { db.close(); }
}

check().catch(err => {
  console.error('兜底检查失败', err.message);
  process.exitCode = 1;
});
