'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const file = join(__dirname, '..', 'config.local.json');
const groups = ['attendance', 'sftp', 'webhook'];

function overrides(path = file) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(k => !groups.includes(k) || !value[k] ||
          Array.isArray(value[k]) || typeof value[k] !== 'object')) throw Error();
    return value;
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw Error('无法读取 config.local.json，请检查文件内容和权限');
  }
}

function settings() {
  return { ...require('../config'), ...overrides() };
}

module.exports = { file, groups, overrides, settings };
