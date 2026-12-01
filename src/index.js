#!/usr/bin/env node
'use strict';
/**
 * 前台入口：node src/index.js
 */
require('./env');
const { startServer } = require('./server');
const { Logger } = require('./util');
const { PATHS } = require('./config');

const log = new Logger('main');

process.on('unhandledRejection', (e) => {
  log.error('未处理的 Promise 拒绝:', e && e.message ? e.message : e);
});
process.on('uncaughtException', (e) => {
  log.error('未捕获异常:', e && e.stack ? e.stack : e);
});

log.info('抖音自动续火花助手启动中…');
log.info(`数据目录：${PATHS.data}`);

const { server } = startServer();

process.on('exit', () => {
  try { server.close(); } catch { /* ignore */ }
});
