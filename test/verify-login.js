'use strict';
/**
 * 身份验证（刷脸/短信）识别与「自动切换可见窗口」回归测试。
 *
 * 背景：真实抖音在扫码成功后会再弹一层「身份验证」，这一层不通过
 * 就不会下发 sessionid。无头模式下用户看不到该弹窗，登录态永远不更新。
 * 本测试验证：能识别该页面，并把浏览器从无头切成可见窗口。
 *
 * 运行：node test/verify-login.js   （需先起 test/mock-chat.js）
 */
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MOCK_PORT = 8811;
const BASE = `http://127.0.0.1:${MOCK_PORT}`;

process.env.DOUYINFIRE_TEST = '1';
process.env.DOUYINFIRE_CHAT_URL = `${BASE}/chat`;
process.env.DOUYINFIRE_AUTH_URL = BASE;
process.env.DOUYINFIRE_DATA_DIR = path.join(ROOT, '.tmp-test-verify');

const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok, extra });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${extra ? ' — ' + extra : ''}`);
}

function startMock() {
  const child = spawn(process.execPath, [path.join(ROOT, 'test/mock-chat.js'), String(MOCK_PORT)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock 启动超时')), 10000);
    child.stdout.on('data', (b) => {
      if (String(b).includes('listening')) { clearTimeout(timer); resolve(child); }
    });
    child.on('error', reject);
  });
}

(async () => {
  const mock = await startMock();
  const { DouyinBrowser } = require(path.join(ROOT, 'src/browser.js'));
  const { ensureDirs } = require(path.join(ROOT, 'src/config.js'));
  ensureDirs();

  const cfg = { headless: true, executablePath: '', idleCloseMs: 600000 };
  const browser = new DouyinBrowser(() => cfg);

  try {
    console.log('\n[1] 身份验证页识别');
    const page = await browser.ensurePage();
    await page.goto(`${BASE}/verify`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
    check('检测到「身份验证」页面', (await browser.verificationVisible(page)) === true);

    await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
    check('聊天页不误判为身份验证', (await browser.verificationVisible(page)) === false);

    console.log('\n[2] 自动切换可见窗口');
    check('切换前 forceVisible 为 false', browser.forceVisible === false);
    const switched = await browser.openVisibleForVerification();
    check('openVisibleForVerification 返回 true', switched === true);
    check('切换后 forceVisible 为 true', browser.forceVisible === true);
    check('新窗口有活动页面', !!(browser.page && !browser.page.isClosed()));

    const again = await browser.openVisibleForVerification();
    check('已可见时不重复开窗', again === false);

    console.log('\n[3] status 暴露 verification 标记');
    browser.loginSession = { state: 'verify', startedAt: Date.now(), message: 'x' };
    const st = await browser.status();
    check('verification 为 true', st.verification === true);
    browser.loginSession = { state: 'pending', startedAt: Date.now() };
    const st2 = await browser.status();
    check('pending 时 verification 为 false', st2.verification === false);

    console.log('\n[4] 登录成功/退出后复位');
    browser.forceVisible = false;
    await browser.logout().catch(() => {});
    check('logout 后 forceVisible 为 false', browser.forceVisible === false);

    console.log('\n[5] 轮询中自动触发切换（模拟真实扫码后跳验证页）');
    browser.forceVisible = false;
    browser.loginSession = null;
    const p2 = await browser.ensurePage();
    await p2.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(300);
    // 直接驱动扫码流程的轮询（跳过重新取二维码）
    browser.loginSession = { state: 'pending', startedAt: Date.now() };
    const poll = browser._pollLogin(p2);
    await p2.waitForTimeout(2500);
    // 模拟「扫码成功后抖音跳到身份验证」
    await p2.goto(`${BASE}/verify`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      if (browser.forceVisible) break;
    }
    check('轮询检测到验证并切换可见窗口', browser.forceVisible === true);
    check('登录会话标记为 verify', !!(browser.loginSession && browser.loginSession.state === 'verify'));
    const st3 = await browser.status();
    check('status.verification 为 true', st3.verification === true);
    // 不 await poll：它的 deadline 是 10 分钟（为人工验证留的），
    // 这里直接结束进程即可，避免测试挂住。
    poll.catch(() => {});

    console.log('\n[6] 无图形界面：网页内远程验证（不重开浏览器）');
    process.env.DOUYINFIRE_REMOTE_VERIFY = '1';
    browser.cancelLoginPoll(); // 结束上一节遗留的轮询
    if (browser.openingVisible) await browser.openingVisible.catch(() => {});
    await new Promise((r) => setTimeout(r, 2500));
    await browser.close().catch(() => {});
    browser.forceVisible = false;
    browser.remoteVerify = false;
    browser.loginSession = null;
    const p3 = await browser.ensurePage();
    await p3.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    browser.loginSession = { state: 'pending', startedAt: Date.now() };
    const poll2 = browser._pollLogin(p3);
    await p3.waitForTimeout(500);
    await p3.goto(`${BASE}/verify`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    for (let i = 0; i < 15; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      if (browser.loginSession && browser.loginSession.remote) break;
    }
    check('进入远程验证模式', !!(browser.loginSession && browser.loginSession.state === 'verify' && browser.loginSession.remote));
    check('没有尝试弹窗', browser.forceVisible === false);
    check('仍是原来的页面（验证会话未丢）', browser.page === p3 && !p3.isClosed());

    const shot = await browser.remoteScreen();
    check('远程画面为 JPEG', /^data:image\/jpeg;base64,/.test(shot.image) && shot.width > 0, `${shot.width}x${shot.height}`);

    const box = await p3.locator('#optSms').boundingBox();
    await browser.remoteClick(box.x + box.width / 2, box.y + box.height / 2);
    await p3.waitForTimeout(300);
    check('远程点击生效（出现验证码输入框）', await p3.locator('#smsCode').isVisible());

    let rejected = false;
    try { await browser.remoteKey('Control+A'); } catch { rejected = true; }
    check('拒绝白名单外的按键', rejected);
    let outOfRange = false;
    try { await browser.remoteClick(99999, 5); } catch { outOfRange = true; }
    check('拒绝超出页面的坐标', outOfRange);

    await browser.remoteType('123456');
    await browser.remoteKey('Enter');
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      if (browser.loginSession && browser.loginSession.state === 'success') break;
    }
    check('远程输入验证码后登录成功', !!(browser.loginSession && browser.loginSession.state === 'success'),
      browser.loginSession && browser.loginSession.state);
    check('远程验证标记已复位', browser.remoteVerify === false);
    check('旧一轮轮询已自行退出（不再改写状态）', browser.pollGen >= 2);
    let closedAfter = false;
    try { await browser.remoteScreen(); } catch { closedAfter = true; }
    check('验证结束后远程接口关闭', closedAfter);
    await poll2.catch(() => {});
    delete process.env.DOUYINFIRE_REMOTE_VERIFY;
  } catch (e) {
    check('测试异常', false, e.message);
  } finally {
    await browser.close().catch(() => {});
    mock.kill('SIGTERM');
    const pass = results.filter((r) => r.ok).length;
    console.log(`\n结果：${pass}/${results.length} 通过`);
    process.exit(pass === results.length ? 0 : 1);
  }
})();
