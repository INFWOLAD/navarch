'use strict';

const { constants, copyFileSync, mkdirSync } = require('node:fs');
const { join, dirname } = require('node:path');

function install(source, target) {
  const dest = join(__dirname, target);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  try {
    copyFileSync(join(__dirname, source), dest, constants.COPYFILE_EXCL);
    console.log('已创建', target);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('已保留', target);
  }
}

install('config.template.js', 'config.js');
install('users/template.xlsx', 'users/staff.xlsx');
install('users/contractor.template.xlsx', 'users/contractor.xlsx');
for (const type of ['staff', 'contractor']) {
  for (const period of ['yesterday', 'morning', 'afternoon']) {
    const base = 'template/' + type + '-' + period;
    install(base + '.template.json', base + '.json');
  }
}
