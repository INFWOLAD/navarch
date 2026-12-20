'use strict';

// 仅在根目录的 config.js 填写实际参数，勿在此文件写入真实地址和凭据。
module.exports = {
  filePath: 'output',
  attendance: {
    count: 100,
    pageDelayMs: 50,
    maxPages: 1000,
    timeoutMs: 25000,
    retryDelayMs: 1000,
    encoding: 'auto',
    devices: [
      { protocol: 'http', host: '', port: 80, user: '', password: '', channel: null },
      { protocol: 'http', host: '', port: 80, user: '', password: '', channel: null },
    ],
  },
  sftp: {
    host: '',
    port: 22,
    user: '',
    password: '',
    ignoreKey: false,
    hostKeySha256: '',
    remotePath: '/incoming',
    timeoutMs: 30000,
  },
  webhook: {
    url: '',
    signingSecret: '',
    sendOnSuccess: false,
    sendOnFailure: false,
    timeoutMs: 10000,
    legacyTlsHost: '',
  },
};
