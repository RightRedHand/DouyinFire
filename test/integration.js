'use strict';
/**
 * 集成测试：真实 Express 服务 + 真实 Scheduler + 真实 runSendAll，
 * 只把「抖音页面」换成本地模拟页。验证整条链路：
 *   配置 → 选好友 → run-now → 逐好友发送 → 状态/历史落盘 → 定时触发。
 *
 * 用法：node test/integration.js
 * 需要先启动模拟页：node test/mock-chat.js 8799
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:8799';
const PORT = Number(process.env.TEST_PORT || 8899);

process.env.DOUYINFIRE_TEST = '1';
process.env.DOUYINFIRE_CHAT_URL = `${MOCK}/chat`;
process.env.DOUYINFIRE_AUTH_URL = MOCK;
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'douyinfire-int-'));
process.env.DOUYINFIRE_DATA_DIR = TMP_DATA;

require(path.join(ROOT, 'src/env'));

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
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { /* 非 JSON */ }
  return { status: r.status, json, txt };
};
const mockReceived = async () => (await fetch(`${MOCK}/received`)).json();
const mockReset = async () => fetch(`${MOCK}/reset`, { method: 'POST' });

(async () => {
  console.log(`\n== 集成测试，数据目录 ${TMP_DATA}，端口 ${PORT} ==\n`);

  // 用独立数据目录启动服务
  const { startServer } = require(path.join(ROOT, 'src/server'));
  const ctx = startServer({ port: PORT, host: '127.0.0.1' });
  check('服务已启动', !!ctx.server, `port=${PORT}`);
  await new Promise((r) => setTimeout(r, 600));
  const browser = ctx.browser;

  // ---------------------------------------------------------- 1. 状态与配置
  console.log('[1] 状态与配置接口');
  const s0 = await api('GET', '/api/status');
  check('/api/status 200', s0.status === 200);
  check('默认未登录', s0.json.browser.loggedIn === false);
  check('默认发送时间 00:00', s0.json.config.sendTime === '00:00');

  const put = await api('PUT', '/api/config', {
    sendTime: '23:58', messages: ['续火花 {name}', '晚安 {date}'], friendDelayMs: [300, 600], retries: 1,
  });
  check('保存配置成功', put.status === 200 && put.json.config.sendTime === '23:58');
  check('多行消息被保留', (put.json.config.messages || []).length === 2);

  // ---------------------------------------------------------- 2. 未登录执行
  console.log('[2] 未登录时执行');
  await mockReset();
  const run0 = await api('POST', '/api/run-now');
  check('返回 ok', run0.status === 200);
  // 此时还没选好友，应优先报「未选择好友」而不是去启动浏览器
  check('未选好友时直接跳过', (run0.json.result.error || '').includes('未选择好友'), JSON.stringify(run0.json.result));
  check('一条也没发出去', (await mockReceived()).length === 0);

  // ---------------------------------------------------------- 3. 注入登录态 + 读好友
  console.log('[3] 注入登录态并读取好友');
  await browser.ensurePage();
  await browser.context.addCookies([{
    name: 'sessionid', value: 'mock_session_value_1234', domain: '127.0.0.1', path: '/',
  }]);

  const st1 = await api('GET', '/api/status');
  check('现在判定为已登录', st1.json.browser.loggedIn === true);

  const fr = await api('GET', '/api/friends');
  check('读到好友列表', fr.status === 200 && (fr.json.friends || []).length >= 15, `${(fr.json.friends || []).length} 个`);
  check('好友默认未选中', (fr.json.friends || []).every((f) => f.selected === false));

  // ---------------------------------------------------------- 4. 选择好友并执行
  console.log('[4] 选择 3 位好友并立即执行');
  const names = ['小明', '小红', '阿强'];
  const sel = await api('POST', '/api/friends/select', { names });
  check('保存选择成功', sel.status === 200);
  const fr2 = await api('GET', '/api/friends');
  check('选中状态已标记', fr2.json.friends.filter((f) => f.selected).length === 3,
    `${fr2.json.friends.filter((f) => f.selected).length} 个选中`);

  await mockReset();
  const run1 = await api('POST', '/api/run-now');
  check('执行接口 200', run1.status === 200);
  const res1 = run1.json.result || {};
  check('全部成功', res1.ok === 3 && res1.failed === 0, JSON.stringify(res1));

  const got = await mockReceived();
  check('收到 3 条消息', got.length === 3, JSON.stringify(got.map((g) => g.to)));
  check('收件人匹配所选好友', names.every((n) => got.some((g) => g.to === n)), JSON.stringify(got.map((g) => g.to)));
  check('消息模板 {name} 已渲染', got.some((g) => g.text.includes('续火花') && !g.text.includes('{name}')),
    JSON.stringify(got.map((g) => g.text)));

  // ---------------------------------------------------------- 5. 状态落盘
  console.log('[5] 状态与历史');
  const st2 = await api('GET', '/api/status');
  check('lastRunDate 已置为今天', st2.json.state.lastRunDate === res1.date, st2.json.state.lastRunDate);
  check('lastResult 记录 3 成功', st2.json.state.lastResult.ok === 3);
  check('history 增加 3 条', (st2.json.state.history || []).length === 3);
  check('调度器报告今天已完成', st2.json.scheduler.todayDone === true);

  // 再次手动执行：允许（手动不受当天限制）
  console.log('[6] 手动可重复执行');
  await mockReset();
  const run2 = await api('POST', '/api/run-now');
  check('第二次手动执行仍成功', (run2.json.result || {}).ok === 3);
  check('又收到 3 条', (await mockReceived()).length === 3);

  // ---------------------------------------------------------- 7. 失败与重试
  console.log('[7] 失败识别与当天重试');
  // 让「阿强」失败：把它的消息模板改成含 FAIL（模拟风控报错）
  await api('PUT', '/api/config', { messages: ['FAIL 触发'] });
  await mockReset();
  const run3 = await api('POST', '/api/run-now');
  check('失败被记录', (run3.json.result || {}).failed === 3, JSON.stringify(run3.json.result));
  check('未发出任何消息', (await mockReceived()).length === 0);
  const st3 = await api('GET', '/api/status');
  check('lastResult 记录失败 3 条', st3.json.state.lastResult.failed === 3 && st3.json.state.lastResult.ok === 0,
    JSON.stringify(st3.json.state.lastResult));
  check('history 追加了失败明细', (st3.json.state.history || []).filter((h) => h.ok === false).length >= 3);
  check('手动执行不排重试', st3.json.scheduler.retrying === false);

  // ---------------------------------------------------------- 8. 当天已完成则跳过
  console.log('[8] 当天已完成时，定时触发应被跳过');
  // 上一步手动执行成功时已把 lastRunDate 置为今天，所以调度器到点会跳过而不是重发
  const sch = await api('GET', '/api/scheduler');
  const sinfo = (sch.json && sch.json.scheduler) || {};
  check('调度器报告今天已完成', sinfo.todayDone === true);
  check('下次执行时间仍在排', !!sinfo.nextAt, sinfo.nextAt);

  // 注意：真正的「到点自动发送」在 test/schedule.js 里用全新数据目录单独验证，
  // 因为这里当天已有成功记录，按设计会被正确跳过。

  // ---------------------------------------------------------- 收尾
  console.log('[9] 收尾');
  await api('POST', '/api/logout');
  const st5 = await api('GET', '/api/status');
  check('退出登录后判定为未登录', st5.json.browser.loggedIn === false);

  ctx.scheduler.stop();
  await browser.close().catch(() => {});
  await new Promise((r) => ctx.server.close(r));
  check('服务已关闭', true);

  console.log(`\n== 结果：通过 ${pass} / 失败 ${fail} ==\n`);
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});

/** 生成「现在 + n 分钟」的 hh:mm（北京时间） */
function minutesFromNow(n) {
  const now = new Date(Date.now() + n * 60000);
  const p = new Date(now.getTime() + 8 * 3600 * 1000); // 手动转 UTC+8
  const hh = String(p.getUTCHours()).padStart(2, '0');
  const mm = String(p.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
