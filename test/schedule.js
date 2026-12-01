'use strict';
/**
 * 定时触发专项测试：全新数据目录，验证「到点自动发送」确实会自己发生。
 *
 * 用法：node test/schedule.js
 * 需要先启动模拟页：node test/mock-chat.js 8799
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:8799';
const PORT = Number(process.env.TEST_PORT || 8901);

process.env.DOUYINFIRE_TEST = '1';
process.env.DOUYINFIRE_CHAT_URL = `${MOCK}/chat`;
process.env.DOUYINFIRE_AUTH_URL = MOCK;
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'douyinfire-sch-'));
process.env.DOUYINFIRE_DATA_DIR = TMP_DATA;

require(path.join(ROOT, 'src/env'));
const { ensureDirs, saveConfig, loadConfig, saveState } = require(path.join(ROOT, 'src/config'));

let pass = 0;
let fail = 0;
function check(label, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  ✘ ${label}${extra ? ' — ' + extra : ''}`); }
}
const api = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const mockReceived = async () => (await fetch(`${MOCK}/received`)).json();
const mockReset = async () => fetch(`${MOCK}/reset`, { method: 'POST' });

/** 「现在 + n 分钟」的 hh:mm（北京时间） */
function minutesFromNow(n) {
  const d = new Date(Date.now() + n * 60000 + 8 * 3600 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

(async () => {
  console.log(`\n== 定时触发测试，数据目录 ${TMP_DATA} ==\n`);

  // 好友与状态预置好（跳过 UI 步骤，专测定时器），发送时间先设成远期
  ensureDirs();
  const base = loadConfig();
  saveConfig({
    ...base,
    sendTime: '23:59',
    messages: ['续火花'],
    friendDelayMs: [200, 400],
    retries: 0,
    friends: [
      { name: '小明', enabled: true },
      { name: '小红', enabled: true },
    ],
  });
  // 清空状态，模拟「今天还没跑过」
  saveState({ lastRunDate: '', lastRunAt: '', lastResult: null, history: [], retry: null });

  const { startServer } = require(path.join(ROOT, 'src/server'));
  const ctx = startServer({ port: PORT, host: '127.0.0.1' });
  await new Promise((r) => setTimeout(r, 800));
  check('服务已启动', !!ctx.server);

  // 先注入登录态（浏览器启动较慢，必须在排定时之前完成）
  await ctx.browser.ensurePage();
  await ctx.browser.context.addCookies([{
    name: 'sessionid', value: 'mock_session_value_1234', domain: '127.0.0.1', path: '/',
  }]);
  check('已登录', (await api('GET', '/api/status')).json.browser.loggedIn === true);

  // 现在才把发送时间设成「1 分钟后」，PUT /api/config 会重启调度器并重新排期
  const put = await api('PUT', '/api/config', { sendTime: minutesFromNow(1) });
  check('发送时间已设为 1 分钟后', put.status === 200 && put.json.config.sendTime === minutesFromNow(1),
    put.json && put.json.config && put.json.config.sendTime);

  const sch0 = (await api('GET', '/api/scheduler')).json.scheduler;
  check('排出下次执行时间', !!sch0.nextAt, sch0.nextAt);
  const waitMs = (sch0.nextAtTs || 0) - Date.now();
  check('下次执行在 70 秒内', waitMs > 0 && waitMs < 70000, `${Math.round(waitMs / 1000)} 秒`);
  check('今天尚未完成', sch0.todayDone === false);

  await mockReset();
  console.log(`  等待定时器自行触发（约 ${Math.round(waitMs / 1000)} 秒）…`);

  // 轮询等待 reason=schedule 出现
  let fired = null;
  const deadline = Date.now() + Math.max(30000, waitMs) + 90000;
  while (Date.now() < deadline) {
    const st = (await api('GET', '/api/status')).json;
    if (st.state && st.state.lastResult && st.state.lastResult.reason === 'schedule') { fired = st; break; }
    await new Promise((r) => setTimeout(r, 1500));
  }

  check('定时器自动触发了任务', !!fired, fired ? fired.state.lastResult.at : '未触发');
  if (fired) {
    check('触发原因为 schedule', fired.state.lastResult.reason === 'schedule', fired.state.lastResult.reason);
    check('2 位好友全部成功', fired.state.lastResult.ok === 2 && fired.state.lastResult.failed === 0,
      JSON.stringify(fired.state.lastResult));
    check('今天标记为已完成', fired.state.lastRunDate === fired.today,
      `${fired.state.lastRunDate} vs ${fired.today}`);
    const got = await mockReceived();
    check('确实发出了 2 条消息', got.length === 2, JSON.stringify(got.map((g) => g.to)));
    check('收件人正确', ['小明', '小红'].every((n) => got.some((g) => g.to === n)),
      JSON.stringify(got.map((g) => g.to)));
  }

  // 再次到点不应重复发送
  console.log('  验证：当天已完成不会重复发送');
  const before = (await mockReceived()).length;
  await new Promise((r) => setTimeout(r, 3000));
  const st2 = (await api('GET', '/api/status')).json;
  check('今天已完成状态保持', st2.state.lastRunDate === st2.today);
  check('没有重复发送', (await mockReceived()).length === before);

  ctx.scheduler.stop();
  await ctx.browser.close().catch(() => {});
  await new Promise((r) => ctx.server.close(r));

  console.log(`\n== 结果：通过 ${pass} / 失败 ${fail} ==\n`);
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
