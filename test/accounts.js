'use strict';
/**
 * 多账号测试：不需要浏览器和模拟页。
 *
 * - 旧版单账号数据（data/profile、state.json、config.json）迁移为「默认账号」
 * - 账号增删改接口、重名/删最后一个账号的保护
 * - 各账号配置、状态、数据目录互相隔离；旧 /api/* 接口作用于第一个账号
 * - 多个账号的发送任务全局串行
 * - 日志带账号标签与 accountId
 *
 * 用法：node test/accounts.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT || 8921);
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'douyinfire-acct-'));
process.env.DOUYINFIRE_DATA_DIR = TMP_DATA;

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

(async () => {
  console.log(`\n== 多账号测试，数据目录 ${TMP_DATA} ==\n`);

  // ---------------------------------------------------------- 预置旧版单账号数据
  fs.mkdirSync(path.join(TMP_DATA, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(TMP_DATA, 'profile', 'Cookies'), 'legacy-cookie');
  fs.writeFileSync(path.join(TMP_DATA, 'config.json'), JSON.stringify({
    sendTime: '08:30', messages: ['早'], friends: [{ name: '老王' }],
  }));
  fs.writeFileSync(path.join(TMP_DATA, 'state.json'), JSON.stringify({ lastRunDate: '2026-01-01', history: [] }));
  fs.writeFileSync(path.join(TMP_DATA, 'login.json'), JSON.stringify({ loggedIn: true, nickname: '旧号' }));

  const { startServer } = require(path.join(ROOT, 'src/server'));
  const { Logger } = require(path.join(ROOT, 'src/util'));
  const ctx = startServer({ port: PORT, host: '127.0.0.1' });
  ctx.manager.startupChecks = async () => {}; // 不拉起浏览器
  await new Promise((r) => setTimeout(r, 400));
  const { manager } = ctx;

  // ---------------------------------------------------------- 1. 迁移
  console.log('[1] 旧版数据迁移');
  const l0 = (await api('GET', '/api/accounts')).json;
  check('生成 1 个默认账号', l0.accounts.length === 1 && l0.accounts[0].id === 'default', JSON.stringify(l0.accounts.map((a) => a.id)));
  const def = l0.accounts[0];
  check('好友与发送时间被迁移', def.friends === 1 && def.sendTime === '08:30', `${def.friends} / ${def.sendTime}`);
  check('登录缓存被迁移（无需重新扫码）', def.loggedIn === true && def.nickname === '旧号');
  const dp = path.join(TMP_DATA, 'accounts', 'default');
  check('profile 移入账号目录', fs.readFileSync(path.join(dp, 'profile', 'Cookies'), 'utf8') === 'legacy-cookie');
  check('旧 profile 目录已移走', !fs.existsSync(path.join(TMP_DATA, 'profile')));
  check('state 被迁移', JSON.parse(fs.readFileSync(path.join(dp, 'state.json'), 'utf8')).lastRunDate === '2026-01-01');

  // ---------------------------------------------------------- 2. 增删改
  console.log('[2] 账号增删改');
  const c1 = await api('POST', '/api/accounts', { name: '小号' });
  check('添加账号', c1.status === 200 && !!c1.json.account.id, c1.json && c1.json.account && c1.json.account.id);
  const b = c1.json.account.id;
  check('重名被拒绝', (await api('POST', '/api/accounts', { name: '小号' })).status === 400);
  check('空名被拒绝', (await api('POST', '/api/accounts', { name: '  ' })).status === 400);
  const rn = await api('PATCH', `/api/accounts/${b}`, { name: '副号' });
  check('重命名', rn.status === 200 && rn.json.account.name === '副号');
  check('不存在的账号返回 404', (await api('GET', '/api/accounts/nope/status')).status === 404);
  check('非法账号 ID 返回 404', (await api('GET', '/api/accounts/..%2F..%2Fetc/status')).status === 404);

  // ---------------------------------------------------------- 3. 隔离
  console.log('[3] 账号间隔离');
  await api('PUT', `/api/accounts/${b}/config`, { sendTime: '01:15', messages: ['晚安'] });
  await api('POST', `/api/accounts/${b}/friends/select`, { names: ['小红', '小蓝'] });
  const sb = (await api('GET', `/api/accounts/${b}/status`)).json;
  const sd = (await api('GET', '/api/accounts/default/status')).json;
  check('新账号配置独立', sb.config.sendTime === '01:15' && sb.config.friends.length === 2);
  check('默认账号不受影响', sd.config.sendTime === '08:30' && sd.config.friends.length === 1 && sd.config.messages[0] === '早');
  check('新账号未登录（独立 profile）', sb.browser.loggedIn === false);
  check('各自调度器按自己的时间排期', sb.scheduler.sendTime === '01:15' && sd.scheduler.sendTime === '08:30');
  check('status 带账号信息', sb.account && sb.account.name === '副号');
  const legacy = (await api('GET', '/api/status')).json;
  check('旧 /api/status 作用于第一个账号', legacy.config.sendTime === '08:30' && legacy.account.id === 'default');
  check('新账号数据写在自己的目录',
    JSON.parse(fs.readFileSync(path.join(TMP_DATA, 'accounts', b, 'config.json'), 'utf8')).sendTime === '01:15');

  // ---------------------------------------------------------- 4. 发送串行
  console.log('[4] 多账号发送全局串行');
  const rtA = manager.get('default');
  const rtB = manager.get(b);
  const timeline = [];
  const fakeRun = (tag) => async () => {
    timeline.push(`${tag}:start`);
    await new Promise((r) => setTimeout(r, 150));
    timeline.push(`${tag}:end`);
    return { total: 1, ok: 1, failed: 0, details: [] };
  };
  const p1 = manager._exclusive(rtA, fakeRun('A'));
  const p2 = manager._exclusive(rtB, fakeRun('B'));
  const p3 = manager._exclusive(rtA, fakeRun('A2'));
  await Promise.all([p1, p2, p3]);
  check('任务不重叠、按到达顺序执行',
    timeline.join(',') === 'A:start,A:end,B:start,B:end,A2:start,A2:end', timeline.join(','));
  // 前一个任务抛错不能卡住后面的
  const order = [];
  const e1 = manager._exclusive(rtA, async () => { throw new Error('boom'); }).catch(() => order.push('A-err'));
  const e2 = manager._exclusive(rtB, async () => { order.push('B-ran'); });
  await Promise.all([e1, e2]);
  check('前一个任务异常不阻塞队列', order.includes('B-ran'), order.join(','));

  // ---------------------------------------------------------- 5. 日志
  console.log('[5] 日志带账号标签');
  const got = [];
  const unsub = new Logger('x').subscribe((evt) => got.push(evt));
  rtB.log.info('来自副号');
  unsub();
  const evt = got.find((e) => e.msg === '来自副号');
  check('日志行含 [tag@账号名]', !!evt && evt.line.includes('[task@副号]'), evt && evt.line);
  check('SSE 事件带 accountId', !!evt && evt.accountId === b);

  // ---------------------------------------------------------- 6. 删除
  console.log('[6] 删除账号');
  const del = await api('DELETE', `/api/accounts/${b}`);
  check('删除成功', del.status === 200);
  check('数据目录已清除', !fs.existsSync(path.join(TMP_DATA, 'accounts', b)));
  check('列表中已移除', (await api('GET', '/api/accounts')).json.accounts.length === 1);
  check('删除后接口 404', (await api('GET', `/api/accounts/${b}/status`)).status === 404);
  const last = await api('DELETE', '/api/accounts/default');
  check('不能删除最后一个账号', last.status === 400 && /至少保留/.test(last.json.error));

  // ---------------------------------------------------------- 7. 重启后保持
  console.log('[7] 重启后账号保持');
  await api('POST', '/api/accounts', { name: '三号' });
  const { AccountManager } = require(path.join(ROOT, 'src/accounts'));
  const m2 = new AccountManager();
  check('重新加载读到 2 个账号', m2.list().length === 2 && m2.list().some((a) => a.name === '三号'));
  check('不会重复迁移', m2.list()[0].id === 'default');

  await manager.shutdown();
  await m2.shutdown();
  await new Promise((r) => ctx.server.close(r));

  console.log(`\n== 结果：通过 ${pass} / 失败 ${fail} ==\n`);
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
