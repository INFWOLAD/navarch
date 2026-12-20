'use strict';

const { constants, copyFileSync, mkdirSync, readdirSync } = require('node:fs');
const { join, dirname } = require('node:path');

function install(source, target) {
  const dest = join(__dirname, target);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  try {
    copyFileSync(join(__dirname, 'examples', source), dest, constants.COPYFILE_EXCL);
    console.log('已创建', target);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('已保留', target);
  }
}

install('config.example.js', 'config.js');
for (const name of readdirSync(join(__dirname, 'examples', 'template'))) {
  if (/^(staff|contractor)-(morning|afternoon|yesterday)\.json$/.test(name)) {
    install('template/' + name, 'template/' + name);
  }
}
for (const type of ['staff', 'contractor']) {
  install('users/' + type + '.example.xlsx', 'users/' + type + '.xlsx');
}
