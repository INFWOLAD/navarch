'use strict';

const { spawn } = require('node:child_process');
const { win32 } = require('node:path');

const url = 'http://127.0.0.1:9527/';

function openPanel(platform = process.platform, start = spawn) {
  // 只打开固定的本机地址。无需 shell，桌面不可用时不影响任务调度。
  const [command, args] = platform === 'win32'
    ? [win32.join(process.env.SystemRoot || 'C:\\Windows','System32','rundll32.exe'), ['url.dll,FileProtocolHandler',url]]
    : [platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url]];
  const warn = () => console.warn('无法自动打开浏览器，请在本机访问 ' + url);
  try {
    const child = start(command,args,{stdio:'ignore',windowsHide:true,shell:false});
    child.once('error',warn);
    child.once('exit',code=>{ if (code !== 0) warn(); });
    child.unref();
  } catch { warn(); }
}

module.exports = { openPanel, url };
