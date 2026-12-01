'use strict';
const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirs } = require('./config');

/** 北京时间（Asia/Shanghai，UTC+8，无夏令时） */
const TZ_OFFSET_MS = 8 * 3600 * 1000;

function shanghaiParts(date = new Date()) {
  const d = new Date(date.getTime() + TZ_OFFSET_MS);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    ss: d.getUTCSeconds(),
  };
}

/** YYYY-MM-DD（上海） */
function shanghaiDate(date = new Date()) {
  const p = shanghaiParts(date);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** YYYY-MM-DD HH:mm:ss（上海） */
function shanghaiStamp(date = new Date()) {
  const p = shanghaiParts(date);
  const t = `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}:${String(p.ss).padStart(2, '0')}`;
  return `${shanghaiDate(date)} ${t}`;
}

/** 距下一个上海 hh:mm 还有多少毫秒 */
function msUntil(hhmm, now = new Date()) {
  const [H, M] = String(hhmm || '00:00').split(':').map(Number);
  const p = shanghaiParts(now);
  const nowMs = ((p.hh * 60 + p.mm) * 60 + p.ss) * 1000 + (now.getTime() % 1000);
  const targetMs = ((H || 0) * 60 + (M || 0)) * 60 * 1000;
  let delta = targetMs - nowMs;
  if (delta <= 0) delta += 24 * 3600 * 1000;
  return delta;
}

function ensureLogDir() {
  ensureDirs();
  if (!fs.existsSync(PATHS.logs)) fs.mkdirSync(PATHS.logs, { recursive: true });
}

class Logger {
  constructor(tag = 'app') {
    this.tag = tag;
    this.bus = new Set();
  }
  _write(level, args) {
    const msg = args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object') {
          try { return JSON.stringify(a); } catch { return String(a); }
        }
        return String(a);
      })
      .join(' ');
    const line = `[${shanghaiStamp()}] [${level}] [${this.tag}] ${msg}`;
    try {
      ensureLogDir();
      fs.appendFileSync(PATHS.appLog, line + '\n', 'utf8');
    } catch { /* 日志失败不影响主流程 */ }
    // 广播给 SSE 订阅者
    for (const fn of this.bus) {
      try { fn({ level, tag: this.tag, msg, ts: Date.now(), line }); } catch { /* ignore */ }
    }
    // eslint-disable-next-line no-console
    (level === 'error' ? console.error : console.log)(line);
  }
  info(...a) { this._write('info', a); }
  warn(...a) { this._write('warn', a); }
  error(...a) { this._write('error', a); }
  ok(...a) { this._write('ok', a); }
  subscribe(fn) { this.bus.add(fn); return () => this.bus.delete(fn); }
}

function tailLog(maxLines = 200, file = PATHS.appLog) {
  try {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  TZ_OFFSET_MS,
  shanghaiParts,
  shanghaiDate,
  shanghaiStamp,
  msUntil,
  Logger,
  tailLog,
  sleep,
};
