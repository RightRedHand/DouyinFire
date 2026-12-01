'use strict';
const { Logger, shanghaiDate, shanghaiStamp, shanghaiParts, msUntil, sleep } = require('./util');
const { loadState, saveState } = require('./config');

const log = new Logger('scheduler');

/** 错过了发送时刻，还能补发多久（毫秒）。默认 3 小时。 */
const CATCHUP_WINDOW_MS = 3 * 3600 * 1000;

/** 失败后当天内的重试间隔与上限 */
const RETRY_INTERVAL_MS = 30 * 60 * 1000;
const MAX_RETRIES = 5;

/**
 * 每日定时任务。
 * - 首次从「下一个 hh:mm」开始计算，避免启动瞬间误触发
 * - 机器睡眠/离线导致错过时刻时，在 CATCHUP_WINDOW_MS 内补发
 * - 同一天只成功执行一次（以 state.lastRunDate 为准）
 */
class Scheduler {
  constructor({ getConfig, getState, saveStateFn, runner, onRun, logger }) {
    this.getConfig = getConfig;
    this.log = logger || log;
    this.getState = getState || loadState;
    this.saveState = saveStateFn || saveState;
    this.runner = runner; // async () => result
    this.onRun = onRun || (() => {});
    this.timer = null;
    this.retryTimer = null;
    this.nextAt = null;
    this.running = false;
    this.stopped = true;
  }

  start() {
    this.stopped = false;
    this._schedule();
    this.log.info('定时任务已启动');
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
    this.nextAt = null;
    this.log.info('定时任务已停止');
  }

  info() {
    return {
      running: !this.stopped,
      nextAt: this.nextAt ? shanghaiStamp(new Date(this.nextAt)) : null,
      nextAtTs: this.nextAt,
      executing: this.running,
      sendTime: this.getConfig().sendTime,
      todayDone: this.getState().lastRunDate === shanghaiDate(),
      retry: (() => {
        const st = this.getState();
        const today = shanghaiDate();
        return st.retry && st.retry.date === today ? st.retry.attempts || 0 : 0;
      })(),
      retrying: !!this.retryTimer,
    };
  }

  _schedule() {
    if (this.stopped) return;
    // 补发/重试/跳过路径都会再次调用这里，先清掉旧定时器，避免同一时刻挂多个
    if (this.timer) clearTimeout(this.timer);
    const cfg = this.getConfig();
    const wait = msUntil(cfg.sendTime);
    this.nextAt = Date.now() + wait;
    this.log.info(`下次执行：${shanghaiStamp(new Date(this.nextAt))}（${Math.round(wait / 1000)} 秒后）`);

    this.timer = setTimeout(() => this._fire('schedule'), wait);
    if (this.timer.unref) this.timer.unref();
  }

  /** 启动时的补发检查：今天该发的还没发，且刚过点不久，就补一次 */
  async catchUp() {
    if (this.running) return;
    const cfg = this.getConfig();
    const today = shanghaiDate();
    if (this.getState().lastRunDate === today) return;

    const passedMs = this._msSinceTodayTarget(cfg.sendTime);
    // passedMs < 0 → 今天这次还没到，等定时器即可
    if (passedMs >= 0 && passedMs <= CATCHUP_WINDOW_MS) {
      this.log.warn(`今天 ${cfg.sendTime} 已过 ${Math.round(passedMs / 60000)} 分钟且尚未成功，立即补发`);
      await this._fire('catchup');
    }
  }

  /**
   * 最近一次「目标时刻」已经过去多久（毫秒）。
   * 负数表示今天这次还没到。用北京时间当日秒数直接相减，跨午夜时补一天，
   * 避免用「距下一次还有多久」反推（0 点附近会算反）。
   */
  _msSinceTodayTarget(hhmm, now = new Date()) {
    const [H, M] = String(hhmm || '00:00').split(':').map(Number);
    const p = shanghaiParts(now);
    const nowSec = (p.hh * 3600 + p.mm * 60 + p.ss) * 1000 + (now.getTime() % 1000);
    const targetSec = ((H || 0) * 3600 + (M || 0) * 60) * 1000;
    let delta = nowSec - targetSec;
    if (delta < 0) delta += 24 * 3600 * 1000;
    return delta;
  }

  async _fire(reason) {
    if (this.running) {
      this.log.warn('上一次任务仍在执行，跳过本次触发');
      return null;
    }
    const today = shanghaiDate();
    let state = this.getState();
    if (state.lastRunDate === today && reason !== 'manual') {
      this.log.info(`今天（${today}）已完成，跳过`);
      this._schedule();
      return null;
    }

    this.running = true;
    this.log.info(`开始执行续火花任务（触发原因：${reason}）`);
    let result = null;
    try {
      result = await this.runner();
      const okAll = !!result && result.failed === 0 && result.total > 0;

      state = this.getState();
      const prevHistory = Array.isArray(state.history) ? state.history : [];
      const newHistory = (result && result.details ? result.details : []).map((d) => ({
        date: today,
        name: d.name,
        ok: !!d.ok,
        error: d.error || '',
        message: d.message || '',
        at: d.at || shanghaiStamp(),
      }));

      const next = {
        ...state,
        lastRunAt: shanghaiStamp(),
        lastResult: {
          date: today,
          total: result?.total ?? 0,
          ok: result?.ok ?? 0,
          failed: result?.failed ?? 0,
          at: shanghaiStamp(),
          reason,
          error: (result && result.error) || '',
        },
        history: [...prevHistory, ...newHistory],
        // 记录当天的自动执行次数（定时/补发/重试都算），用于限制当天重试上限；
        // 手动执行不计数
        retry: (() => {
          const prev = state.retry && state.retry.date === today ? state.retry.attempts || 0 : 0;
          return { date: today, attempts: reason === 'manual' ? prev : prev + 1 };
        })(),
      };

      if (okAll) {
        next.lastRunDate = today;
        next.retry = { date: today, attempts: 0 };
      }
      state = this.saveState(next);

      this.log[okAll ? 'ok' : 'warn'](
        `任务结束：成功 ${result?.ok ?? 0} / 总计 ${result?.total ?? 0}，失败 ${result?.failed ?? 0}`
      );
      this.onRun(result);

      // 失败则安排当天内的分时段重试（手动执行不排重试，避免用户测试时被反复打扰）
      if (!okAll && reason !== 'manual') this._scheduleRetry();
    } catch (e) {
      this.log.error('任务执行异常:', e.message);
      this.onRun({ error: e.message });
      if (reason !== 'manual') {
        // 异常也要计入当天次数，否则会无限重试
        try {
          const st = this.getState();
          const prev = st.retry && st.retry.date === today ? st.retry.attempts || 0 : 0;
          this.saveState({ ...st, retry: { date: today, attempts: prev + 1 } });
        } catch (se) {
          this.log.error('保存重试次数失败:', se.message);
        }
        this._scheduleRetry();
      }
    } finally {
      this.running = false;
      if (reason !== 'manual') this._schedule();
    }
    return result;
  }

  /** 失败后当天内重试（30 分钟一次，最多 MAX_RETRIES 次） */
  _scheduleRetry() {
    if (this.stopped) return;
    const state = this.getState();
    const today = shanghaiDate();
    const attempts = state.retry && state.retry.date === today ? (state.retry.attempts || 0) : 0;
    if (attempts >= MAX_RETRIES) {
      this.log.warn(`今天已重试 ${attempts} 次，仍失败，等明天再试`);
      return;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = RETRY_INTERVAL_MS;
    const at = new Date(Date.now() + delay);
    this.log.warn(`将在 ${shanghaiStamp(at)} 重试（第 ${attempts + 1}/${MAX_RETRIES} 次）`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._fire('retry').catch((e) => this.log.error('重试失败:', e.message));
    }, delay);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  /** 手动立即执行（不影响当天已完成的判定，除非成功） */
  async runNow() {
    return this._fire('manual');
  }
}

/**
 * 执行一次完整发送流程：遍历启用的好友，逐个发送。
 */
async function runSendAll({ browser, config, logger = log }) {
  const cfg = config || {};
  const friends = (cfg.friends || []).filter((f) => f.enabled !== false);
  const messages = cfg.messages && cfg.messages.length ? cfg.messages : ['续火花'];
  const [dMin, dMax] = cfg.friendDelayMs || [2500, 7000];
  const retries = cfg.retries || 0;
  const date = shanghaiDate();

  if (!friends.length) {
    logger.warn('没有选中任何好友，跳过发送');
    return { date, total: 0, ok: 0, failed: 0, details: [], error: '未选择好友' };
  }

  // 浏览器可能因空闲被自动关闭，必须先拉起再判断登录态
  // （持久化 profile 里的 cookie 会随之恢复）
  try {
    await browser.ensurePage();
  } catch (e) {
    logger.error('浏览器启动失败：' + e.message.split('\n')[0]);
    return { date, total: friends.length, ok: 0, failed: friends.length, details: [], error: '浏览器启动失败' };
  }

  const auth = await browser.isLoggedIn();
  if (!auth) {
    logger.error('登录态失效，无法发送（请重新扫码登录）');
    return { date, total: friends.length, ok: 0, failed: friends.length, details: [], error: '登录态失效' };
  }

  const details = [];
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < friends.length; i += 1) {
    const f = friends[i];
    // 消息按「日期 + 序号」轮换，保证不同好友/不同天不总是一模一样
    const base = messages[(i + dateDayNumber(date)) % messages.length];
    const text = renderTemplate(base, f, date);

    let attempt = 0;
    let res = { ok: false, error: '未执行' };
    while (attempt <= retries) {
      attempt += 1;
      logger.info(`(${i + 1}/${friends.length}) 发送给 ${f.name}${attempt > 1 ? `（第 ${attempt} 次尝试）` : ''}`);
      try {
        res = await browser.sendMessage(f.name, text);
      } catch (e) {
        res = { ok: false, error: e.message.split('\n')[0] };
      }
      if (res.ok) break;
      if (attempt <= retries) {
        logger.warn(`  失败：${res.error}，${2 + attempt} 秒后重试`);
        await sleep((2 + attempt) * 1000);
      }
    }

    if (res.ok) {
      ok += 1;
      logger.ok(`  ✔ 已发送给 ${f.name}`);
    } else {
      failed += 1;
      logger.error(`  ✘ ${f.name}：${res.error}`);
    }
    details.push({ name: f.name, ok: !!res.ok, error: res.ok ? '' : res.error, message: text, at: shanghaiStamp() });

    if (i < friends.length - 1) {
      const wait = Math.round(dMin + Math.random() * Math.max(0, dMax - dMin));
      await sleep(wait);
    }
  }

  return { date, total: friends.length, ok, failed, details };
}

function dateDayNumber(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return Math.floor(d.getTime() / 86400000);
}

function renderTemplate(tpl, friend, date) {
  return String(tpl)
    .replace(/\{name\}/g, friend.name || '')
    .replace(/\{date\}/g, date);
}

module.exports = { Scheduler, runSendAll, CATCHUP_WINDOW_MS, RETRY_INTERVAL_MS, MAX_RETRIES };
