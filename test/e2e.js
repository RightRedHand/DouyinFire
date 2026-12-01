'use strict';
/**
 * 端到端测试：把 src/browser.js 的 DOM 自动化逻辑跑在本地模拟聊天页上。
 * 覆盖：登录态判定 → 好友列表读取（含滚动合并）→ 打开会话 → 输入 → 发送 → 校验。
 *
 * 用法：node test/e2e.js
 * 需要先启动模拟页：node test/mock-chat.js 8799
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:8799';

// 必须在 require('../src/browser') 之前设置
process.env.DOUYINFIRE_TEST = '1';
process.env.DOUYINFIRE_CHAT_URL = `${MOCK}/chat`;
process.env.DOUYINFIRE_AUTH_URL = MOCK;
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'douyinfire-e2e-'));
process.env.DOUYINFIRE_DATA_DIR = TMP_DATA;

require(path.join(ROOT, 'src/env'));
const { DouyinBrowser } = require(path.join(ROOT, 'src/browser'));

const cfg = { headless: true, executablePath: '', idleCloseMs: 600000 };
const browser = new DouyinBrowser(() => cfg);

let pass = 0;
let fail = 0;
function check(label, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  ✘ ${label}${extra ? ' — ' + extra : ''}`); }
}

async function resetMock() {
  await fetch(`${MOCK}/reset`, { method: 'POST' });
}
async function receivedMock() {
  const r = await fetch(`${MOCK}/received`);
  return r.json();
}

(async () => {
  console.log(`\n== 模拟页 ${MOCK}，数据目录 ${TMP_DATA} ==\n`);

  // ---------------------------------------------------------- 1. 未登录
  console.log('[1] 未登录状态');
  await browser.ensurePage();
  await resetMock();
  let st = await browser.status();
  check('浏览器已启动', st.browserRunning === true);
  check('未设置 cookie 时判定为未登录', st.loggedIn === false);

  let threw = '';
  try { await browser.listFriends(); } catch (e) { threw = e.message; }
  check('未登录读取好友列表会报错', threw.includes('未登录'), threw);

  // ---------------------------------------------------------- 2. 注入登录态
  console.log('\n[2] 注入登录 cookie');
  await browser.context.addCookies([{
    name: 'sessionid', value: 'mock_session_value_1234', domain: '127.0.0.1', path: '/',
  }]);
  st = await browser.status();
  check('有 sessionid 即判定为已登录', st.loggedIn === true, JSON.stringify(st.cookies));

  // ---------------------------------------------------------- 3. 好友列表
  console.log('\n[3] 读取好友列表（15 条，超一屏，需滚动）');
  const friends = await browser.listFriends();
  const names = friends.map((f) => f.name);
  console.log('  读到:', JSON.stringify(names));
  check('读到的数量 >= 15', friends.length >= 15, `实际 ${friends.length}`);
  check('包含「小明」', names.includes('小明'));
  check('包含最后一条「陈十二」', names.includes('陈十二'));
  check('没有把时间戳当昵称', !names.some((n) => /^\d{1,2}:\d{2}$/.test(n) || /^(昨天|前天)$/.test(n)));
  check('没有把标签页当昵称', !names.includes('好友') && !names.includes('消息'));
  check('每条都有 id', friends.every((f) => f.id && f.id.startsWith('n_')));
  check('昵称无重复', new Set(names).size === names.length);

  // ---------------------------------------------------------- 4. 正常发送
  console.log('\n[4] 正常发送');
  await resetMock();
  const r1 = await browser.sendMessage('小明', '续火花 测试一下');
  check('发送成功', r1.ok === true, JSON.stringify(r1));
  // 真实页面靠「气泡数增长」确认发送，模拟页必须带 data-e2e="msg-item-content" 才能覆盖这条主路径。
  // 若哪天模拟页结构退化，verified 会变回 false —— 这里卡住它，避免静默失去覆盖。
  check('确认走的是气泡增长验证（非兜底）', r1.verified === true, JSON.stringify(r1));
  let got = await receivedMock();
  check('服务端收到 1 条', got.length === 1, JSON.stringify(got));
  check('收件人是「小明」', got[0] && got[0].to === '小明');
  check('内容正确', got[0] && got[0].text === '续火花 测试一下', got[0] && got[0].text);

  // ---------------------------------------------------------- 5. 换一个好友
  console.log('\n[5] 换好友发送（验证会话切换）');
  await resetMock();
  const r2 = await browser.sendMessage('陈十二', '晚安');
  check('发送成功', r2.ok === true, JSON.stringify(r2));
  check('切换会话后仍能正向验证', r2.verified === true, JSON.stringify(r2));
  got = await receivedMock();
  check('收件人是「陈十二」', got[0] && got[0].to === '陈十二', JSON.stringify(got));

  // ------------------------------------------------- 5b. 输入框残留零宽字符
  // 真实抖音发完会在输入框留下 U+200B。若判定只看「输入框是否清空」，就会误报失败
  // （这正是 2026-10-30 真机踩到的坑），所以必须靠气泡增长来确认。
  console.log('\n[5b] 发送后输入框残留零宽字符，不应误判失败');
  await resetMock();
  const rZw = await browser.sendMessage('小明', 'ZWSP 残留测试');
  check('零宽残留时仍判定成功', rZw.ok === true, JSON.stringify(rZw));
  check('零宽残留时正向验证通过', rZw.verified === true, JSON.stringify(rZw));
  got = await receivedMock();
  check('消息确实发出去了', got.length === 1 && got[0].text === 'ZWSP 残留测试', JSON.stringify(got));

  // ---------------------------------------------------------- 6. 发送失败识别
  console.log('\n[6] 失败识别（页面提示「发送失败」）');
  await resetMock();
  const r3 = await browser.sendMessage('小明', 'FAIL 触发报错');
  check('识别为失败', r3.ok === false, JSON.stringify(r3));
  check('错误信息包含页面提示', (r3.error || '').includes('发送失败'), r3.error || '');
  got = await receivedMock();
  check('失败消息未被记录为已发送', got.length === 0, JSON.stringify(got));

  // ---------------------------------------------------------- 7. 不存在的好友
  console.log('\n[7] 不存在的好友');
  const r4 = await browser.sendMessage('查无此人', 'test');
  check('返回失败而不是抛异常', r4.ok === false, JSON.stringify(r4));

  // ---------------------------------------------------------- 8. 空消息
  console.log('\n[8] 空消息防护');
  await resetMock();
  const r5 = await browser.sendMessage('小明', '');
  const got5 = await receivedMock();
  check('空消息不会发出去', got5.length === 0, JSON.stringify(got5));

  // ---------------------------------------------------------- 9. 诊断接口
  console.log('\n[9] 诊断接口');
  const diag = await browser.diagnose();
  check('诊断返回 url', !!diag.url, diag.url);
  check('诊断能找到可编辑输入框', (diag.editable || []).length > 0, `editable=${(diag.editable || []).length}`);

  // ---------------------------------------------------------- 10. 登录状态缓存
  console.log('\n[10] 浏览器空闲关闭后仍能报出登录状态');
  const beforeClose = await browser.status();
  check('运行中不带缓存标记', beforeClose.loginCached === false, JSON.stringify(beforeClose.loginCached));
  await browser.close();
  const afterClose = await browser.status();
  check('关掉浏览器后仍判为已登录（用上次校验的缓存）', afterClose.loggedIn === true, JSON.stringify(afterClose));
  check('并明确标注这是缓存结果', afterClose.loginCached === true);
  check('缓存里带着上次校验时间', !!afterClose.loginCheckedAt, afterClose.loginCheckedAt);
  check('未运行时不再读 cookie', Object.keys(afterClose.cookies || {}).length === 0);
  await browser.logout().catch(() => {});
  const afterLogout = await browser.status();
  check('退出登录后缓存被清成未登录', afterLogout.loggedIn === false, JSON.stringify(afterLogout));

  // ---------------------------------------------------------- 收尾
  console.log(`\n== 结果：通过 ${pass} / 失败 ${fail} ==\n`);
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e);
  browser.close().catch(() => {});
  process.exit(1);
});
