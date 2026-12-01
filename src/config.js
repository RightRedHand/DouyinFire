'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./env');

const DATA_DIR = process.env.DOUYINFIRE_DATA_DIR
  ? path.resolve(process.env.DOUYINFIRE_DATA_DIR)
  : path.join(ROOT, 'data');

const PATHS = {
  root: ROOT,
  public: path.join(ROOT, 'public'),
  data: DATA_DIR,
  profile: path.join(DATA_DIR, 'profile'),
  config: path.join(DATA_DIR, 'config.json'),
  state: path.join(DATA_DIR, 'state.json'),
  // 登录状态缓存：浏览器空闲关闭后没法读 cookie，用它回答「上次是否登录」
  loginCache: path.join(DATA_DIR, 'login.json'),
  logs: path.join(DATA_DIR, 'logs'),
  appLog: path.join(DATA_DIR, 'logs', 'app.log'),
  daemonLog: path.join(DATA_DIR, 'logs', 'daemon.log'),
  pid: path.join(DATA_DIR, 'daemon.pid'),
  shots: path.join(DATA_DIR, 'shots'),
};

const DEFAULT_CONFIG = {
  version: 1,
  // 服务
  host: '127.0.0.1',
  port: 8787,
  // 浏览器
  headless: true,
  executablePath: '', // 留空 = 使用项目内 Playwright Chromium
  // 定时：每天该时刻（Asia/Shanghai）发送
  sendTime: '00:00',
  // 要发送的消息池（每天/每人轮换一条），支持 {name} {date} 占位符
  messages: ['续火花'],
  // 已选好友
  friends: [],
  // 每人间隔（毫秒区间），避免一秒钟打完
  friendDelayMs: [2500, 7000],
  // 每个好友失败重试次数
  retries: 2,
  // 浏览器空闲多久自动关闭（毫秒）；定时任务会自行拉起
  idleCloseMs: 10 * 60 * 1000,
  // 发送成功后是否截图留证
  screenshotOnSuccess: false,
};

function ensureDirs() {
  for (const dir of [PATHS.data, PATHS.logs, PATHS.shots]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`无法解析 ${file}: ${err.message}`);
  }
}

function writeJsonAtomic(file, value) {
  ensureDirs();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeConfig(input = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(input || {}) };

  cfg.port = Number(cfg.port) || DEFAULT_CONFIG.port;
  cfg.host = String(cfg.host || DEFAULT_CONFIG.host);
  cfg.headless = cfg.headless !== false;
  cfg.executablePath = String(cfg.executablePath || '');
  cfg.sendTime = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(cfg.sendTime))
    ? String(cfg.sendTime).padStart(5, '0')
    : DEFAULT_CONFIG.sendTime;

  cfg.messages = (Array.isArray(cfg.messages) ? cfg.messages : [])
    .map((m) => String(m == null ? '' : m).trim())
    .filter(Boolean);
  if (!cfg.messages.length) cfg.messages = [...DEFAULT_CONFIG.messages];

  const delay = Array.isArray(cfg.friendDelayMs) ? cfg.friendDelayMs : DEFAULT_CONFIG.friendDelayMs;
  const lo = Math.max(0, Number(delay[0]) || 0);
  const hi = Math.max(lo, Number(delay[1]) || lo);
  cfg.friendDelayMs = [lo, hi];

  cfg.retries = Math.max(0, Math.min(5, Number(cfg.retries) || 0));
  cfg.idleCloseMs = Math.max(60 * 1000, Number(cfg.idleCloseMs) || DEFAULT_CONFIG.idleCloseMs);
  cfg.screenshotOnSuccess = !!cfg.screenshotOnSuccess;

  cfg.friends = (Array.isArray(cfg.friends) ? cfg.friends : [])
    .map((f, i) => ({
      id: String(f && f.id ? f.id : `f${i}_${Date.now()}`),
      name: String((f && f.name) || '').trim(),
      avatar: String((f && f.avatar) || ''),
      enabled: !(f && f.enabled === false),
      addedAt: (f && f.addedAt) || new Date().toISOString(),
    }))
    .filter((f) => f.name);

  // 去重（按昵称）
  const seen = new Set();
  cfg.friends = cfg.friends.filter((f) => {
    if (seen.has(f.name)) return false;
    seen.add(f.name);
    return true;
  });

  return cfg;
}

function loadConfig() {
  ensureDirs();
  return normalizeConfig(readJson(PATHS.config, {}));
}

function saveConfig(cfg) {
  const normalized = normalizeConfig(cfg);
  writeJsonAtomic(PATHS.config, normalized);
  return normalized;
}

const DEFAULT_STATE = {
  lastRunDate: '', // 已成功执行到的「上海日期」YYYY-MM-DD
  lastRunAt: '',
  lastResult: null, // {date, total, ok, failed, at}
  history: [], // [{date, name, ok, error, at, message}]
};

function loadState() {
  ensureDirs();
  const s = readJson(PATHS.state, {});
  return {
    ...DEFAULT_STATE,
    ...s,
    history: Array.isArray(s.history) ? s.history : [],
  };
}

function saveState(state) {
  const trimmed = {
    ...state,
    history: (state.history || []).slice(-300),
  };
  writeJsonAtomic(PATHS.state, trimmed);
  return trimmed;
}

module.exports = {
  PATHS,
  DEFAULT_CONFIG,
  DEFAULT_STATE,
  ensureDirs,
  loadConfig,
  saveConfig,
  normalizeConfig,
  loadState,
  saveState,
  readJson,
  writeJsonAtomic,
};
