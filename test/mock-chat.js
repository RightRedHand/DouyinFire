'use strict';
/**
 * 本地模拟「抖音聊天页」，只用于自动化逻辑的端到端测试。
 *
 * 刻意模仿真实页面的两个特征：
 *  1. class 全是无意义哈希（逼出「靠结构而非选择器」的抓取逻辑）
 *  2. 列表可滚动、会话多于一屏（测滚动合并）
 *
 * 运行：node test/mock-chat.js [port]
 * 端点：
 *   GET  /chat            聊天页
 *   GET  /login           未登录页（含登录弹窗 + 二维码）
 *   GET  /verify          身份验证页（刷脸/短信，模拟扫码后的二次校验）
 *   GET  /received        已收到的消息（JSON）
 *   POST /reset           清空收到的消息
 */
const http = require('http');
const zlib = require('zlib');

const PORT = Number(process.argv[2] || 8799);

// ---------------------------------------------------------------- 图片生成

/** 生成一张 size×size 的纯色 PNG（用来当头像/二维码） */
function solidPng(size, rgb) {
  const [r, g, b] = rgb;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const p = row + 1 + x * 3;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}

const AVATAR = solidPng(48, [60, 70, 90]);
const QR = solidPng(200, [255, 255, 255]);
const QR_DATA_URL = 'data:image/png;base64,' + QR.toString('base64');

// ---------------------------------------------------------------- 假数据

const FRIENDS = [
  { name: '小明', preview: '在吗', time: '10:24' },
  { name: '小红', preview: '[图片]', time: '09:12' },
  { name: '阿强', preview: '好的', time: '昨天' },
  { name: '老王', preview: '明天见', time: '昨天' },
  { name: '小美', preview: '收到', time: '前天' },
  { name: '张三', preview: '嗯嗯', time: '10-25' },
  { name: '李四', preview: '[表情]', time: '10-24' },
  { name: '赵五', preview: '哈哈哈', time: '10-23' },
  { name: '钱六', preview: '晚安', time: '10-22' },
  { name: '孙七', preview: '早', time: '10-21' },
  { name: '周八', preview: 'OK', time: '10-20' },
  { name: '吴九', preview: '谢了', time: '10-19' },
  { name: '郑十', preview: '改天聊', time: '10-18' },
  { name: '冯十一', preview: '在的', time: '10-17' },
  { name: '陈十二', preview: '收到收到', time: '10-16' },
];

/** 收到的消息 */
let received = [];

// ---------------------------------------------------------------- 页面

function chatPage() {
  const rows = FRIENDS.map((f, i) => `
      <div class="kXq9vB_${i}" data-idx="${i}" data-e2e="conversation-item">
        <img class="av${i}" src="/avatar?i=${i}" width="40" height="40" alt="">
        <div class="mR7tYu">
          <div class="nP2sQa conversationConversationItemtitle">${f.name}</div>
          <div class="pV8xLc">${f.preview}</div>
        </div>
        <div class="tZ4nKd">${f.time}</div>
      </div>`).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>抖音聊天（模拟）</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, "PingFang SC", sans-serif; background:#161823; color:#e8e8ea; }
  #root { display:flex; height:100vh; }
  .ImLayout_x8a { display:flex; width:100%; }
  .Sidebar_q2m { width: 320px; flex: 0 0 320px; background:#1d1f2b; display:flex; flex-direction:column; }
  .tabs_r7 { display:flex; gap:16px; padding:12px 16px; font-size:14px; color:#9aa0b0; }
  .tabs_r7 span { cursor:pointer; }
  .searchBox_y4 { padding: 0 12px 10px; }
  .searchBox_y4 input { width:100%; height:32px; border-radius:16px; border:none; padding:0 12px; background:#2a2d3d; color:#e8e8ea; }
  .convList_h1 { flex:1; overflow-y:auto; overflow-x:hidden; }
  .convList_h1 > div { display:flex; align-items:center; gap:10px; padding:10px 12px; cursor:pointer; height:64px; }
  .convList_h1 > div:hover { background:#252838; }
  .convList_h1 > div.active { background:#2a2e42; }
  .convList_h1 img { width:40px; height:40px; border-radius:50%; flex:0 0 40px; }
  .mR7tYu { flex:1; min-width:0; }
  .nP2sQa { font-size:14px; line-height:20px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pV8xLc { font-size:12px; color:#8b90a0; line-height:16px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .tZ4nKd { font-size:12px; color:#71768a; flex:0 0 auto; }
  .ChatPane_b5 { flex:1; display:flex; flex-direction:column; background:#161823; }
  .title_c3 { padding:14px 18px; border-bottom:1px solid #23262f; font-size:15px; }
  .msgs_d9 { flex:1; overflow-y:auto; padding:16px 18px; font-size:13px; color:#a8adbd; }
  .msgs_d9 div { margin-bottom:8px; }
  .editorWrap_e2 { padding:12px 18px 18px; border-top:1px solid #23262f; }
  .ed_f6 { min-height:44px; max-height:120px; overflow-y:auto; background:#22252f; border-radius:8px; padding:10px 12px; font-size:14px; outline:none; }
  .ed_f6:empty:before { content: attr(data-ph); color:#6d7285; }
  .err_z1 { color:#fe2c55; font-size:12px; padding:0 18px 8px; }
  .sendBtn_g7 { margin-top:8px; float:right; background:#fe2c55; color:#fff; border:none; border-radius:6px; padding:6px 16px; cursor:pointer; }
</style></head>
<body>
<div id="root"><div id="dark" class="mac-os header-ui">
  <div class="ImLayout_x8a">
    <div class="Sidebar_q2m">
      <div class="tabs_r7"><span class="tabF">好友</span><span class="tabM">消息</span></div>
      <div class="searchBox_y4"><input placeholder="搜索联系人" type="text"></div>
      <div class="convList_h1">${rows}</div>
    </div>
    <div class="ChatPane_b5">
      <div class="title_c3" id="chatTitle">请选择一个会话</div>
      <div class="msgs_d9" id="msgs"></div>
      <div class="err_z1" id="errBox" style="display:none"></div>
      <div class="editorWrap_e2">
        <div class="messageMsgInputcontainer" data-e2e="msg-input">
          <div class="ed_f6" contenteditable="true" data-ph="发送消息…"></div>
        </div>
        <button class="sendBtn_g7">发送</button>
      </div>
    </div>
  </div>
</div></div>
<script>
(function () {
  const list = document.querySelector('.convList_h1');
  const ed = document.querySelector('.ed_f6');
  const msgs = document.getElementById('msgs');
  const title = document.getElementById('chatTitle');
  const errBox = document.getElementById('errBox');
  let current = null;

  function open(name) {
    current = name;
    title.textContent = name;
    msgs.innerHTML = '<div data-e2e="msg-item-content">[' + name + '] 历史消息加载完成</div>';
    errBox.style.display = 'none';
    document.querySelectorAll('.convList_h1 > div').forEach((r) => r.classList.remove('active'));
  }

  list.addEventListener('click', (e) => {
    const row = e.target.closest('.convList_h1 > div');
    if (!row) return;
    row.classList.add('active');
    open(row.querySelector('.nP2sQa').textContent.trim());
    ed.focus();
  });

  function send() {
    const text = (ed.innerText || '').trim();
    if (!text) return;
    if (!current) { title.textContent = '请选择一个会话'; return; }
    if (text.includes('FAIL')) {
      // 模拟风控/发送失败：报错且不清空输入框
      errBox.textContent = '发送失败，请稍后再试';
      errBox.style.display = 'block';
      return;
    }
    msgs.innerHTML += '<div data-e2e="msg-item-content">我: ' + text.replace(/</g, '&lt;') + '</div>';
    msgs.scrollTop = msgs.scrollHeight;
    // 真实抖音发完会残留零宽字符 U+200B（曾导致「没发出去」误判）。
    // 含 ZWSP 的消息用来复现这个场景。
    ed.innerHTML = text.includes('ZWSP') ? '\u200b' : '';
    errBox.style.display = 'none';
    fetch('/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: current, text: text }),
    });
  }

  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  document.querySelector('.sendBtn_g7').addEventListener('click', send);
})();
</script>
</body></html>`;
}

function loginPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>抖音（模拟登录）</title>
<style>
  body { margin:0; height:100vh; display:flex; align-items:center; justify-content:center;
         font-family:-apple-system,"PingFang SC",sans-serif; background:#161823; color:#e8e8ea; }
  .mask_qq { position:fixed; inset:0; background:rgba(0,0,0,.55); display:flex; align-items:center; justify-content:center; }
  .box_ww { background:#1f2230; border-radius:12px; padding:32px 40px; width:520px; text-align:center; }
  .box_ww h2 { font-size:20px; margin:0 0 6px; }
  .box_ww p.sub { color:#8b90a0; font-size:13px; margin:0 0 20px; }
  .qr_ee { width:180px; height:180px; margin:0 auto 14px; background:#fff; border-radius:8px; padding:8px; }
  .qr_ee img { width:164px; height:164px; display:block; }
  .tabs_kk { display:flex; gap:18px; justify-content:center; font-size:13px; color:#9aa0b0; margin-bottom:18px; }
  .tabs_kk span { cursor:pointer; }
  .tabs_kk span.on { color:#fe2c55; border-bottom:2px solid #fe2c55; padding-bottom:3px; }
  .hint_rr { font-size:12px; color:#7b8095; line-height:1.7; }
</style></head>
<body>
<div class="mask_qq"><div class="box_ww">
  <h2>登录后免费畅享高清视频</h2>
  <p class="sub">登录后可同步你的好友与消息</p>
  <div class="tabs_kk"><span class="on">扫码登录</span><span>验证码登录</span><span>密码登录</span></div>
  <div class="qr_ee"><img src="${QR_DATA_URL}" width="164" height="164" alt="二维码"></div>
  <div class="hint_rr">打开抖音 App，点击左上角 ≡ → 扫一扫</div>
  <div class="hint_rr"><span class="refresh_tt" style="cursor:pointer;color:#25f4ee">刷新</span></div>
</div></div>
</body></html>`;
}

/** 模拟扫码后的「身份验证」二次校验页 */
function verifyPage() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>身份验证</title>
<style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#0d0d12;color:#eaeaf0;font-family:system-ui,sans-serif}
.box_zz{width:520px;background:#fff;color:#161823;border-radius:16px;padding:28px 24px;text-align:center}
h2{margin:0 0 8px;font-size:22px}
.sub_yy{font-size:13px;color:#7b8095;margin-bottom:20px}
.opt_uu{display:flex;align-items:center;justify-content:space-between;border:1px solid #eee;border-radius:10px;padding:14px 16px;margin-bottom:10px;font-size:14px}
.hint_rr{font-size:12px;color:#7b8095;margin-top:12px;line-height:1.7}
</style></head>
<body><div class="box_zz">
  <h2>身份验证</h2>
  <p class="sub_yy">为保障账号安全，请先完成身份验证，以确保为本人操作</p>
  <div class="opt_uu"><span>手机刷脸验证</span><span>›</span></div>
  <div class="opt_uu" id="optSms" style="cursor:pointer"><span>接收短信验证码</span><span>›</span></div>
  <div class="opt_uu"><span>发送短信验证</span><span>›</span></div>
  <div id="smsBox" style="display:none;margin-top:12px">
    <input id="smsCode" placeholder="请输入验证码" style="width:200px;padding:10px;font-size:16px" />
    <button id="smsOk" style="padding:10px 18px;font-size:15px">验证</button>
    <div id="smsErr" style="color:#e33;font-size:13px;margin-top:6px"></div>
  </div>
  <div class="hint_rr">测试页：出现本页说明已识别到「身份验证」。短信验证码固定为 123456</div>
</div>
<script>
document.getElementById('optSms').onclick = () => {
  document.getElementById('smsBox').style.display = 'block';
  document.getElementById('smsCode').focus();
};
const submit = () => {
  if (document.getElementById('smsCode').value.trim() === '123456') {
    document.cookie = 'sessionid=mock_verified_session; path=/';
    location.href = '/chat';
  } else {
    document.getElementById('smsErr').textContent = '验证码错误';
  }
};
document.getElementById('smsOk').onclick = submit;
document.getElementById('smsCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
</script>
</body></html>`;
}

// ---------------------------------------------------------------- 服务

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/chat') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(chatPage());
    return;
  }
  if (url.pathname === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(loginPage());
    return;
  }
  if (url.pathname === '/verify') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(verifyPage());
    return;
  }
  if (url.pathname === '/avatar') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(AVATAR);
    return;
  }
  if (url.pathname === '/received') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(received));
    return;
  }
  if (url.pathname === '/reset' && req.method === 'POST') {
    received = [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (url.pathname === '/record' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { received.push(JSON.parse(body)); } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock-chat listening on http://127.0.0.1:${PORT}/chat`);
});
