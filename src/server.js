'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { PATHS, loadConfig, saveConfig, loadState, saveState, DEFAULT_CONFIG } = require('./config');
const { Logger, tailLog, shanghaiDate, shanghaiStamp } = require('./util');
const { DouyinBrowser } = require('./browser');
const { Scheduler, runSendAll } = require('./scheduler');

const log = new Logger('server');

function createApp() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  let config = loadConfig();
  let state = loadState();

  const getConfig = () => config;
  const getState = () => state;

  const browser = new DouyinBrowser(getConfig);

  const scheduler = new Scheduler({
    getConfig,
    getState,
    saveStateFn: (s) => { state = saveState(s); return state; },
    // eslint-disable-next-line no-use-before-define
    runner: () => runSendAll({ browser, config: getConfig(), logger: log }),
    onRun: () => {},
  });

  // ------------------------------------------------------------ SSE 日志流
  const clients = new Set();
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
    clients.add(send);
    const unsub = log.subscribe((evt) => send({ line: evt.line, level: evt.level }));
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);

    req.on('close', () => {
      clearInterval(ping);
      clients.delete(send);
      unsub();
    });
  });

  // ------------------------------------------------------------ 状态
  app.get('/api/status', async (req, res) => {
    let bstatus = { browserRunning: false, loggedIn: false, nickname: '', cookies: {}, loginSession: null };
    try { bstatus = await browser.status(); } catch (e) { log.warn('状态读取失败:', e.message); }
    res.json({
      ok: true,
      now: shanghaiStamp(),
      today: shanghaiDate(),
      config: publicConfig(config),
      state: { ...state, history: state.history.slice(-20) },
      browser: bstatus,
      scheduler: scheduler.info(),
    });
  });

  // ------------------------------------------------------------ 配置
  app.get('/api/config', (req, res) => res.json({ ok: true, config: publicConfig(config) }));

  app.put('/api/config', (req, res) => {
    try {
      const incoming = req.body || {};
      config = saveConfig({ ...config, ...incoming });
      scheduler.stop();
      scheduler.start();
      log.info('配置已更新');
      res.json({ ok: true, config: publicConfig(config) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/config/defaults', (req, res) => res.json({ ok: true, defaults: DEFAULT_CONFIG }));

  // ------------------------------------------------------------ 登录
  app.post('/api/login/qr', async (req, res) => {
    try {
      const force = !!(req.body && req.body.force);
      const r = await browser.startQrLogin({ force });
      res.json({ ok: true, ...r });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/login/state', async (req, res) => {
    try {
      const s = await browser.status();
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

  app.post('/api/logout', async (req, res) => {
    const ok = await browser.logout();
    res.json({ ok });
  });

  // ------------------------------------------------------------ 好友
  app.get('/api/friends', async (req, res) => {
    try {
      const list = await browser.listFriends();
      const selected = new Set(config.friends.map((f) => f.name));
      res.json({
        ok: true,
        friends: list.map((f) => ({ ...f, selected: selected.has(f.name) })),
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/friends/select', (req, res) => {
    const names = Array.isArray(req.body && req.body.names) ? req.body.names : null;
    if (!names) return res.status(400).json({ ok: false, error: 'names 必须是数组' });

    const byName = new Map(config.friends.map((f) => [f.name, f]));
    config.friends = names
      .map((n) => String(n).trim())
      .filter(Boolean)
      .map((n) => byName.get(n) || { name: n, id: 'n_' + Buffer.from(n).toString('hex').slice(0, 16), avatar: '', enabled: true, addedAt: new Date().toISOString() });
    config = saveConfig(config);
    log.info(`已选择 ${config.friends.length} 位好友`);
    res.json({ ok: true, friends: config.friends });
  });

  app.patch('/api/friends/:name', (req, res) => {
    const name = req.params.name; // express 已解码，勿二次解码
    const target = config.friends.find((f) => f.name === name);
    if (!target) return res.status(404).json({ ok: false, error: '好友不在已选列表中' });
    if (typeof (req.body || {}).enabled === 'boolean') target.enabled = req.body.enabled;
    config = saveConfig(config);
    res.json({ ok: true, friends: config.friends });
  });

  // ------------------------------------------------------------ 任务
  app.post('/api/run-now', async (req, res) => {
    if (scheduler.running) return res.status(409).json({ ok: false, error: '任务正在执行中' });
    try {
      const result = await scheduler.runNow();
      res.json({ ok: true, result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/test-send', async (req, res) => {
    const { name, text } = req.body || {};
    if (!name || !text) return res.status(400).json({ ok: false, error: '需要 name 和 text' });
    if (scheduler.running) return res.status(409).json({ ok: false, error: '批量任务正在执行中' });
    try {
      log.info(`测试发送给 ${name}：${text}`);
      const r = await browser.sendMessage(name, text);
      if (r.ok) log.ok(`测试发送成功：${name}`);
      else log.error(`测试发送失败：${name} - ${r.error}`);
      res.json({ ok: r.ok, result: r });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/scheduler', (req, res) => res.json({ ok: true, scheduler: scheduler.info() }));
  app.post('/api/scheduler/restart', (req, res) => {
    scheduler.stop();
    scheduler.start();
    res.json({ ok: true, scheduler: scheduler.info() });
  });

  // ------------------------------------------------------------ 诊断 / 日志
  app.get('/api/diagnose', async (req, res) => {
    try {
      const info = await browser.diagnose();
      res.json({ ok: true, info });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/screenshot', async (req, res) => {
    try {
      const file = await browser.screenshot();
      const b64 = fs.readFileSync(file).toString('base64');
      fs.unlink(file, () => {});
      res.json({ ok: true, image: 'data:image/png;base64,' + b64 });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get('/api/logs', (req, res) => {
    const n = Math.min(1000, Number(req.query.lines) || 200);
    res.json({ ok: true, lines: tailLog(n) });
  });

  // ------------------------------------------------------------ 静态页
  app.use(express.static(PATHS.public, { extensions: ['html'] }));
  app.get('/', (req, res) => res.sendFile(path.join(PATHS.public, 'index.html')));

  return { app, scheduler, browser, getConfig, getState };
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
  const cfg = ctx.getConfig();
  const listenPort = port || cfg.port || 8787;
  const listenHost = host || cfg.host || '127.0.0.1';

  const server = ctx.app.listen(listenPort, listenHost, () => {
    log.ok(`管理界面已启动：http://${listenHost}:${listenPort}`);
  });
  server.on('error', (e) => {
    log.error(`服务启动失败（${listenHost}:${listenPort}）：${e.message}`);
    process.exitCode = 1;
  });

  ctx.scheduler.start();
  // 启动后先校验一次登录态（写入缓存，免得界面在浏览器休眠时显示成「未登录」），
  // 再跑补发检查。串行执行，避免两者同时操作同一个页面互相干扰。
  setTimeout(async () => {
    await ctx.browser.checkLoginNow().catch(() => {});
    await ctx.scheduler.catchUp().catch((e) => log.error('补发检查失败:', e.message));
  }, 2000);

  const shutdown = async (sig) => {
    log.info(`收到 ${sig}，正在退出…`);
    ctx.scheduler.stop();
    await ctx.browser.close().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, ...ctx };
}

module.exports = { createApp, startServer };
