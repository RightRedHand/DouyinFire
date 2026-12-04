'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { PATHS, DEFAULT_CONFIG, loadConfig } = require('./config');
const { Logger, tailLog, shanghaiDate, shanghaiStamp } = require('./util');
const { AccountManager } = require('./accounts');

const log = new Logger('server');

/**
 * 单个账号的全部接口。挂在两处：
 *   /api/accounts/:accountId/...  多账号界面使用
 *   /api/...                      旧接口，作用于第一个账号（兼容旧界面、CLI、测试）
 * 中间件负责把对应账号的运行时放到 req.rt。
 */
function accountRouter() {
  const r = express.Router();

  // ------------------------------------------------------------ 状态
  r.get('/status', async (req, res) => {
    const { rt } = req;
    let bstatus = { browserRunning: false, loggedIn: false, nickname: '', cookies: {}, loginSession: null };
    try { bstatus = await rt.browser.status(); } catch (e) { rt.log.warn('状态读取失败:', e.message); }
    res.json({
      ok: true,
      now: shanghaiStamp(),
      today: shanghaiDate(),
      account: req.account,
      config: publicConfig(rt.config),
      state: { ...rt.state, history: rt.state.history.slice(-20) },
      browser: bstatus,
      scheduler: rt.scheduler.info(),
    });
  });

  // ------------------------------------------------------------ 配置
  r.get('/config', (req, res) => res.json({ ok: true, config: publicConfig(req.rt.config) }));

  r.put('/config', (req, res) => {
    const { rt } = req;
    try {
      rt.saveConfig({ ...rt.config, ...(req.body || {}) });
      rt.scheduler.stop();
      rt.scheduler.start();
      rt.log.info('配置已更新');
      res.json({ ok: true, config: publicConfig(rt.config) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  r.get('/config/defaults', (req, res) => res.json({ ok: true, defaults: DEFAULT_CONFIG }));

  // ------------------------------------------------------------ 登录
  r.post('/login/qr', async (req, res) => {
    try {
      const force = !!(req.body && req.body.force);
      const out = await req.rt.browser.startQrLogin({ force });
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  r.get('/login/state', async (req, res) => {
    try {
      const s = await req.rt.browser.status();
      res.json({
        ok: true,
        loggedIn: s.loggedIn,
        nickname: s.nickname,
        loginSession: s.loginSession,
        browserRunning: s.browserRunning,
        qr: s.qr || '',
        qrExpiresIn: s.qrExpiresIn || 0,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ------------------------------------------------------------ 远程验证（无图形界面时完成刷脸/短信验证）
  const remote = (fn) => async (req, res) => {
    try {
      const out = await fn(req);
      res.json({ ok: true, ...(out || {}) });
    } catch (e) {
      res.status(409).json({ ok: false, error: e.message.split('\n')[0] });
    }
  };
  r.get('/remote/screen', remote((req) => req.rt.browser.remoteScreen()));
  r.post('/remote/click', remote((req) => req.rt.browser.remoteClick(req.body?.x, req.body?.y)));
  r.post('/remote/type', remote((req) => req.rt.browser.remoteType(req.body?.text)));
  r.post('/remote/key', remote((req) => req.rt.browser.remoteKey(req.body?.key)));
  r.post('/remote/scroll', remote((req) => req.rt.browser.remoteScroll(req.body?.dy)));

  r.post('/logout', async (req, res) => {
    const ok = await req.rt.browser.logout();
    res.json({ ok });
  });

  // ------------------------------------------------------------ 好友
  r.get('/friends', async (req, res) => {
    const { rt } = req;
    try {
      const list = await rt.browser.listFriends();
      const selected = new Set(rt.config.friends.map((f) => f.name));
      res.json({ ok: true, friends: list.map((f) => ({ ...f, selected: selected.has(f.name) })) });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  r.post('/friends/select', (req, res) => {
    const { rt } = req;
    const names = Array.isArray(req.body && req.body.names) ? req.body.names : null;
    if (!names) return res.status(400).json({ ok: false, error: 'names 必须是数组' });

    const byName = new Map(rt.config.friends.map((f) => [f.name, f]));
    const friends = names
      .map((n) => String(n).trim())
      .filter(Boolean)
      .map((n) => byName.get(n) || { name: n, id: 'n_' + Buffer.from(n).toString('hex').slice(0, 16), avatar: '', enabled: true, addedAt: new Date().toISOString() });
    rt.saveConfig({ ...rt.config, friends });
    rt.log.info(`已选择 ${rt.config.friends.length} 位好友`);
    res.json({ ok: true, friends: rt.config.friends });
  });

  r.patch('/friends/:name', (req, res) => {
    const { rt } = req;
    const name = req.params.name; // express 已解码，勿二次解码
    const target = rt.config.friends.find((f) => f.name === name);
    if (!target) return res.status(404).json({ ok: false, error: '好友不在已选列表中' });
    if (typeof (req.body || {}).enabled === 'boolean') target.enabled = req.body.enabled;
    rt.saveConfig(rt.config);
    res.json({ ok: true, friends: rt.config.friends });
  });

  // ------------------------------------------------------------ 任务
  r.post('/run-now', async (req, res) => {
    const { rt } = req;
    if (rt.scheduler.running) return res.status(409).json({ ok: false, error: '任务正在执行中' });
    try {
      const result = await rt.scheduler.runNow();
      res.json({ ok: true, result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  r.post('/test-send', async (req, res) => {
    const { rt } = req;
    const { name, text } = req.body || {};
    if (!name || !text) return res.status(400).json({ ok: false, error: '需要 name 和 text' });
    if (rt.scheduler.running) return res.status(409).json({ ok: false, error: '批量任务正在执行中' });
    try {
      rt.log.info(`测试发送给 ${name}：${text}`);
      const out = await rt.browser.sendMessage(name, text);
      if (out.ok) rt.log.ok(`测试发送成功：${name}`);
      else rt.log.error(`测试发送失败：${name} - ${out.error}`);
      res.json({ ok: out.ok, result: out });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  r.get('/scheduler', (req, res) => res.json({ ok: true, scheduler: req.rt.scheduler.info() }));
  r.post('/scheduler/restart', (req, res) => {
    req.rt.scheduler.stop();
    req.rt.scheduler.start();
    res.json({ ok: true, scheduler: req.rt.scheduler.info() });
  });

  // ------------------------------------------------------------ 诊断
  r.get('/diagnose', async (req, res) => {
    try {
      const info = await req.rt.browser.diagnose();
      res.json({ ok: true, info });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  r.post('/screenshot', async (req, res) => {
    try {
      const file = await req.rt.browser.screenshot();
      const b64 = fs.readFileSync(file).toString('base64');
      fs.unlink(file, () => {});
      res.json({ ok: true, image: 'data:image/png;base64,' + b64 });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  return r;
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  const manager = new AccountManager();

  // ------------------------------------------------------------ SSE 日志流（全部账号）
  app.get('/api/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    for (const line of tailLog(60)) res.write(`data: ${JSON.stringify({ line })}\n\n`);

    const send = (payload) => {
      try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch { /* ignore */ }
    };
    const unsub = log.subscribe((evt) => send({ line: evt.line, level: evt.level, accountId: evt.accountId || '' }));
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);

    req.on('close', () => {
      clearInterval(ping);
      unsub();
    });
  });

  app.get('/api/logs', (req, res) => {
    const n = Math.min(1000, Number(req.query.lines) || 200);
    res.json({ ok: true, lines: tailLog(n) });
  });

  // ------------------------------------------------------------ 账号管理
  app.get('/api/accounts', async (req, res) => {
    const accounts = [];
    for (const a of manager.list()) accounts.push(await manager.summary(a.id));
    res.json({ ok: true, now: shanghaiStamp(), accounts });
  });

  app.post('/api/accounts', (req, res) => {
    try {
      const account = manager.create(req.body && req.body.name);
      res.json({ ok: true, account });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.patch('/api/accounts/:accountId', (req, res) => {
    try {
      const account = manager.rename(req.params.accountId, req.body && req.body.name);
      res.json({ ok: true, account });
    } catch (e) {
      res.status(e.message === '账号不存在' ? 404 : 400).json({ ok: false, error: e.message });
    }
  });

  app.delete('/api/accounts/:accountId', async (req, res) => {
    try {
      await manager.remove(req.params.accountId);
      res.json({ ok: true });
    } catch (e) {
      res.status(e.message === '账号不存在' ? 404 : 400).json({ ok: false, error: e.message });
    }
  });

  // ------------------------------------------------------------ 按账号的接口
  const router = accountRouter();

  app.use('/api/accounts/:accountId', (req, res, next) => {
    const rt = manager.get(req.params.accountId);
    if (!rt) return res.status(404).json({ ok: false, error: '账号不存在' });
    req.rt = rt;
    req.account = manager.list().find((a) => a.id === rt.id);
    return next();
  }, router);

  // 旧接口：作用于第一个账号
  app.use('/api', (req, res, next) => {
    req.rt = manager.primary();
    req.account = manager.list()[0];
    next();
  }, router);

  // ------------------------------------------------------------ 静态页
  app.use(express.static(PATHS.public, { extensions: ['html'] }));
  app.get('/', (req, res) => res.sendFile(path.join(PATHS.public, 'index.html')));

  // 兼容旧调用方：scheduler / browser 指向第一个账号
  const primary = manager.primary();
  return {
    app,
    manager,
    scheduler: primary.scheduler,
    browser: primary.browser,
    getConfig: () => manager.primary().config,
    getState: () => manager.primary().state,
  };
}

function publicConfig(cfg) {
  return {
    host: cfg.host,
    port: cfg.port,
    headless: cfg.headless,
    executablePath: cfg.executablePath,
    sendTime: cfg.sendTime,
    messages: cfg.messages,
    friends: cfg.friends,
    friendDelayMs: cfg.friendDelayMs,
    retries: cfg.retries,
    idleCloseMs: cfg.idleCloseMs,
    screenshotOnSuccess: cfg.screenshotOnSuccess,
  };
}

function startServer({ port, host } = {}) {
  const ctx = createApp();
  // host / port 是全局设置，仍读 data/config.json
  const global = loadConfig();
  // 环境变量优先（Docker 里需要监听 0.0.0.0）
  const listenPort = port || Number(process.env.DOUYINFIRE_PORT) || global.port || 8787;
  const listenHost = host || process.env.DOUYINFIRE_HOST || global.host || '127.0.0.1';

  const server = ctx.app.listen(listenPort, listenHost, () => {
    log.ok(`管理界面已启动：http://${listenHost}:${listenPort}（${ctx.manager.list().length} 个账号）`);
  });
  server.on('error', (e) => {
    log.error(`服务启动失败（${listenHost}:${listenPort}）：${e.message}`);
    process.exitCode = 1;
  });

  ctx.manager.startAll();
  // 启动后逐个账号校验登录态（写入缓存，免得界面在浏览器休眠时显示成「未登录」），再做补发检查
  setTimeout(() => {
    ctx.manager.startupChecks().catch((e) => log.error('启动检查失败:', e.message));
  }, 2000);

  const shutdown = async (sig) => {
    log.info(`收到 ${sig}，正在退出…`);
    await ctx.manager.shutdown().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, ...ctx };
}

module.exports = { createApp, startServer };
