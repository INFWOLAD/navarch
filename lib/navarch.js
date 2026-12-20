'use strict';

const name = 'Navarch';
const version = '2.0.0';

const logo = [
  '███╗   ██╗ █████╗ ██╗   ██╗ █████╗ ██████╗  ██████╗██╗  ██╗',
  '████╗  ██║██╔══██╗██║   ██║██╔══██╗██╔══██╗██╔════╝██║  ██║',
  '██╔██╗ ██║███████║██║   ██║███████║██████╔╝██║     ███████║',
  '██║╚██╗██║██╔══██║╚██╗ ██╔╝██╔══██║██╔══██╗██║     ██╔══██║',
  '██║ ╚████║██║  ██║ ╚████╔╝ ██║  ██║██║  ██║╚██████╗██║  ██║',
  '╚═╝  ╚═══╝╚═╝  ╚═╝  ╚═══╝  ╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝╚═╝  ╚═╝',
];

function beijingTime(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

function banner({ mode, url, now = Date.now(), columns = process.stdout.columns ?? 80,
  color = process.stdout.hasColors?.() ?? false, depth = process.stdout.getColorDepth?.() ?? 4 }) {
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const lines = [''];
  if (columns >= logo[0].length + 3) {
    const gradient = [121, 85, 49, 48, 42, 35];
    logo.forEach((line, i) => {
      const tone = depth >= 8 ? '38;5;' + gradient[i] : i < 5 ? '1;32' : '32';
      lines.push('  ' + paint(tone, line));
    });
    lines.push('');
  }
  lines.push('  ' + paint('1;32', name) + '  ' + paint('2', 'v' + version) + '  ·  ' + mode, '');
  const item = (label, value) => lines.push('  ' + paint('1;32', '[+]') + ' ' + label + '    ' + value);
  item('启动时间', beijingTime(now) + '  UTC+8');
  item('运行环境', 'Node.js ' + process.version + '  /  ' + process.platform + ' ' + process.arch);
  if (url) {
    item('面板地址', paint('4;36', url));
    lines.push('', '  ' + paint('2', '按 Ctrl+C 停止服务'));
  }
  return [...lines, ''].join('\n');
}

module.exports = { name, version, banner };
