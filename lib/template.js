'use strict';

const { access, readFile } = require('node:fs/promises');
const path = require('node:path');
const { templateFields } = require('./export');

async function loadTemplate(value) {
  let file = path.resolve(value);
  if (typeof value === 'string' && !/[\\/:\x00-\x1f]/.test(value) && !value.startsWith('.')) {
    const bundled = path.join(__dirname, '..', 'template', value.endsWith('.json') ? value : value + '.json');
    try {
      await access(bundled);
      file = bundled;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const template = JSON.parse(await readFile(file, 'utf8'));
  if (!template || Array.isArray(template) ||
    !Number.isSafeInteger(template.fileDateOffsetDays) || Math.abs(template.fileDateOffsetDays) > 366 ||
    !['gbk', 'utf8'].includes(template.encoding) || !['CRLF', 'LF'].includes(template.lineEnding) ||
    typeof template.row !== 'string' || !template.row || /[\r\n]/.test(template.row)) throw new Error('无效的输出模板 ' + file);
  templateFields(template.row);
  return { file, template };
}

module.exports = { loadTemplate };
