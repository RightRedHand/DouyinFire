#!/usr/bin/env node
'use strict';
/**
 * macOS 开机自启（LaunchAgent）安装/卸载/状态查询。
 *
 *   node scripts/install-service.js install
 *   node scripts/install-service.js uninstall
 *   node scripts/install-service.js status
 *
 * 生成 ~/Library/LaunchAgents/com.douyinfire.assistant.plist，
 * 由 launchd 在登录后拉起 `node src/index.js`（前台进程由 launchd 守护）。
 */
require('../src/env');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { PATHS, loadConfig, ensureDirs } = require('../src/config');

const LABEL = 'com.douyinfire.assistant';
const PLIST_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
const PLIST = path.join(PLIST_DIR, `${LABEL}.plist`);
const INDEX = path.join(PATHS.root, 'src', 'index.js');

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildPlist() {
  ensureDirs();
  const cfg = loadConfig();
  const node = process.execPath;
  const logOut = path.join(PATHS.logs, 'service.log');
  const logErr = path.join(PATHS.logs, 'service.err.log');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(node)}</string>
    <string>${xmlEscape(INDEX)}</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${xmlEscape(PATHS.root)}</string>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>15</integer>

  <key>StandardOutPath</key>
  <string>${xmlEscape(logOut)}</string>

  <key>StandardErrorPath</key>
  <string>${xmlEscape(logErr)}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>DOUYINFIRE_BACKGROUND</key>
    <string>1</string>
    <key>PLAYWRIGHT_BROWSERS_PATH</key>
    <string>${xmlEscape(path.join(PATHS.root, '.pw-browsers'))}</string>
  </dict>

  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function run(cmd, args, opts = {}) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim() };
  } catch (e) {
    return { ok: false, out: (e.stderr || e.stdout || e.message || '').toString().trim() };
  }
}

function uid() {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

function isLoaded() {
  const r = run('launchctl', ['print', `gui/${uid()}/${LABEL}`]);
  return r.ok && /state\s*=/.test(r.out);
}

function install() {
  if (process.platform !== 'darwin') {
    console.error('开机自启目前仅支持 macOS（其他平台可用 npm run daemon 保活）');
    return 1;
  }
  ensureDirs();

  try {
    fs.mkdirSync(PLIST_DIR, { recursive: true });
    fs.writeFileSync(PLIST, buildPlist(), 'utf8');
  } catch (e) {
    console.error(`无法写入 ${PLIST}：${e.message}`);
    console.error('');
    console.error('这通常是因为当前进程被沙箱限制在项目目录内。');
    console.error('请在系统终端里执行（不受沙箱限制）：');
    console.error(`  cd ${PATHS.root}`);
    console.error('  npm run install-service');
    return 1;
  }
  console.log(`已写入：${PLIST}`);

  // 先卸载旧任务（忽略失败）
  run('launchctl', ['bootout', `gui/${uid()}/${LABEL}`]);

  const load = run('launchctl', ['bootstrap', `gui/${uid()}`, PLIST]);
  if (!load.ok) {
    // 老系统回退
    const alt = run('launchctl', ['load', '-w', PLIST]);
    if (!alt.ok) {
      console.error('加载失败：' + (load.out || alt.out));
      console.error('可手动执行：launchctl bootstrap gui/' + uid() + ' ' + PLIST);
      return 1;
    }
  }

  const cfg = loadConfig();
  console.log('已注册开机自启（登录后自动运行）');
  console.log(`管理界面：http://${cfg.host}:${cfg.port}`);
  console.log('提示：launchd 已接管进程，可用 npm run service-status 查看');
  return 0;
}

function uninstall() {
  if (process.platform !== 'darwin') {
    console.error('仅 macOS 支持');
    return 1;
  }
  const out = run('launchctl', ['bootout', `gui/${uid()}/${LABEL}`]);
  if (!out.ok) run('launchctl', ['unload', '-w', PLIST]);
  try { fs.unlinkSync(PLIST); } catch { /* ignore */ }
  console.log('已移除开机自启');
  return 0;
}

function status() {
  if (process.platform !== 'darwin') {
    console.log('非 macOS 平台，跳过');
    return 0;
  }
  const cfg = loadConfig();
  const exists = fs.existsSync(PLIST);
  console.log('抖音续火花助手 — 开机自启');
  console.log('────────────────────────');
  console.log(`配置文件：${exists ? PLIST : '未安装'}`);
  const loaded = exists && isLoaded();
  console.log(`launchd：${loaded ? '已加载（运行中）' : '未加载'}`);
  if (loaded) {
    const r = run('launchctl', ['print', `gui/${uid()}/${LABEL}`]);
    const pid = (r.out.match(/pid\s*=\s*(\d+)/) || [])[1];
    const state = (r.out.match(/state\s*=\s*(\S+)/) || [])[1];
    console.log(`进程：${state || '-'}${pid ? ` (PID ${pid})` : ''}`);
    console.log(`服务日志：${path.join(PATHS.logs, 'service.log')}`);
  }
  console.log(`管理界面：http://${cfg.host}:${cfg.port}`);
  return 0;
}

const cmd = process.argv[2] || 'status';
let code = 0;
if (cmd === 'install') code = install();
else if (cmd === 'uninstall') code = uninstall();
else if (cmd === 'status') code = status();
else {
  console.log('用法：node scripts/install-service.js install|uninstall|status');
  code = 1;
}
process.exit(code);
