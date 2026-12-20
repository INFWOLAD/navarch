'use strict';

const { readdirSync } = require('node:fs');
const { join } = require('node:path');

function files(directory, extension) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && !/^(?:~\$|\.)/.test(entry.name) &&
        !/[\\:\x00-\x1f]/.test(entry.name) && entry.name.toLowerCase().endsWith(extension))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function rosterFiles(directory = join(__dirname, '..', 'users')) {
  return files(directory, '.xlsx')
    .filter(name => !/(^|\.)template\.xlsx$/i.test(name))
    .map(name => 'users/' + name);
}

function templateFiles(directory = join(__dirname, '..', 'template')) {
  return files(directory, '.json')
    .filter(name => !/(^|\.)template\.json$/i.test(name) && name.endsWith('.json') && !name.endsWith('.json.json'))
    .map(name => name.slice(0, -5));
}

module.exports = { rosterFiles, templateFiles };
