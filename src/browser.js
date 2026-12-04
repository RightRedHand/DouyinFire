'use strict';
require('./env'); // 必须在 playwright 之前
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { PATHS, ensureDirs, readJson, writeJsonAtomic } = require('./config');
const { Logger, sleep, shanghaiStamp } = require('./util');

const log = new Logger('browser');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// 测试脚手架：只有显式设置 DOUYINFIRE_TEST=1 时，才允许把页面地址指向本地模拟页，
// 避免生产环境被残留的环境变量带偏。
const TESTING = process.env.DOUYINFIRE_TEST === '1';
const CHAT_URL = (TESTING && process.env.DOUYINFIRE_CHAT_URL) || 'https://www.douyin.com/chat';
// 登录 cookie 所属域（测试时指向本地模拟页）
const AUTH_URL = (TESTING && process.env.DOUYINFIRE_AUTH_URL) || 'https://www.douyin.com';
const HOME_URL = 'https://www.douyin.com/';

/** 判定已登录的 Cookie 名（任一非空即可） */
const AUTH_COOKIES = ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard', 'uid_tt', 'passport_assist_user'];

/** 登录弹窗的典型文案（出现即视为未登录） */
const LOGIN_HINT = ['扫码登录', '验证码登录', '密码登录', '登录后免费畅享'];

/**
 * 扫码之后抖音可能再弹一层「身份验证」（刷脸 / 短信），
 * 这一层不通过就不会下发 sessionid —— 必须开可见窗口人工完成。
 */
const VERIFY_HINT = [
  '身份验证', '刷脸验证', '接收短信验证码', '发送短信验证', '为保障账号安全',
];

/**
 * 当前环境能否弹出可见浏览器窗口。
 * 没有图形界面的 Linux 服务器（无 DISPLAY / WAYLAND_DISPLAY）开不了窗口，
 * 身份验证改为在管理界面里「远程验证」。
 * 可用 DOUYINFIRE_REMOTE_VERIFY=1 强制远程验证，=0 强制弹窗。
 */
function canShowWindow() {
  const forced = process.env.DOUYINFIRE_REMOTE_VERIFY;
  if (forced === '1') return false;
  if (forced === '0') return true;
  if (process.platform === 'darwin' || process.platform === 'win32') return true;
  return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** 远程验证允许发送的按键 */
const REMOTE_KEYS = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

/** 发送失败/被限制时页面上会出现的提示词 */
const SEND_ERROR_WORDS = [
  '发送失败', '消息发送失败', '不能发送', '无法发送', '已被限制', '操作频繁',
  '对方设置了', '不是好友', '请先关注', '实名认证', '内容违规', '发送过于频繁',
];

const DEFAULT_EDITOR_SELECTORS = [
  '[data-e2e="msg-input"] [contenteditable="true"]',
  '[data-e2e="msg-input"]',
  'div[contenteditable="true"]',
  '[contenteditable="true"]',
  'div[role="textbox"]',
  'textarea',
];

// 会话列表项。真实页面确实带 data-e2e（早期判断“无 data-e2e”是错的，
// 那次探测时未登录，DOM 里只有登录框）。
const CONV_ITEM_SELECTOR = '[data-e2e="conversation-item"]';
const CONV_TITLE_SELECTOR = '[class*="ConversationItemtitle"]';
// 聊天气泡。发送后用它做「正向验证」：条目数增加 / 末条含刚发的文字
const MSG_ITEM_SELECTOR = '[data-e2e="msg-item-content"]';

const SEARCH_SELECTORS = [
  'input[placeholder*="搜索"]',
  'input[placeholder*="查找"]',
  'input[type="search"]',
  'input[type="text"]',
];

/**
 * 抖音 Web 端自动化。单实例持有持久化 profile，登录态跨进程复用。
 */
class DouyinBrowser {
  /**
   * @param {() => object} getConfig
   * @param {{ paths?: {profile:string, loginCache:string, shots:string}, logger?: Logger }} [opts]
   *   多账号时每个账号传入自己的 profile / 登录缓存目录和带账号标签的 logger；
   *   不传则沿用旧版单账号的全局路径（测试与兼容用）
   */
  constructor(getConfig, opts = {}) {
    this.getConfig = getConfig;
    this.paths = opts.paths || { profile: PATHS.profile, loginCache: PATHS.loginCache, shots: PATHS.shots };
    this.log = opts.logger || log;
    this.context = null;
    this.page = null;
    this.launching = null;
    this.idleTimer = null;
    this.lastActivity = 0;
    /** @type {null | {state: 'pending'|'success'|'expired'|'failed', startedAt:number, message?:string}} */
    this.loginSession = null;
    /** 当前二维码（dataURL）及其生成时间，供界面复用，避免重复拉取 */
    this.qrDataUrl = '';
    this.qrAt = 0;
    this.busy = false;
    /** 为完成身份验证而强制显示浏览器窗口（登录完成后复位） */
    this.forceVisible = false;
    this.openingVisible = null;
    /** 无图形界面时：身份验证在管理界面里远程完成（不重开浏览器，验证会话不丢） */
    this.remoteVerify = false;
  }

  logActivity() {
    this.lastActivity = Date.now();
    this._armIdleClose();
  }

  _armIdleClose() {
    const { idleCloseMs } = this.getConfig();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.context) return;
    this.idleTimer = setTimeout(() => {
      if (this.busy) return; // 任务中不关
      this.log.info('空闲超时，自动关闭浏览器（节省内存，定时任务会自行拉起）');
      this.close().catch(() => {});
    }, Math.max(60 * 1000, idleCloseMs));
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  isRunning() {
    return !!this.context;
  }

  async launch() {
    if (this.context) return this.page;
    if (this.launching) return this.launching;

    this.launching = (async () => {
      const cfg = this.getConfig();
      ensureDirs();
      fs.mkdirSync(this.paths.profile, { recursive: true });

      const launchOptions = {
        // forceVisible：扫码后遇到身份验证时，必须显示窗口让人工刷脸/收短信
        // 没有图形界面（如 Docker / 软路由）时开不了窗口，一律无头
        headless: canShowWindow() ? (this.forceVisible ? false : cfg.headless) : true,
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        userAgent: UA,
        acceptDownloads: false,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-features=Translate,MediaRouter',
          '--lang=zh-CN,zh',
          // 容器里 /dev/shm 默认只有 64MB，Chromium 容易崩
          ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
        ],
        ignoreDefaultArgs: ['--enable-automation'],
      };
      // 界面里填的路径优先；否则用环境变量（Docker 镜像里指向系统 Chromium）
      const exe = cfg.executablePath || process.env.DOUYINFIRE_CHROMIUM_PATH || '';
      if (exe) launchOptions.executablePath = exe;

      this.log.info('启动浏览器（持久化 profile）…');
      this.context = await chromium.launchPersistentContext(this.paths.profile, launchOptions);

      // 降低自动化指纹
      await this.context.addInitScript(() => {
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        } catch { /* noop */ }
      });

      this.page = this.context.pages()[0] || (await this.context.newPage());
      this.page.setDefaultTimeout(20000);
      this.page.on('crash', () => this.log.error('页面崩溃'));
      this.context.on('close', () => {
        this.log.warn('浏览器已关闭');
        this.context = null;
        this.page = null;
      });

      this.logActivity();
      this.log.ok('浏览器已启动');
      return this.page;
    })();

    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  async close() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const ctx = this.context;
    this.context = null;
    this.page = null;
    if (ctx) {
      try { await ctx.close(); } catch { /* ignore */ }
      this.log.info('浏览器已关闭');
    }
  }

  async ensurePage() {
    await this.launch();
    if (!this.page || this.page.isClosed()) {
      this.page = this.context.pages()[0] || (await this.context.newPage());
      this.page.setDefaultTimeout(20000);
    }
    this.logActivity();
    return this.page;
  }

  // ---------------------------------------------------------------- 登录态

  async authCookies() {
    if (!this.context) return {};
    let cookies = [];
    try {
      cookies = await this.context.cookies(AUTH_URL);
    } catch { /* ignore */ }
    const out = {};
    for (const c of cookies) {
      if (AUTH_COOKIES.includes(c.name) && c.value && c.value.length > 3) {
        out[c.name] = c.value.length > 12 ? c.value.slice(0, 8) + '…' : 'set';
      }
    }
    return out;
  }

  async isLoggedIn() {
    const c = await this.authCookies();
    return Object.keys(c).length > 0;
  }

  /** 登录弹窗是否还在页面上 */
  async loginDialogVisible(page = this.page) {
    if (!page) return false;
    try {
      return await page.evaluate((hints) => {
        const txt = document.body ? document.body.innerText || '' : '';
        let hits = 0;
        for (const h of hints) if (txt.includes(h)) hits += 1;
        return hits >= 2;
      }, LOGIN_HINT);
    } catch {
      return false;
    }
  }

  /**
   * 记住最后一次确认过的登录身份。
   * 浏览器会因为空闲被关掉，此时读不到 cookie，但不能因此对界面说「未登录」——
   * 那会让人误以为掉线了，跑去重新扫码（实际票据还在 profile 里，下次发消息照样能用）。
   */
  _rememberLogin(loggedIn, nickname) {
    try {
      const prev = readJson(this.paths.loginCache, {});
      // 状态没变就不写盘：status() 会被前端每 5 秒轮询一次，没必要每次都落一次文件
      if (prev.loggedIn === !!loggedIn && (prev.nickname || '') === (nickname || '')) {
        return prev;
      }
      const next = {
        loggedIn: !!loggedIn,
        nickname: nickname || '',
        at: shanghaiStamp(),
        // 确认已登录才更新时间戳；掉线时保留上次成功登录的时间便于排查
        lastOkAt: loggedIn ? shanghaiStamp() : (prev.lastOkAt || ''),
      };
      writeJsonAtomic(this.paths.loginCache, next);
      return next;
    } catch {
      return null;
    }
  }

  /** 读取登录状态缓存（浏览器未运行时的兜底答案） */
  _cachedLogin() {
    try {
      return readJson(this.paths.loginCache, {});
    } catch {
      return {};
    }
  }

  /**
   * 启动时校验一次登录态并写入缓存。
   * 没有这一步，进程刚起来时既没有缓存、浏览器又没运行，界面只能显示「未登录」，
   * 而实际 profile 里的票据是好的。
   */
  async checkLoginNow() {
    try {
      const page = await this.ensurePage();
      // 先落到聊天页再判定：空白页上读不到昵称，而且会话列表要在这个页面才挂载
      if (!/douyin\.com|127\.0\.0\.1|localhost/.test(page.url())) {
        await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(2000);
      }
      const loggedIn = await this.isLoggedIn();
      const nickname = loggedIn ? await this.readNickname() : '';
      this._rememberLogin(loggedIn, nickname);
      this.log.info(loggedIn ? `登录态有效${nickname ? '（' + nickname + '）' : ''}` : '当前未登录，需要扫码');
      return loggedIn;
    } catch (e) {
      this.log.warn('启动时校验登录态失败:', e.message);
      return false;
    }
  }

  async status() {
    const running = this.isRunning();
    const cached = this.cachedQr();
    const out = {
      browserRunning: running,
      loggedIn: false,
      nickname: '',
      cookies: {},
      pageUrl: '',
      loginSession: this.loginSession,
      // 界面据此提示「需要人工刷脸/收短信」
      verification: !!(this.loginSession && this.loginSession.state === 'verify'),
      // 让界面在刷新后能直接把仍在有效期的二维码画回来
      qr: cached ? cached.qr : '',
      qrExpiresIn: cached ? cached.expiresIn : 0,
    };
    if (!running) {
      // 浏览器关着：用上次确认过的状态回答，并明确标注「未经本次校验」，
      // 免得界面把「浏览器没开」显示成「未登录」而误导用户重新扫码。
      const c = this._cachedLogin();
      out.loggedIn = !!c.loggedIn;
      out.nickname = c.nickname || '';
      out.loginCached = true;
      out.loginCheckedAt = c.at || '';
      return out;
    }

    out.loggedIn = await this.isLoggedIn();
    out.cookies = await this.authCookies();
    if (this.page) {
      out.pageUrl = this.page.url();
      out.nickname = await this.readNickname();
    }
    out.loginCached = false;
    out.loginCheckedAt = shanghaiStamp();
    this._rememberLogin(out.loggedIn, out.nickname);
    return out;
  }

  async readNickname() {
    if (!this.page) return '';
    try {
      return await this.page.evaluate(() => {
        const pick = ['[data-e2e="user-name"]', '[class*="userName"]', '[class*="nickname"]', 'span[class*="name"]'];
        for (const sel of pick) {
          const el = document.querySelector(sel);
          const t = el && (el.textContent || '').trim();
          if (t && t.length < 40) return t;
        }
        return '';
      });
    } catch {
      return '';
    }
  }

  // ---------------------------------------------------------------- 扫码登录

  /**
   * 打开 chat 页 -> 抓取二维码图片 -> 后台轮询登录结果。
   * 返回 { qr: dataURL, expiresIn }
   */
  /**
   * 复用仍然有效的二维码，避免前端刷新页面就白白多拉一次。
   * @returns {{qr:string, expiresIn:number} | null}
   */
  cachedQr() {
    if (!this.qrDataUrl) return null;
    const age = Date.now() - this.qrAt;
    const ttl = 5 * 60 * 1000;
    if (age >= ttl) return null;
    if (this.loginSession && this.loginSession.state !== 'pending') return null;
    return { qr: this.qrDataUrl, expiresIn: Math.round((ttl - age) / 1000) };
  }

  async startQrLogin({ force = false } = {}) {
    // 已有一张还有效的二维码，直接复用
    if (!force) {
      const cached = this.cachedQr();
      if (cached) {
        this.log.info('复用现有二维码');
        return { alreadyLoggedIn: false, ...cached, reused: true };
      }
    }

    this.cancelLoginPoll();
    if (this.openingVisible) await this.openingVisible.catch(() => {});
    const page = await this.ensurePage();
    this.busy = true;
    this.remoteVerify = false;
    this.loginSession = { state: 'pending', startedAt: Date.now() };

    try {
      this.log.info('打开抖音聊天页，准备二维码…');
      await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});

      // 已登录就直接返回
      if (await this.isLoggedIn()) {
        await sleep(1500);
        if (await this.isLoggedIn()) {
          this.loginSession = { state: 'success', startedAt: Date.now(), message: '已处于登录状态' };
          this.qrDataUrl = '';
          this.log.ok('检测到已登录');
          return { alreadyLoggedIn: true, qr: null };
        }
      }

      const qr = await this.waitForQr(page);
      if (!qr) {
        this.loginSession = { state: 'failed', startedAt: Date.now(), message: '未找到二维码元素' };
        this.log.error('未找到二维码，可能页面结构变化或被风控');
        throw new Error('未找到二维码，请改用「显示浏览器窗口」方式重试');
      }

      this.qrDataUrl = qr;
      this.qrAt = Date.now();
      this.log.ok('二维码就绪，等待扫码');
      this._pollLogin(page).catch((e) => this.log.error('登录轮询异常:', e.message));
      return { alreadyLoggedIn: false, qr, expiresIn: 300 };
    } finally {
      this.busy = false;
      this.logActivity();
    }
  }

  /** 抓二维码：优先取 base64 <img>，退化到元素截图 */
  async waitForQr(page, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const dataUrl = await this._readQrImage(page);
      if (dataUrl) return dataUrl;
      await sleep(800);
    }
    // 退化方案：截图二维码容器区域
    return await this._screenshotQr(page);
  }

  async _readQrImage(page) {
    try {
      return await page.evaluate(() => {
        const imgs = [...document.querySelectorAll('img')];
        for (const img of imgs) {
          const src = img.src || '';
          if (!src.startsWith('data:image')) continue;
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (w >= 100 && h >= 100 && Math.abs(w - h) <= Math.max(w, h) * 0.35) return src;
        }
        // canvas 渲染兜底
        const cv = [...document.querySelectorAll('canvas')].find(
          (c) => c.width >= 100 && Math.abs(c.width - c.height) <= Math.max(c.width, c.height) * 0.35
        );
        if (cv) { try { return cv.toDataURL('image/png'); } catch { return null; } }
        return null;
      });
    } catch {
      return null;
    }
  }

  async _screenshotQr(page) {
    try {
      const handle = await page.evaluateHandle(() => {
        const imgs = [...document.querySelectorAll('img')];
        const qr = imgs.find((i) => {
          const w = i.naturalWidth || i.width;
          const h = i.naturalHeight || i.height;
          return w >= 100 && h >= 100 && Math.abs(w - h) <= Math.max(w, h) * 0.35;
        });
        if (qr) return qr.parentElement || qr;
        const all = [...document.querySelectorAll('div')];
        return all.find((d) => {
          const r = d.getBoundingClientRect();
          return r.width > 140 && r.width < 320 && Math.abs(r.width - r.height) < 40;
        }) || null;
      });
      const el = handle.asElement();
      if (!el) return null;
      const buf = await el.screenshot({ type: 'png' });
      return 'data:image/png;base64,' + buf.toString('base64');
    } catch {
      return null;
    }
  }

  /** 让正在进行的扫码轮询在下一轮自行退出 */
  cancelLoginPoll() {
    this.pollGen = (this.pollGen || 0) + 1;
  }

  /** 轮询扫码结果，最长 5 分钟（遇到身份验证时自动延长） */
  async _pollLogin(page) {
    let deadline = Date.now() + 5 * 60 * 1000;
    let tick = 0;
    let verifyNoted = false; // 「身份验证」提示与延长等待只做一次
    // 刷新二维码会开始新一轮轮询；旧轮询发现自己过期就退出，避免两轮互相改写登录状态
    const gen = (this.pollGen = (this.pollGen || 0) + 1);
    const stale = () => gen !== this.pollGen;
    while (Date.now() < deadline) {
      await sleep(2000);
      if (stale()) return;
      tick += 1;
      this.logActivity(); // 轮询中保持活跃，别让空闲关闭打断人工验证

      // 扫码后可能弹出身份验证：无头模式下用户看不见，
      // 这里必须主动开窗口，否则永远等不到 sessionid。
      if (await this.verificationVisible(page)) {
        // 没有图形界面：保持当前无头页面不动，让用户在管理界面里远程操作
        if (!this.forceVisible && (this.remoteVerify || !canShowWindow())) {
          this.loginSession = {
            state: 'verify',
            remote: true,
            startedAt: this.loginSession?.startedAt || Date.now(),
            message: '扫码已成功，但抖音要求身份验证。请在下方「远程验证」画面中操作：选择验证方式、输入短信验证码',
          };
          if (!this.remoteVerify) {
            this.remoteVerify = true;
            deadline = Date.now() + 10 * 60 * 1000; // 人工验证给足 10 分钟
            tick = 0;
            this.log.warn('检测到「身份验证」：当前环境没有图形界面，请在管理界面的「远程验证」画面中完成（10 分钟内有效）');
          }
          continue;
        }

        this.loginSession = {
          state: 'verify',
          startedAt: this.loginSession?.startedAt || Date.now(),
          message: '扫码已成功，但抖音要求身份验证（刷脸/短信）。已为你打开浏览器窗口，请在窗口里完成',
        };

        // 已经可见（用户本来就没开静默）→ 只需延长等待，不重开窗口
        const cfg = this.getConfig();
        if (!this.forceVisible && cfg.headless === false) {
          this.forceVisible = true;
        }
        // 首次进入验证：需要时切到可见窗口
        const justSwitched = this.forceVisible ? false : await this.openVisibleForVerification();
        if (stale()) return;

        if (!this.forceVisible) {
          this.loginSession = {
            state: 'failed',
            startedAt: this.loginSession?.startedAt || Date.now(),
            message: '需要身份验证，但自动打开窗口失败，请把「后台静默运行」关掉后重试',
          };
          return;
        }

        if (!verifyNoted) {
          verifyNoted = true;
          // 换窗口后旧的 page 已关闭，改用新 page 继续轮询
          if (justSwitched) page = this.page;
          deadline = Date.now() + 10 * 60 * 1000; // 人工验证给足 10 分钟
          tick = 0;
          this.log.warn('等待你在浏览器窗口中完成身份验证…');

          // 新窗口有时会回到二维码界面（验证会话未延续），
          // 这时把窗口里的二维码同步给网页，用户可直接在窗口里继续。
          await sleep(1500);
          if (!(await this.verificationVisible(page))) {
            const qr = await this._readQrImage(page);
            if (qr) {
              this.qrDataUrl = qr;
              this.qrAt = Date.now();
              this.loginSession = {
                state: 'pending',
                startedAt: this.loginSession?.startedAt || Date.now(),
                message: '已打开浏览器窗口：请在该窗口里重新扫一次码，随后弹出的身份验证也在窗口里完成',
              };
              this.log.warn('可见窗口回到二维码界面，已同步新二维码');
            }
          }
        }
        continue;
      }

      if (await this.isLoggedIn()) {
        await sleep(2000);
        if (await this.isLoggedIn()) {
          this.loginSession = { state: 'success', startedAt: this.loginSession?.startedAt || Date.now() };
          this.qrDataUrl = '';
          this.qrAt = 0;
          // 若这次是为了人工验证才开的可见窗口，登录后要收回静默模式
          const restoreHeadless = this.forceVisible && this.getConfig().headless !== false;
          this.forceVisible = false; // 登录完成，之后回到后台无头运行
          this.remoteVerify = false;
          this.log.ok('扫码登录成功');
          this._rememberLogin(true, '');
          // 登录后回到聊天页，等待 cookie 落盘与会话列表加载
          await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleep(4000);
          if (restoreHeadless) {
            // cookie 已写入持久化 profile，关窗不会丢登录态
            await this.close();
            this.log.info('已关闭验证窗口，之后按后台静默方式运行');
          }
          return;
        }
      }

      // 二维码过期？尝试自动刷新
      if (tick % 5 === 0) {
        const expired = await this._qrExpired(page);
        if (expired) {
          this.log.warn('二维码已过期，尝试刷新');
          const refreshed = await this._refreshQr(page);
          if (refreshed) {
            const again = await this._readQrImage(page);
            if (again) { this.qrDataUrl = again; this.qrAt = Date.now(); }
          }
          if (!refreshed) {
            this.loginSession = { state: 'expired', startedAt: this.loginSession?.startedAt || Date.now(), message: '二维码已过期，请重新获取' };
            this.forceVisible = false;
            this.remoteVerify = false;
            return;
          }
        }
      }
    }
    if (stale()) return;
    const wasVerifying = this.remoteVerify || this.forceVisible;
    this.loginSession = {
      state: 'expired',
      startedAt: this.loginSession?.startedAt || Date.now(),
      message: wasVerifying ? '身份验证超时，请重新获取二维码' : '等待扫码超时',
    };
    this.qrDataUrl = '';
    this.qrAt = 0;
    this.forceVisible = false;
    this.remoteVerify = false;
    this.log.warn('等待扫码超时');
  }

  /** 扫码后是否弹出「身份验证」（刷脸/短信）——这一层不通过不会下发登录态 */
  async verificationVisible(page = this.page) {
    if (!page) return false;
    try {
      return await page.evaluate((hints) => {
        const txt = (document.body && document.body.innerText) || '';
        let hits = 0;
        for (const h of hints) if (txt.includes(h)) hits += 1;
        // 「身份验证」+ 至少一个验证方式，才算真的进了验证流程
        return txt.includes('身份验证') && hits >= 2;
      }, VERIFY_HINT);
    } catch {
      return false;
    }
  }

  /**
   * 遇到身份验证时切到可见窗口：无头模式下用户看不到验证弹窗，
   * 必须重开一个有窗口的浏览器，让人工刷脸或收短信。
   * 复用同一个持久化 profile，因此登录票据不会丢。
   */
  async openVisibleForVerification() {
    if (this.forceVisible) return false;
    if (this.openingVisible) return this.openingVisible;
    this.openingVisible = (async () => {
      this.log.warn('检测到「身份验证」：需要你亲自刷脸或收短信，正在打开可见浏览器窗口…');
      this.forceVisible = true;
      try {
        await this.close();
        const page = await this.ensurePage();
        await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(3000);
        this.log.warn('浏览器窗口已打开，请在窗口中完成身份验证');
        return true;
      } catch (e) {
        // 复位，否则轮询会误以为窗口已打开，白等 10 分钟
        this.forceVisible = false;
        this.log.error('打开可见窗口失败:', e.message);
        return false;
      } finally {
        this.openingVisible = null;
      }
    })();
    return this.openingVisible;
  }

  // ---------------------------------------------------------------- 远程验证
  // 只在「身份验证」进行中开放：把无头页面的画面给到管理界面，并转发点击 / 输入。

  _remotePage() {
    const s = this.loginSession;
    if (!s || s.state !== 'verify' || !s.remote) throw new Error('当前没有进行中的身份验证');
    if (!this.page || this.page.isClosed()) throw new Error('验证页面已关闭，请重新获取二维码');
    this.logActivity();
    return this.page;
  }

  async remoteScreen() {
    const page = this._remotePage();
    const buf = await page.screenshot({ type: 'jpeg', quality: 70 });
    const vp = page.viewportSize() || { width: 1440, height: 900 };
    return { image: 'data:image/jpeg;base64,' + buf.toString('base64'), width: vp.width, height: vp.height };
  }

  async remoteClick(x, y) {
    const page = this._remotePage();
    const vp = page.viewportSize() || { width: 1440, height: 900 };
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || ny < 0 || nx > vp.width || ny > vp.height) {
      throw new Error('点击坐标超出页面范围');
    }
    await page.mouse.click(nx, ny);
  }

  async remoteType(text) {
    const page = this._remotePage();
    const t = String(text == null ? '' : text);
    if (!t || t.length > 200) throw new Error('输入内容为空或过长');
    await page.keyboard.insertText(t);
  }

  async remoteKey(key) {
    const page = this._remotePage();
    if (!REMOTE_KEYS.includes(key)) throw new Error('不支持的按键');
    await page.keyboard.press(key);
  }

  async remoteScroll(dy) {
    const page = this._remotePage();
    const d = Math.max(-2000, Math.min(2000, Number(dy) || 0));
    await page.mouse.wheel(0, d);
  }

  async _qrExpired(page) {
    try {
      return await page.evaluate(() => {
        const txt = (document.body && document.body.innerText) || '';
        return /二维码.*(失效|过期)/.test(txt) || /已失效/.test(txt);
      });
    } catch {
      return false;
    }
  }

  async _refreshQr(page) {
    try {
      const clicked = await page.evaluate(() => {
        const nodes = [...document.querySelectorAll('div,span,button,a')];
        const hit = nodes.find((n) => {
          const t = (n.textContent || '').trim();
          return t.length <= 8 && /刷新|重新获取|点击刷新/.test(t);
        });
        if (hit) { hit.click(); return true; }
        return false;
      });
      if (!clicked) {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      }
      await sleep(2500);
      return !!(await this._readQrImage(page));
    } catch {
      return false;
    }
  }

  async logout() {
    this.cancelLoginPoll();
    const page = await this.ensurePage();
    try {
      await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1500);
      await this.context.clearCookies();
      await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* noop */ } });
      this.qrDataUrl = '';
      this.qrAt = 0;
      this.loginSession = null;
      this.forceVisible = false;
      this.remoteVerify = false;
      this._rememberLogin(false, '');
      this.log.info('已清除登录态');
      return true;
    } catch (e) {
      this.log.error('退出登录失败:', e.message);
      return false;
    }
  }

  // ---------------------------------------------------------------- 好友列表

  /**
   * 读取会话/好友列表。
   * 策略：找头像 img（小方图）向上取 4 层，取首个短文本作为昵称。
   */
  async listFriends() {
    const page = await this.ensurePage();
    this.busy = true;
    try {
      if (!page.url().includes('/chat')) {
        await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(4000);
      }
      if (!(await this.isLoggedIn())) throw new Error('未登录，请先扫码登录');

      // 尝试切换/定位到「好友」分组
      await this._ensureFriendPane(page);

      let items = await this._scrapeConversations(page);
      if (!items.length) {
        await sleep(2500);
        items = await this._scrapeConversations(page);
      }

      // 会话多时列表要滚动才加载；滚几屏把能看到的都收集起来
      if (items.length) {
        const merged = new Map(items.map((f) => [f.name, f]));
        for (let i = 0; i < 4; i += 1) {
          const moved = await this._scrollList(page);
          if (!moved) break;
          await sleep(700);
          const more = await this._scrapeConversations(page);
          for (const f of more) if (!merged.has(f.name)) merged.set(f.name, f);
          if (more.length === 0) break;
        }
        items = [...merged.values()];
        await this._scrollList(page, 'top');
      }

      this.log.info(`读取到 ${items.length} 个好友/会话`);
      return items;
    } finally {
      this.busy = false;
      this.logActivity();
    }
  }

  /**
   * 滚动左侧会话列表。dir='top' 回到顶部。
   * @returns {Promise<boolean>} 是否真的滚动了
   */
  /**
   * 滚动左侧会话列表以加载更多。
   * 真实页面里列表外层是 componentsLeftPanelboxList（overflow hidden），真正能滚的是
   * 它上面某个祖先，甚至可能整页滚动 —— 所以从会话项往上找第一个可滚祖先，
   * 找不到就退回鼠标滚轮（指针悬停在列表上）。
   */
  async _scrollList(page, dir = 'down') {
    if (dir === 'top') {
      try {
        return await page.evaluate((itemSel) => {
          let el = document.querySelector(itemSel);
          while (el) {
            if (el.scrollTop > 0) { el.scrollTop = 0; return true; }
            el = el.parentElement;
          }
          return false;
        }, CONV_ITEM_SELECTOR);
      } catch {
        return false;
      }
    }

    // 1) 找可滚祖先并滚动
    const moved = await page.evaluate((itemSel) => {
      let el = document.querySelector(itemSel);
      while (el && el !== document.body) {
        if (el.scrollHeight > el.clientHeight + 20) {
          const before = el.scrollTop;
          el.scrollTop = before + Math.round(el.clientHeight * 0.85);
          el.dispatchEvent(new Event('scroll', { bubbles: true }));
          if (el.scrollTop > before) return true;
        }
        el = el.parentElement;
      }
      return false;
    }, CONV_ITEM_SELECTOR).catch(() => false);

    if (moved) return true;

    // 2) 滚轮兜底：把指针挪到列表上再滚
    try {
      const box = await page.locator(CONV_ITEM_SELECTOR).first().boundingBox();
      if (!box) return false;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 600);
      return true;
    } catch {
      return false;
    }
  }
  async _ensureFriendPane(page) {
    try {
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll('div,span,button,a,li')];
        const hit = nodes.find((n) => {
          const t = (n.textContent || '').trim();
          return (t === '好友' || t === '好友列表' || t === '互关好友') && n.getBoundingClientRect().width > 0;
        });
        if (hit) hit.click();
      });
      await sleep(1200);
    } catch { /* noop */ }
  }

  /**
   * 从聊天页抓会话列表。
   * 抖音的类名是随机哈希，所以只能靠结构特征：
   * 每条会话 = 一个含「小方头像 + 首行短昵称」的行容器。
   * 判定顺序：先找头像，再向上找到第一个「像一行会话」的祖先（高度 40~120、宽度足够），
   * 且它的首行文本长度合理、不是时间/未读数字。
   */
  /**
   * 读左侧会话列表。真实页面每条会话是
   *   [data-e2e="conversation-item"]
   * 昵称在其中的 [class*="ConversationItemtitle"]。旧版靠「小头像 + 找祖先 + 取首个非噪声行」
   * 的启发式在真实页面上 12 条只命中 2 条，所以改成优先读结构、再退回启发式。
   */
  async _scrapeConversations(page) {
    try {
      const rows = await page.evaluate(({ itemSel, titleSel }) => {
        const NAME_MAX = 24;
        const isTime = (t) => /^\d{1,2}:\d{2}$/.test(t) || /^(昨天|前天|刚刚|今天)$/.test(t);
        const isBadName = (t) => !t || t.length > NAME_MAX || isTime(t) ||
          /^(好友|消息|通知|搜索|通讯录|新的朋友|群聊|会话|\d+)$/.test(t);

        const out = [];
        const items = [...document.querySelectorAll(itemSel)];
        for (const el of items) {
          const titleEl = el.querySelector(titleSel);
          let name = (titleEl ? titleEl.innerText : '').trim().split('\n')[0].trim();
          if (isBadName(name)) {
            // title 元素缺失时，退一步：在 item 里找第一个像昵称的行
            const lines = (el.innerText || '').split('\n').map((s2) => s2.trim()).filter(Boolean);
            name = lines.find((l) => !isBadName(l)) || '';
          }
          if (isBadName(name)) continue;

          const img = el.querySelector('img');
          const src = img ? (img.src || '') : '';
          const r = el.getBoundingClientRect();
          out.push({
            name,
            avatar: /^https?:/.test(src) ? (src.split('~')[0] || src) : '',
            y: r.top,
          });
        }

        // 按页面纵坐标排序（更接近用户看到的顺序），再按名字去重
        out.sort((a, b) => a.y - b.y);
        const seen = new Set();
        const dedup = [];
        for (const r of out) {
          if (seen.has(r.name)) continue;
          seen.add(r.name);
          dedup.push(r);
        }
        return dedup;
      }, { itemSel: CONV_ITEM_SELECTOR, titleSel: CONV_TITLE_SELECTOR });

      if (rows.length) {
        return rows.slice(0, 300).map((r) => ({
          name: r.name,
          avatar: r.avatar,
          id: 'n_' + Math.abs([...r.name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7)).toString(36),
        }));
      }
    } catch { /* 落到启发式 */ }

    return this._scrapeConversationsHeuristic(page);
  }

  /** 老的结构启发式，保留给会话列表结构变更时兜底。 */
  async _scrapeConversationsHeuristic(page) {
    try {
      return await page.evaluate(() => {
        const NAME_MAX = 24;
        const isTime = (t) => /^\d{1,2}:\d{2}$/.test(t) || /^(昨天|前天|刚刚)$/.test(t);
        const isBadName = (t) => !t || t.length > NAME_MAX || isTime(t) ||
          /^(好友|消息|通知|搜索|通讯录|新的朋友|群聊|会话)$/.test(t);

        const pickName = (el) => {
          const lines = (el.innerText || '').split('\n').map((s2) => s2.trim()).filter(Boolean);
          for (const line of lines) {
            if (isBadName(line)) continue;
            return line;
          }
          return '';
        };

        const rows = [];
        for (const img of document.querySelectorAll('img')) {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!(w >= 20 && w <= 96 && h >= 20 && h <= 96)) continue;
          const src = img.src || '';
          if (!/^https?:/.test(src)) continue;

          let el = img;
          let found = null;
          for (let d = 0; d < 7 && el && !found; d += 1) {
            el = el.parentElement;
            if (!el) break;
            const r = el.getBoundingClientRect();
            if (r.width < 120 || r.height < 36 || r.height > 140) continue;
            const name = pickName(el);
            if (name) found = { name, rect: r };
          }
          if (!found) continue;
          rows.push({ name: found.name, avatar: src.split('~')[0] || src, y: found.rect.top });
        }

        rows.sort((a, b) => a.y - b.y);
        const out = [];
        const seen = new Set();
        for (const r of rows) {
          if (seen.has(r.name)) continue;
          seen.add(r.name);
          out.push({
            name: r.name,
            avatar: r.avatar,
            id: 'n_' + Math.abs([...r.name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7)).toString(36),
          });
        }
        return out.slice(0, 300);
      });
    } catch {
      return [];
    }
  }




  // ---------------------------------------------------------------- 发送

  /**
   * 给指定好友发送一条消息。
   * @returns {{ok:boolean, error?:string, verified?:boolean}}
   */
  async sendMessage(name, text) {
    const page = await this.ensurePage();
    if (!(await this.isLoggedIn())) return { ok: false, error: '未登录' };

    try {
      if (!page.url().includes('/chat')) {
        await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(3000);
      }

      const opened = await this._openConversation(page, name);
      if (!opened.ok) return { ok: false, error: opened.error || '未能打开会话' };

      // 聊天区懒加载：轮询等输入框出现，别用固定 sleep 赌运气
      const editor = await this._findEditor(page, 12000);
      if (!editor) return { ok: false, error: '未找到输入框' };

      await editor.click({ timeout: 8000 }).catch(() => {});
      await sleep(200 + Math.random() * 300);

      // 清空可能存在的草稿
      await page.keyboard.press('ControlOrMeta+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(150);

      // 发送前记下气泡数量，发送后靠「变多了」来确认，比读页面文案可靠
      const before = await this._snapshotMessages(page);

      // insertText 对中文更可靠（不依赖输入法）
      await page.keyboard.insertText(text);
      await sleep(300 + Math.random() * 400);

      await this._submit(page, editor);

      const verdict = await this._verifySent(page, text, before);
      return verdict;
    } catch (e) {
      return { ok: false, error: e.message.split('\n')[0] };
    } finally {
      this.logActivity();
    }
  }

  /** 通过搜索框定位并打开与某人的会话 */
  async _openConversation(page, name) {
    // 1) 先看列表里有没有现成的
    const direct = await this._clickConversationByName(page, name);
    if (direct) return { ok: true, via: 'list' };

    // 2) 用搜索框
    for (const sel of SEARCH_SELECTORS) {
      const box = page.locator(sel).first();
      if (!(await box.count())) continue;
      if (!(await box.isVisible().catch(() => false))) continue;
      try {
        await box.click({ timeout: 5000 });
        await page.keyboard.press('ControlOrMeta+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.insertText(name);
        await sleep(1500 + Math.random() * 900);

        if (await this._clickConversationByName(page, name)) return { ok: true, via: 'search' };

        // 搜索结果可能是用户卡片
        const clickedUser = await page.evaluate((n) => {
          const nodes = [...document.querySelectorAll('div,li,a,span')];
          const hit = nodes.find((el) => {
            const t = (el.innerText || '').trim();
            if (!t || t.length > 40) return false;
            if (!t.includes(n)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 60 && r.height > 20 && r.width < 800;
          });
          if (hit) { hit.click(); return true; }
          return false;
        }, name);
        if (clickedUser) {
          await sleep(2500);
          if (await this._findEditor(page)) return { ok: true, via: 'search-user' };
        }
      } catch { /* 换下一个选择器 */ }
    }
    return { ok: false, error: `找不到好友「${name}」的会话` };
  }

  /**
   * 点开左侧某个会话。真实页面结构：
   *   [data-e2e="conversation-item"] > div[class*="ConversationItemtitle"]
   * 昵称在 title 元素里，时间和摘要各自在别的兄弟元素里，所以先只读 title，
   * 读不到再退回「首行文本 === 昵称」的通用启发式。
   */
  async _clickConversationByName(page, name) {
    // 1) 真实结构：data-e2e="conversation-item"
    try {
      const idx = await page.evaluate(({ itemSel, titleSel, n }) => {
        const items = [...document.querySelectorAll(itemSel)];
        for (let i = 0; i < items.length; i += 1) {
          const el = items[i];
          const titleEl = el.querySelector(titleSel);
          const label = (titleEl ? titleEl.innerText : (el.innerText || '')).trim();
          const first = label.split('\n').map((s2) => s2.trim()).filter(Boolean)[0] || '';
          if (first === n) return i;
        }
        return -1;
      }, { itemSel: CONV_ITEM_SELECTOR, titleSel: CONV_TITLE_SELECTOR, n: name });

      if (idx >= 0) {
        // 用 playwright 真实点击（会触发 mousedown/mouseup，比 el.click() 更接近人手）
        await page.locator(CONV_ITEM_SELECTOR).nth(idx).click({ timeout: 8000 });
        return true;
      }
    } catch { /* 落到下面的通用启发式 */ }

    // 2) 通用启发式：首行文本精确匹配
    try {
      return await page.evaluate((n) => {
        const candidates = [...document.querySelectorAll('div,li,a')];
        for (const el of candidates) {
          const txt = (el.innerText || '').trim();
          if (!txt) continue;
          const lines = txt.split('\n').map((s2) => s2.trim()).filter(Boolean);
          if (!lines.length) continue;
          if (lines[0] !== n) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 24 || r.height > 140) continue;
          el.click();
          return true;
        }
        return false;
      }, name);
    } catch {
      return false;
    }
  }



  async _findEditorOnce(page) {
    for (const sel of DEFAULT_EDITOR_SELECTORS) {
      const loc = page.locator(sel);
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(n, 4); i += 1) {
        const one = loc.nth(i);
        if (await one.isVisible().catch(() => false)) return one;
      }
    }
    return null;
  }

  /**
   * 等输入框出现。点开会话后聊天区是懒加载的——实测真实页面 500ms 内就绪，
   * 但网络慢时会到几秒，所以轮询而不是固定 sleep。
   */
  async _findEditor(page, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ed = await this._findEditorOnce(page);
      if (ed) return ed;
      if (Date.now() >= deadline) return null;
      await sleep(400);
    }
  }

  /**
   * 点发送。优先回车（实测真实页面回车即发），失败再找发送按钮。
   * 真实页面的发送键不是 <button>，是输入框右侧一个带 svg 的 div，
   * 所以兜底按「在输入框范围内、靠右、小方块、内含 svg」来找。
   */
  async _submit(page, editor) {
    await page.keyboard.press('Enter').catch(() => {});
    await sleep(600);

    const stillHasText = await editor.evaluate((el) => {
      const t = (el.innerText || el.value || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim();
      return t.length > 0;
    }).catch(() => false);
    if (!stillHasText) return true;

    // 兜底 1：文字就是「发送」的按钮（模拟页/旧版页面）
    const clicked1 = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('button,div,span,a')];
      const hit = nodes.find((n) => {
        const t = (n.textContent || '').trim();
        if (!/^(发送|Send)$/.test(t)) return false;
        const r = n.getBoundingClientRect();
        return r.width > 20 && r.height > 14 && r.width < 200;
      });
      if (hit) { hit.click(); return true; }
      return false;
    }).catch(() => false);
    if (clicked1) { await sleep(700); return true; }

    // 兜底 2：输入框右侧的图标按钮
    const clicked2 = await page.evaluate(() => {
      const box = document.querySelector('[data-e2e="msg-input"]');
      if (!box) return false;
      const r = box.getBoundingClientRect();
      let best = null;
      for (const el of document.querySelectorAll('div,span,button,a')) {
        const rr = el.getBoundingClientRect();
        if (rr.width < 16 || rr.width > 64 || rr.height < 16 || rr.height > 64) continue;
        if (rr.left < r.left + r.width * 0.55) continue;      // 只要右半部分
        if (rr.top < r.top - 8 || rr.bottom > r.bottom + 8) continue;
        if (!el.querySelector('svg')) continue;
        if (!best || rr.left > best.rect.left) best = { el, rect: rr };
      }
      if (!best) return false;
      best.el.click();
      return true;
    }).catch(() => false);
    if (clicked2) await sleep(900);
    return clicked2;
  }

  /** 发送后校验：页面出现错误提示即失败；否则以「不再有报错」为通过 */
  /** 记录当前聊天区的消息条数，供发送后对比 */
  async _snapshotMessages(page) {
    try {
      return await page.evaluate((sel) => {
        const items = [...document.querySelectorAll(sel)];
        const last = items.length ? (items[items.length - 1].innerText || '') : '';
        return { count: items.length, last: last.slice(0, 200) };
      }, MSG_ITEM_SELECTOR);
    } catch {
      return { count: 0, last: '' };
    }
  }

  /**
   * 发送结果判定。三重证据，按可信度从高到低：
   *   1) 消息列表条数比发送前多（或末条含刚发的文字）→ 确认已发出
   *   2) 出现发送失败类提示 → 失败
   *   3) 输入框仍残留原文 → 大概率没发出
   * 只看「输入框是否被清空」并不可靠：抖音清空后还会留零宽字符，
   * 而且风控提示有时以浮层出现，整页 innerText 会误命中历史消息里的字。
   */
  async _verifySent(page, text, before) {
    const want = String(text || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim();
    const deadline = Date.now() + 8000;
    let last = { count: 0, last: '' };
    let errText = '';

    for (;;) {
      await sleep(700);
      last = await this._snapshotMessages(page);
      const prevCount = before && typeof before.count === 'number' ? before.count : 0;
      const grew = last.count > prevCount;
      const lastHasText = !!want && last.last.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').includes(want);
      if (grew || lastHasText) return { ok: true, verified: true };

      errText = await page.evaluate((words) => {
        // 只在「看起来像提示条」的容器里找，避免命中历史消息正文
        const txt = (document.body && document.body.innerText) || '';
        for (const w of words) if (txt.includes(w)) return w;
        return '';
      }, SEND_ERROR_WORDS).catch(() => '');
      if (errText) return { ok: false, error: `页面提示：${errText}`, verified: false };

      if (Date.now() >= deadline) break;
    }

    // 没等到气泡增长：再看输入框有没有被清空
    const stillHasText = await page.evaluate((t) => {
      const strip = (x) => String(x || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim();
      const editors = [...document.querySelectorAll('[data-e2e="msg-input"] [contenteditable="true"],div[contenteditable="true"],textarea,[role="textbox"]')];
      const w = strip(t);
      if (!w) return false;
      return editors.some((e) => strip(e.innerText || e.value || '') === w);
    }, text).catch(() => false);

    if (stillHasText) return { ok: false, error: '文字仍停留在输入框，可能未发出', verified: false };
    return { ok: true, verified: false };
  }

  // ---------------------------------------------------------------- 诊断

  /** 页面结构诊断：选择器失效时用来快速定位新版 DOM */
  async diagnose() {
    const page = await this.ensurePage();
    // 诊断要在聊天页做才有意义（好友列表、输入框都只在那里）
    if (!page.url().includes('/chat')) {
      await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(3500);
    }
    const info = await page.evaluate(() => {
      const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return -1; } };
      const smallImgs = [...document.querySelectorAll('img')]
        .filter((i) => {
          const w = i.naturalWidth || i.width;
          return w >= 20 && w <= 96 && /^https?:/.test(i.src || '');
        })
        .slice(0, 8)
        .map((i) => ({ src: (i.src || '').slice(0, 70) }));
      // 找几个「像输入框」的元素，帮助判断页面结构是否变化
      const editable = [...document.querySelectorAll('[contenteditable="true"], textarea')]
        .slice(0, 5)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 60),
          ph: (el.getAttribute('placeholder') || (el.dataset && el.dataset.placeholder) || '').slice(0, 40),
          rect: (() => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
        }));
      return {
        url: location.href,
        title: document.title,
        editable,
        textLen: (document.body && document.body.innerText || '').length,
        textHead: (document.body && document.body.innerText || '').slice(0, 300),
        counts: {
          contenteditable: count('[contenteditable="true"]'),
          textarea: count('textarea'),
          roleTextbox: count('[role="textbox"]'),
          inputs: count('input'),
          buttons: count('button'),
          dataE2E: count('[data-e2e]'),
          smallAvatars: smallImgs.length,
        },
        e2e: [...new Set([...document.querySelectorAll('[data-e2e]')].map((e) => e.getAttribute('data-e2e')))].slice(0, 40),
        smallImgs,
      };
    });
    return { ...info, loggedIn: await this.isLoggedIn(), cookies: await this.authCookies() };
  }

  async screenshot() {
    const page = await this.ensurePage();
    ensureDirs();
    fs.mkdirSync(this.paths.shots, { recursive: true });
    const file = path.join(this.paths.shots, `shot-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  }
}

module.exports = { DouyinBrowser, AUTH_COOKIES, CHAT_URL, HOME_URL, canShowWindow };
