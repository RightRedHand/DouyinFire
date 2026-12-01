'use strict';
/**
 * 一键跑全部测试：起模拟页 → 跑 e2e / integration / schedule → 关模拟页。
 *
 * 用法：npm test
 */
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = 8799;

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function waitPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      c.once('connect', () => { c.destroy(); resolve(true); });
      c.once('error', () => { c.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

(async () => {
  const suites = [
    { name: '调度器单元（scheduler-unit）', file: 'test/scheduler-unit.js' },
    { name: '多账号（accounts）', file: 'test/accounts.js' },
    { name: 'DOM 自动化（e2e）', file: 'test/e2e.js' },
    { name: '服务端集成（integration）', file: 'test/integration.js' },
    { name: '定时触发（schedule）', file: 'test/schedule.js' },
    { name: '身份验证识别（verify-login）', file: 'test/verify-login.js' },
  ];

  let mock = null;
  const free = await portFree(MOCK_PORT);
  if (free) {
    mock = spawn(process.execPath, [path.join(__dirname, 'mock-chat.js'), String(MOCK_PORT)], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    mock.stdout.on('data', () => {});
    mock.stderr.on('data', (d) => process.stderr.write(d));
    const up = await waitPort(MOCK_PORT);
    console.log(up ? `模拟页已启动：http://127.0.0.1:${MOCK_PORT}/chat` : '模拟页启动失败');
    if (!up) process.exit(1);
  } else {
    console.log(`端口 ${MOCK_PORT} 已有服务，复用`);
  }

  const results = [];
  for (const s of suites) {
    console.log(`\n${'='.repeat(56)}\n▶ ${s.name}\n${'='.repeat(56)}`);
    // 没有图形界面的 Linux：有 xvfb-run 就套一层虚拟显示器，让「弹出可见窗口」相关用例也能跑
    const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    const xvfb = headlessLinux && spawnSync('which', ['xvfb-run']).status === 0;
    const [cmd, args] = xvfb
      ? ['xvfb-run', ['-a', process.execPath, path.join(ROOT, s.file)]]
      : [process.execPath, [path.join(ROOT, s.file)]];
    const r = spawnSync(cmd, args, {
      cwd: ROOT, stdio: 'inherit', env: { ...process.env, MOCK_URL: `http://127.0.0.1:${MOCK_PORT}` },
    });
    results.push({ name: s.name, code: r.status });
  }

  if (mock) mock.kill('SIGTERM');

  console.log(`\n${'='.repeat(56)}\n汇总\n${'='.repeat(56)}`);
  let failed = 0;
  for (const r of results) {
    const ok = r.code === 0;
    if (!ok) failed += 1;
    console.log(`${ok ? '✔' : '✘'} ${r.name}`);
  }
  console.log(failed === 0 ? '\n全部通过\n' : `\n${failed} 个套件失败\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
