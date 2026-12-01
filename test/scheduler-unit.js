'use strict';
/**
 * 调度器 / 日志单元测试：不需要浏览器和模拟页。
 *
 * 覆盖的回归点：
 * - 失败重试（reason=retry）也计入当天次数，达到 MAX_RETRIES 后停止
 * - 运行器抛异常时同样计数，不会无限重试
 * - 手动执行不计数
 * - _schedule() 反复调用不会叠加多个每日定时器
 * - 不同模块的 Logger 共用订阅者（SSE 能收到 browser/scheduler 日志）
 *
 * 用法：node test/scheduler-unit.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
process.env.DOUYINFIRE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'douyinfire-unit-'));

const { Scheduler, MAX_RETRIES } = require(path.join(ROOT, 'src/scheduler'));
const { Logger, shanghaiDate } = require(path.join(ROOT, 'src/util'));

let pass = 0;
let fail = 0;
function check(label, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.log(`  ✘ ${label}${extra ? ' — ' + extra : ''}`); }
}

/** 内存版 state + 可控 runner 的调度器 */
function makeScheduler(runner) {
  let state = { lastRunDate: '', history: [], retry: null };
  const sch = new Scheduler({
    getConfig: () => ({ sendTime: '00:00' }),
    getState: () => state,
    saveStateFn: (s) => { state = s; return state; },
    runner,
  });
  sch.stopped = false; // 允许 _schedule/_scheduleRetry 生效，但不调用 start() 以免多余日志
  return { sch, attempts: () => (state.retry && state.retry.date === shanghaiDate() ? state.retry.attempts : 0) };
}

const failing = async () => ({ total: 1, ok: 0, failed: 1, details: [{ name: 'a', ok: false, error: 'x' }] });

(async () => {
  console.log('\n== 调度器 / 日志单元测试 ==\n');

  // ---------------------------------------------------------- 1. 重试次数上限
  {
    const { sch, attempts } = makeScheduler(failing);
    await sch._fire('schedule');
    check('定时触发失败后计 1 次', attempts() === 1, `attempts=${attempts()}`);
    check('失败后已安排重试', !!sch.retryTimer);

    for (let i = 0; i < MAX_RETRIES + 3; i += 1) {
      if (!sch.retryTimer) break;
      clearTimeout(sch.retryTimer);
      sch.retryTimer = null;
      await sch._fire('retry');
    }
    check(`重试也计数，最终停在 ${MAX_RETRIES} 次`, attempts() === MAX_RETRIES, `attempts=${attempts()}`);
    check('达到上限后不再安排重试', !sch.retryTimer);
    sch.stop();
  }

  // ---------------------------------------------------------- 2. 运行器抛异常也计数
  {
    const { sch, attempts } = makeScheduler(async () => { throw new Error('boom'); });
    for (let i = 0; i < MAX_RETRIES + 3; i += 1) {
      await sch._fire(i === 0 ? 'schedule' : 'retry');
      if (!sch.retryTimer) break;
      clearTimeout(sch.retryTimer);
      sch.retryTimer = null;
    }
    check('异常路径同样计数并封顶', attempts() === MAX_RETRIES, `attempts=${attempts()}`);
    check('异常达到上限后不再安排重试', !sch.retryTimer);
    sch.stop();
  }

  // ---------------------------------------------------------- 3. 手动执行不计数
  {
    const { sch, attempts } = makeScheduler(failing);
    await sch._fire('manual');
    check('手动执行失败不计数', attempts() === 0, `attempts=${attempts()}`);
    check('手动执行不安排重试', !sch.retryTimer);
    sch.stop();
  }

  // ---------------------------------------------------------- 4. 每日定时器不叠加
  {
    const live = new Set();
    const realSet = global.setTimeout;
    const realClear = global.clearTimeout;
    // 只追踪调度器内部创建的定时器（成功路径不会产生重试定时器）
    global.setTimeout = (...args) => { const t = realSet(...args); live.add(t); return t; };
    global.clearTimeout = (t) => { live.delete(t); return realClear(t); };

    const { sch } = makeScheduler(async () => ({ total: 1, ok: 1, failed: 0, details: [] }));
    sch._schedule();
    sch._schedule();
    sch._schedule();
    await sch._fire('catchup'); // finally 里会再 _schedule 一次
    const remaining = [...live];

    global.setTimeout = realSet;
    global.clearTimeout = realClear;

    check('多次 _schedule + 补发后只剩 1 个定时器', remaining.length === 1, `live=${remaining.length}`);
    check('剩下的就是 sch.timer', remaining[0] === sch.timer);
    sch.stop();
    for (const t of remaining) realClear(t);
  }

  // ---------------------------------------------------------- 5. Logger 共用订阅者
  {
    const serverLog = new Logger('server');
    const browserLog = new Logger('browser');
    const schedLog = new Logger('scheduler');
    const got = [];
    const unsub = serverLog.subscribe((evt) => got.push(evt.tag));
    browserLog.info('来自 browser');
    schedLog.warn('来自 scheduler');
    serverLog.info('来自 server');
    unsub();
    browserLog.info('取消订阅后');
    check('订阅一个 Logger 能收到其他模块的日志',
      got.includes('browser') && got.includes('scheduler') && got.includes('server'), got.join(','));
    check('取消订阅后不再收到', got.length === 3, `count=${got.length}`);
  }

  console.log(`\n结果：通过 ${pass}，失败 ${fail}\n`);
  process.exit(fail === 0 ? 0 : 1);
})();
