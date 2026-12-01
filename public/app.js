/* 抖音续火花助手 —— 管理界面逻辑 */
'use strict';

const $ = (id) => document.getElementById(id);

const ui = {
  clock: $('clock'),
  pillLogin: $('pillLogin'),
  pillNext: $('pillNext'),
  btnDiagnose: $('btnDiagnose'),

  qrFrame: $('qrFrame'),
  qrState: $('qrState'),
  btnQr: $('btnQr'),
  btnRefreshQr: $('btnRefreshQr'),
  btnLogout: $('btnLogout'),
  loginHint: $('loginHint'),
  whoAvatar: $('whoAvatar'),
  whoName: $('whoName'),
  whoSub: $('whoSub'),

  friendSearch: $('friendSearch'),
  btnLoadFriends: $('btnLoadFriends'),
  btnSelectAll: $('btnSelectAll'),
  btnSelectNone: $('btnSelectNone'),
  friendGrid: $('friendGrid'),
  friendMeta: $('friendMeta'),
  selCount: $('selCount'),
  btnSaveFriends: $('btnSaveFriends'),

  sendTime: $('sendTime'),
  sendTimeLabel: $('sendTimeLabel'),
  retries: $('retries'),
  delayMin: $('delayMin'),
  delayMax: $('delayMax'),
  messages: $('messages'),
  headless: $('headless'),
  btnSaveConfig: $('btnSaveConfig'),
  btnRunNow: $('btnRunNow'),

  log: $('log'),
  btnClearLog: $('btnClearLog'),
  lastResult: $('lastResult'),

  acctList: $('acctList'),
  btnAddAccount: $('btnAddAccount'),
  btnRenameAccount: $('btnRenameAccount'),
  btnDeleteAccount: $('btnDeleteAccount'),
  logOnlyCurrent: $('logOnlyCurrent'),

  remotePanel: $('remotePanel'),
  remoteHint: $('remoteHint'),
  remoteScreen: $('remoteScreen'),
  remoteImg: $('remoteImg'),
  remoteMask: $('remoteMask'),
  remoteText: $('remoteText'),
  btnRemoteType: $('btnRemoteType'),

  toast: $('toast'),
  modal: $('modal'),
  modalTitle: $('modalTitle'),
  modalLog: $('modalLog'),
  modalClose: $('modalClose'),
};

const LS_ACCOUNT = 'douyinfire.account';
const LS_LOG_FILTER = 'douyinfire.logOnlyCurrent';
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }

const state = {
  accountId: lsGet(LS_ACCOUNT) || '',
  accounts: [],
  cfg: null,
  friends: [],       // 本次读取到的好友（含 selected）
  selected: new Set(), // 界面上的勾选
  loggedIn: false,
  verifying: false,
  loginSession: null,
  pollTimer: null,
  qrShown: false,
  busy: false,
  // 用户正在编辑 / 正在勾选时，别让 5 秒轮询把界面重置掉
  formDirty: false,
  selDirty: false,
  savedKey: '',
  remote: { on: false, timer: null, size: null, inflight: false },
};

/* ---------------------------------------------------------------- 工具 */
function toast(msg, kind = '') {
  ui.toast.textContent = msg;
  ui.toast.className = 'toast show ' + kind;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { ui.toast.className = 'toast ' + kind; }, 2600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok || (data && data.ok === false)) {
    throw new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

/** 当前账号的接口 */
function acctApi(path, opts) {
  if (!state.accountId) return Promise.reject(new Error('还没有账号'));
  return api(`/api/accounts/${encodeURIComponent(state.accountId)}${path}`, opts);
}

function currentAccount() {
  return state.accounts.find((a) => a.id === state.accountId) || null;
}

function setBtn(btn, text, disabled) {
  if (text != null) btn.textContent = text;
  btn.disabled = !!disabled;
}

async function withBusy(btn, label, fn) {
  const old = btn.textContent;
  setBtn(btn, label, true);
  try { return await fn(); }
  finally { setBtn(btn, old, false); }
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/* ---------------------------------------------------------------- 日志 */
/** 历史日志行没有 accountId，按行内的 [tag@账号名] 反查 */
function accountIdOfLine(line) {
  const m = /\[[\w-]+@([^\]]+)\]/.exec(line || '');
  if (!m) return '';
  const a = state.accounts.find((x) => x.name === m[1]);
  return a ? a.id : '?';
}

function logLineHidden(acct) {
  return !!(ui.logOnlyCurrent.checked && acct && acct !== state.accountId);
}

function applyLogFilter() {
  for (const el of ui.log.children) el.hidden = logLineHidden(el.dataset.acct);
  ui.log.scrollTop = ui.log.scrollHeight;
}

function appendLog(line, cls, accountId) {
  const atBottom = ui.log.scrollTop + ui.log.clientHeight >= ui.log.scrollHeight - 30;
  const span = document.createElement('span');
  span.className = cls || 'l-info';
  span.textContent = line + '\n';
  const acct = accountId || accountIdOfLine(line);
  if (acct) span.dataset.acct = acct;
  span.hidden = logLineHidden(acct);
  ui.log.appendChild(span);
  // 限制行数，避免长时间运行内存膨胀
  while (ui.log.childElementCount > 1200) ui.log.removeChild(ui.log.firstElementChild);
  if (atBottom) ui.log.scrollTop = ui.log.scrollHeight;
}

function classify(line) {
  if (/\[(ERROR|错误)\]|失败|异常|错误/.test(line)) return 'l-error';
  if (/\[(WARN|警告)\]|超时|未找到|重试/.test(line)) return 'l-warn';
  if (/\[(OK|成功)\]|成功|已启动|已更新|已保存/.test(line)) return 'l-ok';
  return 'l-info';
}

function connectStream() {
  if (!window.EventSource) return;
  const es = new EventSource('/api/stream');
  es.onmessage = (ev) => {
    try {
      const d = JSON.parse(ev.data);
      if (d.line) appendLog(d.line, d.level ? 'l-' + d.level : classify(d.line), d.accountId);
    } catch { /* ignore */ }
  };
  es.onerror = () => {
    // 断线后由浏览器自动重连；这里只在首次失败时提示
    if (!connectStream._warned) {
      connectStream._warned = true;
      appendLog('[界面] 日志流断开，正在重连…', 'l-warn');
    }
  };
  es.onopen = () => { connectStream._warned = false; };
}

/* ---------------------------------------------------------------- 账号 */
function acctSub(a) {
  if (a.executing) return a.queued ? '排队等待发送…' : '正在发送…';
  const parts = [a.sendTime, `${a.friends} 位好友`];
  parts.push(a.todayDone ? '今日已完成' : (a.lastResult && a.lastResult.failed ? '上次有失败' : '今日待发送'));
  return parts.join(' · ');
}

function renderAccounts() {
  ui.acctList.innerHTML = state.accounts.map((a) => {
    const cls = a.executing || a.verification ? 'busy' : a.loggedIn ? 'on' : 'off';
    const cur = a.id === state.accountId;
    const who = a.loggedIn ? (a.nickname ? `已登录：${a.nickname}` : '已登录') : (a.verification ? '待身份验证' : '未登录');
    return `<button class="acct ${cls}${cur ? ' cur' : ''}" role="tab" aria-selected="${cur}" data-id="${esc(a.id)}" title="${esc(who)}">
      <i class="dot"></i>
      <span><span class="an">${esc(a.name)}</span><span class="as">${esc(acctSub(a))}</span></span>
    </button>`;
  }).join('');
  ui.btnDeleteAccount.disabled = state.accounts.length <= 1;
}

async function refreshAccounts() {
  const d = await api('/api/accounts');
  state.accounts = d.accounts || [];
  if (!state.accounts.some((a) => a.id === state.accountId) && state.accounts.length) {
    // 记住的账号已被删除（或首次打开）：落到第一个
    selectAccount(state.accounts[0].id, { silent: true });
  }
  renderAccounts();
  return d;
}

/** 切换账号：清掉上一个账号留在界面上的一切（二维码、好友、表单、轮询） */
function selectAccount(id, { silent = false } = {}) {
  if (id === state.accountId && state.cfg) return;
  state.accountId = id;
  lsSet(LS_ACCOUNT, id);
  clearInterval(state.pollTimer);
  Object.assign(state, {
    cfg: null, friends: [], selected: new Set(), loggedIn: false, verifying: false,
    loginSession: null, qrShown: false, formDirty: false, selDirty: false, savedKey: '',
  });
  ui.friendSearch.value = '';
  ui.qrFrame.innerHTML = '<div class="qrEmpty"><div class="qrSkeleton"></div><p>点击右侧按钮获取二维码</p></div>';
  ui.qrState.className = 'qrState';
  ui.qrState.textContent = '';
  ui.loginHint.textContent = '用抖音 App 扫描二维码';
  ui.btnQr.textContent = '获取二维码';
  ui.btnQr.disabled = false;
  showRemote(false);
  renderFriends();
  renderAccounts();
  applyLogFilter();
  if (!silent) refreshStatus();
}

async function addAccount() {
  const name = (prompt('新账号名称（仅用于区分，比如「大号」「小号」）') || '').trim();
  if (!name) return;
  try {
    const d = await api('/api/accounts', { method: 'POST', body: JSON.stringify({ name }) });
    toast(`已添加账号「${d.account.name}」，请扫码登录`, 'ok');
    await refreshAccounts();
    selectAccount(d.account.id);
  } catch (e) { toast(e.message, 'err'); }
}

async function renameAccount() {
  const a = currentAccount();
  if (!a) return;
  const name = (prompt('账号名称', a.name) || '').trim();
  if (!name || name === a.name) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(a.id)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    toast('已重命名', 'ok');
    await refreshAccounts();
  } catch (e) { toast(e.message, 'err'); }
}

async function deleteAccount() {
  const a = currentAccount();
  if (!a) return;
  if (state.accounts.length <= 1) { toast('至少保留一个账号', 'err'); return; }
  if (!confirm(`删除账号「${a.name}」？\n\n该账号的登录态、好友选择、消息设置和发送记录都会被删除，且不可恢复。`)) return;
  await withBusy(ui.btnDeleteAccount, '删除中…', async () => {
    try {
      await api(`/api/accounts/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
      toast(`已删除账号「${a.name}」`, 'ok');
      await refreshAccounts();
      await refreshStatus();
    } catch (e) { toast(e.message, 'err'); }
  });
  renderAccounts(); // withBusy 结束会把按钮恢复可用，这里按账号数重新判定
}

/* ---------------------------------------------------------------- 远程验证 */
function showRemote(on) {
  if (on === state.remote.on) return;
  state.remote.on = on;
  ui.remotePanel.hidden = !on;
  clearTimeout(state.remote.timer);
  if (on) {
    ui.remoteMask.hidden = false;
    ui.remoteMask.textContent = '正在加载画面…';
    ui.remoteImg.removeAttribute('src');
    refreshRemote();
  } else {
    state.remote.size = null;
  }
}

async function refreshRemote() {
  clearTimeout(state.remote.timer);
  if (!state.remote.on) return;
  if (!state.remote.inflight) {
    state.remote.inflight = true;
    const id = state.accountId;
    try {
      const d = await acctApi('/remote/screen');
      if (id === state.accountId && state.remote.on) {
        ui.remoteImg.src = d.image;
        state.remote.size = { w: d.width, h: d.height };
        ui.remoteMask.hidden = true;
      }
    } catch (e) {
      ui.remoteMask.hidden = false;
      ui.remoteMask.textContent = e.message;
    } finally {
      state.remote.inflight = false;
    }
  }
  if (state.remote.on) state.remote.timer = setTimeout(refreshRemote, 1200);
}

/** 把点在图片上的位置换算成页面坐标（图片按 contain 缩放，可能有留边） */
function remotePoint(ev) {
  const sz = state.remote.size;
  if (!sz) return null;
  const r = ui.remoteImg.getBoundingClientRect();
  const scale = Math.min(r.width / sz.w, r.height / sz.h);
  const ox = (r.width - sz.w * scale) / 2;
  const oy = (r.height - sz.h * scale) / 2;
  const x = (ev.clientX - r.left - ox) / scale;
  const y = (ev.clientY - r.top - oy) / scale;
  if (x < 0 || y < 0 || x > sz.w || y > sz.h) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

async function remoteAction(path, body) {
  try {
    await acctApi(path, { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    toast(e.message, 'err');
  }
  // 页面响应需要一点时间，稍等再刷新画面
  setTimeout(refreshRemote, 350);
}

async function remoteSendText() {
  const text = ui.remoteText.value;
  if (!text) { ui.remoteText.focus(); return; }
  await remoteAction('/remote/type', { text });
  ui.remoteText.value = '';
}

/* ---------------------------------------------------------------- 状态渲染 */
function renderLogin(browser) {
  const logged = !!(browser && browser.loggedIn);
  const verifying = !!(!logged && browser && browser.verification);
  state.loggedIn = logged;
  state.verifying = verifying;

  ui.pillLogin.className = 'pill ' + (logged ? 'on' : verifying ? 'busy' : 'off');
  ui.pillLogin.querySelector('span').textContent = logged
    ? '已登录' + (browser.nickname ? ' · ' + browser.nickname : '')
    : verifying ? '待身份验证' : '未登录';

  if (logged) {
    // 浏览器闲着会被关掉，这时登录状态来自上次校验的缓存——票据还在 profile 里，
    // 下次发消息时浏览器会带着它重新起来。所以标成「上次校验」，别谎称刚刚验证过。
    const cached = !!browser.loginCached;
    ui.whoName.textContent = browser.nickname || '已登录';
    ui.whoSub.textContent = cached ? '浏览器已休眠，发消息时会自动唤起' : '账号已就绪，可选择好友';
    ui.loginHint.textContent = '已登录，无需扫码';
    ui.btnQr.textContent = '已登录';
    ui.btnQr.disabled = true;
    ui.qrFrame.innerHTML =
      '<div class="qrEmpty"><div style="font-size:38px;line-height:1">✅</div><p>已登录</p></div>';
    ui.qrState.className = cached ? 'qrState warn' : 'qrState ok';
    ui.qrState.textContent = cached
      ? '上次校验：已登录' + (browser.loginCheckedAt ? '（' + browser.loginCheckedAt + '）' : '')
      : '登录状态有效';
    state.qrShown = false;
  } else {
    ui.whoName.textContent = '未登录';
    ui.whoSub.textContent = '请先扫码登录抖音账号';
    if (ui.btnQr.disabled) { ui.btnQr.textContent = '获取二维码'; ui.btnQr.disabled = false; }
  }

  // 扫码中状态
  const sess = browser && browser.loginSession;
  state.loginSession = sess;
  if (!logged && sess) {
    if (sess.state === 'verify') {
      // 扫码成功但抖音要求刷脸/短信：必须在弹出的窗口里人工完成
      ui.qrFrame.innerHTML =
        '<div class="qrEmpty"><div style="font-size:38px;line-height:1">🛡️</div><p>需要身份验证</p></div>';
      state.qrShown = false;
      ui.qrState.className = 'qrState warn';
      ui.qrState.textContent = sess.message || '请在浏览器窗口中完成身份验证';
      ui.loginHint.textContent = sess.remote
        ? '请在下方「远程验证」画面中完成验证'
        : '已为你打开浏览器窗口，请在里面完成验证';
      ui.whoName.textContent = '待身份验证';
      ui.whoSub.textContent = '扫码已成功，还差抖音的身份验证';
      startLoginPoll();
    } else if (sess.state === 'pending') {
      // 刷新页面后把仍在有效期的二维码画回来（不重新拉取）
      if (browser.qr && !state.qrShown) {
        ui.qrFrame.innerHTML = `<img src="${browser.qr}" alt="登录二维码" />`;
        state.qrShown = true;
        ui.loginHint.textContent = '二维码 5 分钟内有效';
      }
      ui.qrState.className = 'qrState warn';
      ui.qrState.textContent = '二维码已就绪，等待手机扫码确认…';
      startLoginPoll();
    } else if (sess.state === 'expired' || sess.state === 'failed') {
      ui.qrState.className = 'qrState err';
      ui.qrState.textContent = sess.message || '二维码已失效，请刷新';
      state.qrShown = false;
    }
  }
  if (!logged && !sess) state.qrShown = false;
  showRemote(!!(!logged && sess && sess.state === 'verify' && sess.remote));
}

function renderNext(sched) {
  if (!sched) return;
  const done = sched.todayDone;
  ui.pillNext.className = 'pill ' + (sched.executing ? 'busy' : done ? 'on' : '');
  const next = sched.nextAt ? sched.nextAt.replace(/^\d{4}-\d{2}-\d{2}\s/, '') : '—';
  ui.pillNext.querySelector('span').textContent = sched.executing
    ? '正在发送…'
    : done ? '今日已完成' : '下次 ' + next;
  ui.pillNext.title = sched.nextAt ? '下次执行：' + sched.nextAt : '';
}

function fillConfig(cfg, force = false) {
  state.cfg = cfg;

  // 表单：用户改过就别覆盖，否则 5 秒轮询会把正在输入的内容清掉
  if (force || !state.formDirty) {
    ui.sendTime.value = cfg.sendTime || '00:00';
    ui.retries.value = cfg.retries;
    const d = cfg.friendDelayMs || [2500, 7000];
    ui.delayMin.value = Math.round((d[0] || 0) / 1000);
    ui.delayMax.value = Math.round((d[1] || 0) / 1000);
    ui.messages.value = (cfg.messages || []).join('\n');
    ui.headless.checked = cfg.headless !== false;
    state.formDirty = false;
  }
  ui.sendTimeLabel.textContent = cfg.sendTime || '00:00';

  // 已选好友：只有服务端保存的选择变了才重建，避免把用户刚勾的点掉
  const key = (cfg.friends || [])
    .filter((f) => f.enabled !== false)
    .map((f) => f.name)
    .sort()
    .join('\u0001');
  if (force || (!state.selDirty && key !== state.savedKey)) {
    state.selected = new Set(
      (cfg.friends || []).filter((f) => f.enabled !== false).map((f) => f.name)
    );
    state.savedKey = key;
    state.selDirty = false;
    renderFriends();
  }
  updateSelCount();
}

/* ---------------------------------------------------------------- 好友列表 */
function renderFriends() {
  const kw = (ui.friendSearch.value || '').trim().toLowerCase();

  // 已选好友里可能有本次没读到的（比如还没点「读取好友列表」，或对方不在当前会话里）。
  // 把它们也画出来，否则界面会显示「暂无好友」，让人既看不到已选的是谁、也没法取消勾选。
  const known = new Set(state.friends.map((f) => f.name));
  const extra = [...state.selected]
    .filter((n) => !known.has(n))
    .map((n) => ({ name: n, avatar: '', selectedOnly: true }));
  const all = state.friends.concat(extra);
  const list = all.filter((f) => !kw || f.name.toLowerCase().includes(kw));

  ui.friendGrid.innerHTML = list.map((f) => {
    const sel = state.selected.has(f.name);
    const initial = esc((f.name || '?').slice(0, 1));
    const avatar = f.avatar
      ? `<img src="${esc(f.avatar)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'fa',textContent:'${initial}'}))" />`
      : `<div class="fa">${initial}</div>`;
    return `<div class="friend${sel ? ' sel' : ''}" data-name="${esc(f.name)}" title="${esc(f.name)}">
      ${avatar}
      <span class="nm">${esc(f.name)}</span>
      <span class="tick">✓</span>
    </div>`;
  }).join('');

  ui.friendMeta.textContent = state.friends.length
    ? `共 ${state.friends.length} 个会话${kw ? `，筛选出 ${list.length} 个` : ''}`
    : (extra.length
      ? `已选 ${extra.length} 位（还没读取列表，点「读取好友列表」可看到全部会话）`
      : '点击「读取好友列表」拉取聊天会话');
  updateSelCount();
}

function updateSelCount() {
  ui.selCount.textContent = `已选 ${state.selected.size} 位`;
}

async function loadFriends() {
  if (!state.loggedIn) { toast('请先扫码登录', 'err'); return; }
  await withBusy(ui.btnLoadFriends, '读取中…', async () => {
    try {
      const id = state.accountId;
      const data = await acctApi('/friends');
      if (id !== state.accountId) return;
      state.friends = data.friends || [];
      // 服务端已选但本次未读到的，保留在勾选集合里（避免误清）
      renderFriends();
      if (!state.friends.length) toast('没有读到会话，确认已登录且聊天页加载完成', 'err');
      else toast(`读取到 ${state.friends.length} 个会话`, 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

/* ---------------------------------------------------------------- 扫码登录 */
async function startQr(auto = false, force = false) {
  if (state.loggedIn) { toast('已登录'); return; }
  try {
    await withBusy(ui.btnQr, '获取中…', async () => {
      const r = await acctApi('/login/qr', { method: 'POST', body: JSON.stringify({ force }) });
      if (r.alreadyLoggedIn) {
        toast('已处于登录状态', 'ok');
        await refreshStatus();
        return;
      }
      if (r.qr) {
        ui.qrFrame.innerHTML = `<img src="${r.qr}" alt="登录二维码" />`;
        ui.qrState.className = 'qrState warn';
        ui.qrState.textContent = '请用抖音 App 扫码，并在手机上确认';
        ui.loginHint.textContent = '二维码 5 分钟内有效';
        state.qrShown = true;
        startLoginPoll();
        if (!auto) toast('二维码已就绪，请用抖音 App 扫码', 'ok');
      } else {
        ui.qrState.className = 'qrState err';
        ui.qrState.textContent = '未取到二维码，试试「显示浏览器窗口」模式';
        toast('未取到二维码', 'err');
      }
    });
  } catch (e) {
    ui.qrState.className = 'qrState err';
    ui.qrState.textContent = e.message;
    toast(e.message, 'err');
  }
}

function startLoginPoll() {
  clearInterval(state.pollTimer);
  let ticks = 0;
  state.pollTimer = setInterval(async () => {
    ticks += 1;
    if (ticks > 160) { // ~5.3 分钟
      clearInterval(state.pollTimer);
      ui.qrState.className = 'qrState err';
      ui.qrState.textContent = '等待扫码超时，请刷新二维码';
      return;
    }
    try {
      const id = state.accountId;
      const s = await acctApi('/login/state');
      if (id !== state.accountId) { clearInterval(state.pollTimer); return; }
      if (s.loggedIn) {
        clearInterval(state.pollTimer);
        showRemote(false);
        toast('登录成功', 'ok');
        await refreshStatus();
        if (!state.friends.length) setTimeout(loadFriends, 1200);
      } else if (s.loginSession && s.loginSession.state === 'verify') {
        // 扫码成功但需人工验证：继续轮询，别超时打断
        ticks = 0;
        ui.qrState.className = 'qrState warn';
        ui.qrState.textContent = s.loginSession.message || '请在浏览器窗口中完成身份验证';
        showRemote(!!s.loginSession.remote);
      } else if (s.loginSession && (s.loginSession.state === 'expired' || s.loginSession.state === 'failed')) {
        clearInterval(state.pollTimer);
        ui.qrState.className = 'qrState err';
        ui.qrState.textContent = s.loginSession.message || '二维码已失效，请刷新';
      }
    } catch { /* 忽略瞬时错误，下一轮再试 */ }
  }, 2000);
}

async function refreshQr() {
  ui.qrFrame.innerHTML = '<div class="qrEmpty"><div class="qrSkeleton"></div><p>正在刷新…</p></div>';
  ui.qrState.textContent = '';
  await startQr(true, true);
}

/* ---------------------------------------------------------------- 保存设置 */
function readConfigForm() {
  const lo = Math.max(0, Number(ui.delayMin.value) || 0) * 1000;
  const hi = Math.max(0, Number(ui.delayMax.value) || 0) * 1000;
  const messages = ui.messages.value.split('\n').map((s) => s.trim()).filter(Boolean);
  return {
    sendTime: ui.sendTime.value || '00:00',
    retries: Number(ui.retries.value) || 0,
    friendDelayMs: [lo, Math.max(lo, hi)],
    messages: messages.length ? messages : ['续火花'],
    headless: !!ui.headless.checked,
  };
}

async function saveConfig() {
  await withBusy(ui.btnSaveConfig, '保存中…', async () => {
    try {
      const data = await acctApi('/config', {
        method: 'PUT',
        body: JSON.stringify(readConfigForm()),
      });
      state.formDirty = false;
      fillConfig(data.config, true);
      toast('设置已保存', 'ok');
      await refreshStatus();
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

async function saveFriends() {
  await withBusy(ui.btnSaveFriends, '保存中…', async () => {
    try {
      const names = [...state.selected];
      await acctApi('/friends/select', {
        method: 'POST',
        body: JSON.stringify({ names }),
      });
      toast(`已保存 ${names.length} 位好友`, 'ok');
      state.selDirty = false;
      await refreshStatus();
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

async function runNow() {
  if (!state.loggedIn) { toast('请先扫码登录', 'err'); return; }
  if (!state.selected.size) { toast('还没有选择好友', 'err'); return; }
  const acct = currentAccount();
  if (!confirm(`用账号「${acct ? acct.name : ''}」立即向已选 ${state.selected.size} 位好友发送消息？`)) return;

  await withBusy(ui.btnRunNow, '执行中…', async () => {
    try {
      const data = await acctApi('/run-now', { method: 'POST', body: '{}' });
      const r = data.result || {};
      toast(`完成：成功 ${r.ok || 0} / 共 ${r.total || 0}${r.failed ? '，失败 ' + r.failed : ''}`,
        r.failed ? 'err' : 'ok');
      await refreshStatus();
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

/* ---------------------------------------------------------------- 状态刷新 */
async function refreshStatus() {
  try {
    await refreshAccounts();
    const id = state.accountId;
    const d = await acctApi('/status');
    if (id !== state.accountId) return null; // 请求期间切换了账号，丢弃旧结果
    ui.clock.textContent = `北京时间 ${d.now}`;
    // 第一次渲染强制填充，之后交给脏标记决定是否覆盖
    const first = !state.cfg;
    fillConfig(d.config, first);
    renderLogin(d.browser || {});
    renderNext(d.scheduler);

    if (!ui.sendTimeLabel.textContent) ui.sendTimeLabel.textContent = d.config.sendTime;

    const lr = d.state && d.state.lastResult;
    if (lr) {
      ui.lastResult.textContent =
        `上次：${(lr.at || '').replace(/^\d{4}-\d{2}-\d{2}\s/, '')} · 成功 ${lr.ok}/${lr.total}` +
        (lr.failed ? ` · 失败 ${lr.failed}` : '');
    } else {
      ui.lastResult.textContent = '尚未执行过';
    }
    return d;
  } catch (e) {
    ui.pillLogin.className = 'pill off';
    ui.pillLogin.querySelector('span').textContent = '服务未连接';
    return null;
  }
}

/* ---------------------------------------------------------------- 事件绑定 */
function bind() {
  ui.btnQr.addEventListener('click', () => startQr(false));
  ui.btnRefreshQr.addEventListener('click', refreshQr);

  ui.btnLogout.addEventListener('click', async () => {
    const acct = currentAccount();
    if (!confirm(`退出账号「${acct ? acct.name : ''}」的抖音登录？退出后需要重新扫码才能发送。`)) return;
    await withBusy(ui.btnLogout, '退出中…', async () => {
      try {
        await acctApi('/logout', { method: 'POST', body: '{}' });
        state.friends = [];
        state.selected.clear();
        renderFriends();
        ui.qrFrame.innerHTML = '<div class="qrEmpty"><div class="qrSkeleton"></div><p>点击「获取二维码」</p></div>';
        toast('已退出登录', 'ok');
        await refreshStatus();
      } catch (e) { toast(e.message, 'err'); }
    });
  });

  ui.btnLoadFriends.addEventListener('click', loadFriends);
  ui.btnSaveFriends.addEventListener('click', saveFriends);

  ui.friendSearch.addEventListener('input', renderFriends);

  ui.friendGrid.addEventListener('click', (ev) => {
    const el = ev.target.closest('.friend');
    if (!el) return;
    const name = el.dataset.name;
    if (state.selected.has(name)) state.selected.delete(name);
    else state.selected.add(name);
    state.selDirty = true;
    el.classList.toggle('sel', state.selected.has(name));
    updateSelCount();
  });

  ui.btnSelectAll.addEventListener('click', () => {
    state.friends.forEach((f) => state.selected.add(f.name));
    state.selDirty = true;
    renderFriends();
  });

  ui.btnSelectNone.addEventListener('click', () => {
    state.selected.clear();
    state.selDirty = true;
    renderFriends();
  });

  ui.btnSaveConfig.addEventListener('click', saveConfig);
  ui.btnRunNow.addEventListener('click', runNow);

  // 标记「用户正在改」，让轮询暂停覆盖
  for (const el of [ui.sendTime, ui.retries, ui.delayMin, ui.delayMax, ui.messages, ui.headless]) {
    el.addEventListener('input', () => { state.formDirty = true; });
    el.addEventListener('change', () => { state.formDirty = true; });
  }

  ui.sendTime.addEventListener('change', () => {
    ui.sendTimeLabel.textContent = ui.sendTime.value || '00:00';
  });

  ui.btnClearLog.addEventListener('click', () => { ui.log.textContent = ''; });

  ui.acctList.addEventListener('click', (ev) => {
    const el = ev.target.closest('.acct');
    if (el) selectAccount(el.dataset.id);
  });
  ui.remoteImg.addEventListener('click', (ev) => {
    const pt = remotePoint(ev);
    if (pt) remoteAction('/remote/click', pt);
  });
  ui.btnRemoteType.addEventListener('click', remoteSendText);
  ui.remoteText.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); remoteSendText(); }
  });
  ui.remotePanel.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-key],button[data-scroll]');
    if (!b) return;
    if (b.dataset.key) remoteAction('/remote/key', { key: b.dataset.key });
    else remoteAction('/remote/scroll', { dy: Number(b.dataset.scroll) });
  });

  ui.btnAddAccount.addEventListener('click', addAccount);
  ui.btnRenameAccount.addEventListener('click', renameAccount);
  ui.btnDeleteAccount.addEventListener('click', deleteAccount);

  ui.logOnlyCurrent.checked = lsGet(LS_LOG_FILTER) === '1';
  ui.logOnlyCurrent.addEventListener('change', () => {
    lsSet(LS_LOG_FILTER, ui.logOnlyCurrent.checked ? '1' : '0');
    applyLogFilter();
  });

  ui.btnDiagnose.addEventListener('click', async () => {
    await withBusy(ui.btnDiagnose, '检查中…', async () => {
      try {
        const d = await acctApi('/diagnose');
        openModal('页面诊断', JSON.stringify(d.info, null, 2));
      } catch (e) { openModal('页面诊断', '失败：' + e.message); }
    });
  });

  ui.modalClose.addEventListener('click', closeModal);
  ui.modal.addEventListener('click', (e) => { if (e.target === ui.modal) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // 保存前快捷键
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      saveConfig();
    }
  });
}

function openModal(title, text) {
  ui.modalTitle.textContent = title;
  ui.modalLog.textContent = text;
  ui.modal.classList.add('show');
}
function closeModal() { ui.modal.classList.remove('show'); }

/* ---------------------------------------------------------------- 启动 */
(async function init() {
  bind();
  connectStream();
  await refreshStatus();

  // 每 5 秒同步一次状态（登录态、下次执行时间）
  setInterval(refreshStatus, 5000);

  // 二维码补画由 refreshStatus → renderLogin 处理，这里不额外拉取
}());
