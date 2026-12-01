'use strict';
const fs = require('fs');
const {
  accountPaths, loadAccounts, saveAccounts, newAccountId, ensureAccounts,
  loadAccountConfig, saveAccountConfig, loadAccountState, saveAccountState, removeAccountData,
} = require('./config');
const { Logger, shanghaiDate } = require('./util');
const { DouyinBrowser } = require('./browser');
const { Scheduler, runSendAll } = require('./scheduler');

const log = new Logger('accounts');

/**
 * 多账号运行时管理。
 *
 * 每个账号一套：独立浏览器 profile（登录态互不影响）、配置、状态、调度器。
 * 发送任务在账号之间全局串行——两个账号设了同一个时间，第二个会排队，
 * 避免同时开多个 Chromium 吃光内存，也避免多个号同一秒集中发消息。
 */
class AccountManager {
  constructor() {
    this.accounts = ensureAccounts();
    /** @type {Map<string, AccountRuntime>} */
    this.runtimes = new Map();
    this.sendChain = Promise.resolve();
    this.sendingId = null;
    for (const a of this.accounts) this._boot(a);
  }

  // ---------------------------------------------------------------- 查询
  list() { return this.accounts.slice(); }

  get(id) { return this.runtimes.get(id) || null; }

  /** 旧版 /api/* 路由与 CLI 使用的账号：列表第一个 */
  primary() { return this.runtimes.get(this.accounts[0].id); }

  nameOf(id) {
    const a = this.accounts.find((x) => x.id === id);
    return a ? a.name : id;
  }

  // ---------------------------------------------------------------- 生命周期
  _boot(account) {
    const { id } = account;
    const paths = accountPaths(id);
    fs.mkdirSync(paths.dir, { recursive: true });
    const accountName = () => this.nameOf(id);
    const mk = (tag) => new Logger(tag, { accountId: id, accountName });

    const rt = {
      id,
      paths,
      config: loadAccountConfig(id),
      state: loadAccountState(id),
      log: mk('task'),
    };
    rt.saveConfig = (cfg) => { rt.config = saveAccountConfig(id, cfg); return rt.config; };
    rt.browser = new DouyinBrowser(() => rt.config, { paths, logger: mk('browser') });
    rt.scheduler = new Scheduler({
      getConfig: () => rt.config,
      getState: () => rt.state,
      saveStateFn: (s) => { rt.state = saveAccountState(id, s); return rt.state; },
      runner: () => this._exclusive(rt, () => runSendAll({ browser: rt.browser, config: rt.config, logger: rt.log })),
      logger: mk('scheduler'),
    });
    this.runtimes.set(id, rt);
    return rt;
  }

  /** 让多个账号的发送任务排队执行 */
  async _exclusive(rt, fn) {
    const prev = this.sendChain;
    let release;
    this.sendChain = new Promise((r) => { release = r; });
    if (this.sendingId && this.sendingId !== rt.id) {
      rt.log.info(`账号「${this.nameOf(this.sendingId)}」正在发送，排队等待…`);
    }
    try {
      await prev;
      this.sendingId = rt.id;
      return await fn();
    } finally {
      this.sendingId = null;
      release();
    }
  }

  startAll() {
    for (const rt of this.runtimes.values()) rt.scheduler.start();
  }

  /**
   * 启动后逐个账号校验登录态并做补发检查。串行执行，避免同时拉起多个浏览器。
   * 多账号时校验完就关掉浏览器（登录状态已写入缓存，到点会自动拉起）。
   */
  async startupChecks() {
    const multi = this.runtimes.size > 1;
    for (const rt of [...this.runtimes.values()]) {
      if (!this.runtimes.has(rt.id)) continue; // 期间被删除
      // 从没登录过的新账号没有 profile，没必要拉起浏览器
      if (fs.existsSync(rt.paths.profile)) {
        await rt.browser.checkLoginNow().catch(() => {});
      }
      await rt.scheduler.catchUp().catch((e) => rt.log.error('补发检查失败:', e.message));
      if (multi && !rt.browser.loginSession && !rt.scheduler.running) {
        await rt.browser.close().catch(() => {});
      }
    }
  }

  async shutdown() {
    for (const rt of this.runtimes.values()) {
      rt.scheduler.stop();
      await rt.browser.close().catch(() => {});
    }
  }

  // ---------------------------------------------------------------- 增删改
  create(name) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('账号名称不能为空');
    if (this.accounts.some((a) => a.name === clean)) throw new Error(`已存在同名账号「${clean}」`);
    const id = newAccountId(this.accounts);
    const account = { id, name: clean, createdAt: new Date().toISOString() };
    saveAccountConfig(id, {});
    this.accounts = saveAccounts([...this.accounts, account]);
    const rt = this._boot(account);
    rt.scheduler.start();
    log.ok(`已添加账号「${clean}」`);
    return account;
  }

  rename(id, name) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('账号名称不能为空');
    const target = this.accounts.find((a) => a.id === id);
    if (!target) throw new Error('账号不存在');
    if (this.accounts.some((a) => a.id !== id && a.name === clean)) throw new Error(`已存在同名账号「${clean}」`);
    const old = target.name;
    this.accounts = saveAccounts(this.accounts.map((a) => (a.id === id ? { ...a, name: clean } : a)));
    log.info(`账号「${old}」已重命名为「${clean}」`);
    return this.accounts.find((a) => a.id === id);
  }

  async remove(id) {
    const rt = this.runtimes.get(id);
    if (!rt) throw new Error('账号不存在');
    if (this.accounts.length <= 1) throw new Error('至少保留一个账号');
    if (rt.scheduler.running) throw new Error('该账号正在发送，请稍后再删除');
    const name = this.nameOf(id);
    rt.scheduler.stop();
    await rt.browser.close().catch(() => {});
    this.runtimes.delete(id);
    this.accounts = saveAccounts(this.accounts.filter((a) => a.id !== id));
    removeAccountData(id);
    log.warn(`已删除账号「${name}」及其登录数据`);
  }

  // ---------------------------------------------------------------- 概览
  /** 账号列表用的摘要：只读缓存，不拉起浏览器 */
  async summary(id) {
    const rt = this.runtimes.get(id);
    const account = this.accounts.find((a) => a.id === id);
    let b = {};
    try { b = await rt.browser.status(); } catch { /* ignore */ }
    const sched = rt.scheduler.info();
    return {
      ...account,
      loggedIn: !!b.loggedIn,
      loginCached: !!b.loginCached,
      verification: !!b.verification,
      nickname: b.nickname || '',
      browserRunning: !!b.browserRunning,
      friends: rt.config.friends.filter((f) => f.enabled !== false).length,
      sendTime: rt.config.sendTime,
      nextAt: sched.nextAt,
      executing: sched.executing,
      queued: !!(this.sendingId && this.sendingId !== id && sched.executing),
      todayDone: rt.state.lastRunDate === shanghaiDate(),
      lastResult: rt.state.lastResult,
    };
  }
}

module.exports = { AccountManager, loadAccounts };
