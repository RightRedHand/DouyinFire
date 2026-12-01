#!/usr/bin/env node
'use strict';
/**
 * 守护/后台运行管理：
 *   node src/daemon.js start|stop|restart|status|logs|open
 */
require('./env');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { PATHS, loadConfig, ensureDirs } = require('./config');
const { shanghaiStamp } = require('./util');

const INDEX = path.join(__dirname, 'index.js');

function readPid() {
  try {
    const pid = Number(fs.readFileSync(PATHS.pid, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function writePid(pid) {
  ensureDirs();
  fs.writeFileSync(PATHS.pid, String(pid), 'utf8');
}

function clearPid() {
  try { fs.unlinkSync(PATHS.pid); } catch { /* ignore */ }
}

function httpGet(url, timeout = 2500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
  });
}

async function health() {
  const cfg = loadConfig();
  const url = `http://${cfg.host}:${cfg.port}/api/status`;
  const r = await httpGet(url);
  if (r.status !== 200) return { up: false, url };
  try { return { up: true, url, data: JSON.parse(r.body) }; } catch { return { up: true, url }; }
}

async function start({ quiet = false } = {}) {
  const pid = readPid();
  if (alive(pid)) {
    console.log(`已在运行中（PID ${pid}）`);
    return 1;
  }
  const h = await health();
  if (h.up) {
    console.log(`端口已被一个运行中的实例占用：${h.url}`);
    return 1;
  }

  ensureDirs();
  const out = fs.openSync(PATHS.daemonLog, 'a');
  const cfg = loadConfig();

  const child = spawn(process.execPath, [INDEX], {
    cwd: PATHS.root,
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      DOUYINFIRE_BACKGROUND: '1',
    },
  });
  child.unref();
  writePid(child.pid);

  if (!quiet) console.log(`已在后台启动（PID ${child.pid}）`);

  // 等待端口可用
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const hh = await health();
    if (hh.up) {
      console.log(`管理界面：http://${cfg.host}:${cfg.port}`);
      return 0;
    }
  }
  console.log('启动超时，请查看日志：node src/daemon.js logs');
  return 1;
}

async function stop() {
  const pid = readPid();
  if (!alive(pid)) {
    clearPid();
    // 端口若仍被占用，提示手动处理
    const h = await health();
    if (h.up) console.log(`PID 文件缺失，但 ${h.url} 仍在响应，可能由其他方式启动`);
    else console.log('未在运行');
    return 0;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch { /* ignore */ }
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    if (!alive(pid)) break;
  }
  if (alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  clearPid();
  console.log('已停止');
  return 0;
}

async function status() {
  const pid = readPid();
  const cfg = loadConfig();
  const h = await health();
  console.log('抖音自动续火花助手');
  console.log('──────────────────');
  console.log(`进程 PID：${alive(pid) ? pid : '未运行'}`);
  console.log(`管理界面：${h.up ? `http://${cfg.host}:${cfg.port}` : `未响应（http://${cfg.host}:${cfg.port}）`}`);
  if (h.up) {
    const r = await httpGet(`http://${cfg.host}:${cfg.port}/api/accounts`);
    let accounts = [];
    try { accounts = JSON.parse(r.body).accounts || []; } catch { /* 旧版服务没有该接口 */ }
    console.log(`账号数量：${accounts.length}`);
    for (const a of accounts) {
      // 浏览器空闲被关掉时读到的是缓存结果，标注清楚，别让人以为掉线了
      const loginText = a.loggedIn
        ? `已登录 ${a.nickname || ''}`.trim() + (a.loginCached ? '（上次校验）' : '')
        : (a.verification ? '待身份验证' : '未登录');
      const today = a.executing ? '发送中' : a.todayDone ? '今日已完成' : '今日待执行';
      console.log('');
      console.log(`  ▸ ${a.name}（${a.id}）`);
      console.log(`    登录状态：${loginText}`);
      console.log(`    好友 / 时间：${a.friends} 位，每天 ${a.sendTime}`);
      console.log(`    下次执行：${a.nextAt || '-'}    ${today}`);
    }
  }
  return 0;
}

function logs() {
  try {
    const raw = fs.readFileSync(PATHS.daemonLog, 'utf8');
    const lines = raw.split('\n').filter(Boolean).slice(-80);
    console.log(lines.join('\n'));
  } catch {
    console.log('暂无日志');
  }
  return 0;
}

async function open() {
  const cfg = loadConfig();
  const url = `http://${cfg.host}:${cfg.port}`;
  const { exec } = require('child_process');
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} ${JSON.stringify(url)}`);
  console.log(`正在打开 ${url}`);
  return 0;
}

async function main() {
  const cmd = process.argv[2] || 'status';
  switch (cmd) {
    case 'start': return start();
    case 'stop': return stop();
    case 'restart': await stop(); await new Promise((r) => setTimeout(r, 600)); return start();
    case 'status': return status();
    case 'logs': return logs();
    case 'open': return open();
    default:
      console.log('用法：node src/daemon.js start|stop|restart|status|logs|open');
      return 1;
  }
}

main().then((code) => process.exit(code || 0)).catch((e) => {
  console.error(`[${shanghaiStamp()}] 守护进程操作失败：${e.message}`);
  process.exit(1);
});
