// AI 页面：按需启动的服务端 Chromium（每账号独立 profile，CDP 截图流 + 输入转发）
//
// 设计目标：
//   - 隔离：每个账号一个持久 profile（<dataDir>/webview/<acctId>/），Cookie / localStorage
//     互不串号；打开的是官方 AI 页面 https://agent.teleai.com.cn/teleagent
//   - 省资源：默认不常驻；同一时刻只保留 1 个账号的会话；无输入且页面静止超过 idleMs
//     （默认 5 分钟）自动关闭浏览器，内存归零
//   - 不依赖任何 npm 包：直接用 Node 22 内置的 WebSocket 连 CDP
//
// 流程：spawn chromium（--remote-debugging-port=0）→ 从 profile 下的 DevToolsActivePort
//       读端口 → /json/list 找页面目标 → CDP 注入非 HttpOnly 的 operationToken Cookie
//       （页面用 document.cookie 读取它当 access token，设成 HttpOnly 会 401）
//       → navigate → Page.startScreencast 持续拿 JPEG 帧。
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const AI_URL = 'https://agent.teleai.com.cn/teleagent';
const VIEW = { width: 1280, height: 860 };
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const START_TIMEOUT_MS = 30000;
const FRAME_ACK_GAP_MS = 55; // screencastFrameAck 节流上限：≈18fps（v2.2.73）。前端解码已挪到线程池，90ms(11fps) 观感像幻灯片，回落到 55ms 跟手很多
const JPEG_QUALITY = 82;     // 55 太糊（小字发虚、边缘振铃）；82 在清晰度与体积间平衡
const LOAD_GATE_MS = 12000;  // 导航/刷新后最多拦这么久，超时即便没收到 load 也放行帧
const LOAD_SETTLE_MS = 400;  // load 之后先等这么久做第一轮检查（首屏渲染/水合跑起来）
const STABLE_QUIET_MS = 700; // 画面连续这么久没有新帧（渲染稳定）才放行：骨架屏→整页跳变不能落到用户眼前
const STABLE_MAX_MS = 6000;  // 正文出现后最多再等这么久，页面一直有动画/轮询时兜底放行

// 只有这些控制键单独发 CDP 按键事件；可见字符（含中文输入法）统一走 Input.insertText
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
};

// 输出帧尺寸：渲染密度由 scale 决定（上限 vw*scale），实际 screencast 输出宽度再受客户端
// 请求的 wantW 约束（夹在 960 与上限之间），等比例缩放高度。
function frameSize(vw, vh, scale, wantW) {
  const fullW = vw * scale;
  const w = Number(wantW);
  const outW = (Number.isFinite(w) && w > 0) ? Math.max(960, Math.min(fullW, Math.round(w))) : fullW;
  return { w: outW, h: Math.round(outW * vh / vw) };
}

function clampNum(v, lo, hi, dflt = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

// 导航门闸：导航 / 刷新期间 Chromium 会先出 about:blank 白屏与半成品中间帧，直接放给前端
// 就是「打开页面先白闪一下再出内容」。load 事件到达前先当成「无变化」（前端继续显示遮罩/旧帧），
// 超时兜底放行，避免页面 load 事件始终不来时永远黑屏。
function armLoadGate(sess, ms) {
  clearTimeout(sess.loadTimer);
  clearTimeout(sess.settleTimer);
  sess.settleTimer = null;
  sess.gateEpoch = (sess.gateEpoch || 0) + 1;
  sess.loading = true;
  sess.loadTimer = setTimeout(() => {
    sess.loading = false;
    sess.loadTimer = null;
  }, ms);
  if (sess.loadTimer.unref) sess.loadTimer.unref();
}
// 首屏是否已渲染出文字：白屏/空壳文档没有正文；官方页加载完后才有界面文字。
// 冷启动时 load + 500ms 偶尔还只有白壳（实测首帧仍是 about:blank 白屏），故放行前再核对一次。
const GATE_TEXT_EXPR = "document.readyState !== 'loading' && !!(document.body && document.body.innerText.trim().length > 20)";
// load 事件到了先不立刻放行：官方页是 SPA，load 时只有骨架屏（灰块占位）和半成品 DOM，
// 之后 1~4 秒才逐个水合/拉数据/弹提示（实测首帧骨架 → 2 秒内整页跳变成成品）。
// 判据：
//   1) 页面已有正文（不是 about:blank / 空壳文档）
//   2) 从「正文出现」起，截图流连续 quietMs 没有新帧（画面稳定）才开闸；
//      期间每来一帧新画面（水合、卡片、弹窗、logo…）都会重置计时，整页跳变不会落到用户眼前
//   3) 正文出现后最多等 maxMs：页面一直有动画（轮播/光标/轮询）时兜底放行
function settleLoadGate(sess, cdp, ms, quietMs, maxMs) {
  if (!sess.loading || !cdp) return;
  clearTimeout(sess.loadTimer);
  sess.loadTimer = null;
  clearTimeout(sess.settleTimer);
  const epoch = sess.gateEpoch || 0;
  const live = () => sess.alive && sess.loading && (sess.gateEpoch || 0) === epoch;
  const quietNeed = Number.isFinite(quietMs) ? quietMs : STABLE_QUIET_MS;
  const waitMax = Number.isFinite(maxMs) ? maxMs : STABLE_MAX_MS;
  const t0 = Date.now();
  let textOkAt = 0;
  const check = async () => {
    if (!live()) return;
    const now = Date.now();
    let ok = false;
    try {
      const r = await cdp.send('Runtime.evaluate', { expression: GATE_TEXT_EXPR, returnByValue: true });
      ok = !!(r && r.result && r.result.value === true);
    } catch { clearLoadGate(sess); return; } // CDP 出问题不卡死：直接放行
    if (!live()) return;
    if (ok) {
      if (!textOkAt) textOkAt = now;
      // 从「正文出现」与「最后一帧画面」里较晚的那个时刻起算静置：期间来新帧就重新计时
      const quietBase = Math.max(sess.lastFrameAt || 0, textOkAt);
      if (now - quietBase >= quietNeed || now - textOkAt >= waitMax) { clearLoadGate(sess); return; }
    } else if (now - t0 >= waitMax) {
      clearLoadGate(sess); return; // 一直没有正文（纯 canvas / 空白页）：兜底放行
    }
    sess.settleTimer = setTimeout(check, 100);
    if (sess.settleTimer.unref) sess.settleTimer.unref();
  };
  sess.settleTimer = setTimeout(check, Math.max(0, Number.isFinite(ms) ? ms : LOAD_SETTLE_MS));
  if (sess.settleTimer.unref) sess.settleTimer.unref();
}
function clearLoadGate(sess) {
  clearTimeout(sess.loadTimer);
  clearTimeout(sess.settleTimer);
  sess.loadTimer = null;
  sess.settleTimer = null;
  sess.gateEpoch = (sess.gateEpoch || 0) + 1;
  sess.loading = false;
}

// 递归改属主：把某账号的 profile 目录整体交给降权后的 Chromium 用户
function chownTree(dir, uid, gid) {
  const st = fs.lstatSync(dir);
  fs.chownSync(dir, uid, gid);
  if (st.isDirectory()) {
    for (const n of fs.readdirSync(dir)) chownTree(path.join(dir, n), uid, gid);
  }
}

// ---------- 极简 CDP 客户端（Node 22 内置 WebSocket） ----------
class Cdp {
  constructor(wsUrl) {
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ws = new WebSocket(wsUrl);
    this.ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'CDP error')); else p.resolve(m.result);
      } else if (m.method) {
        const fns = this.handlers.get(m.method);
        if (fns) for (const fn of fns) { try { fn(m.params); } catch { /* 单次回调失败不影响连接 */ } }
      }
    });
    const failAll = (err) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => failAll(new Error('CDP 连接已断开')));
    this.ws.addEventListener('error', () => failAll(new Error('CDP 连接失败')));
  }
  open() {
    if (this.closed) return Promise.reject(new Error('CDP 连接已断开'));
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP 连接超时')), 10000);
      if (t.unref) t.unref();
      this.ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('CDP 连接失败')); }, { once: true });
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已断开'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, 15000);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

class AiView {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir;
    this.log = opts.log || { info() {}, warn() {}, error() {} };
    this.chrome = opts.chrome || process.env.TA_CHROME || 'chromium';
    // 以 root 身份运行时把 Chromium 降到 nobody（见 _start）：渲染进程被攻破也读不到
    // /app/data 下 root 600 的配置与账号凭据（profile 自身必需的 Cookie 除外）
    const cu = Number(opts.chromeUid || process.env.TA_CHROME_UID || 0);
    this.dropUid = (typeof process.getuid === 'function' && process.getuid() === 0) ? (cu || 65534) : null;
    const idle = Number(opts.idleMs || process.env.TA_AIVIEW_IDLE_MS || DEFAULT_IDLE_MS);
    this.idleMs = Number.isFinite(idle) && idle >= 30000 ? idle : DEFAULT_IDLE_MS;
    this.view = opts.view || VIEW;
    this.session = null;
    this.lastError = '';
    this._busy = Promise.resolve();
    this._timer = setInterval(() => this._reap(), 20000);
    if (this._timer.unref) this._timer.unref();
  }

  // 串行化 start/stop：并发点「连接」「断开」不能同时起两个 Chromium
  _serial(fn) {
    const p = this._busy.then(fn, fn);
    this._busy = p.then(() => {}, () => {});
    return p;
  }
  start(acctId, jwt, opts) {
    return this._serial(() => this._start(acctId, jwt, opts));
  }
  stop(reason) {
    return this._serial(() => this._stop(reason));
  }
  stopIf(acctId, reason) {
    return this._serial(async () => {
      if (this.session && this.session.acctId === acctId) await this._stop(reason);
    });
  }
  async dropAccount(acctId) {
    await this.stopIf(acctId, '账号已删除');
    try { fs.rmSync(path.join(this.dataDir, 'webview', acctId), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  dispose() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    const s = this.session;
    this.session = null;
    if (!s) return;
    s.alive = false;
    try { if (s.cdp) s.cdp.close(); } catch { /* ignore */ }
    try { s.proc.kill('SIGKILL'); } catch { /* ignore */ }
  }

  status() {
    const s = this.session;
    return {
      running: !!s,
      acct: s ? s.acctId : '',
      seq: s ? s.seq : 0,
      vw: s ? s.vw : this.view.width,
      vh: s ? s.vh : this.view.height,
      idle_ms: this.idleMs,
      error: this.lastError || '',
    };
  }

  // 只更新「用户操作」时间；前端拉帧不算活跃
  touch() {
    if (this.session) this.session.lastInputAt = Date.now();
  }

  // 取当前帧：seq 与客户端一致 → { same:true }；没在跑 → { running:false }
  frame(acctId, seq) {
    const s = this.session;
    // 必须带账号且一致：没带 acct 的请求不能读到任何账号的画面
    if (!s || !acctId || s.acctId !== acctId) return { running: false };
    // 页面导航/刷新尚未加载完：期间帧是白屏/半成品，先按「无变化」让前端保持遮罩或旧帧
    if (s.loading) return { same: true, seq: s.seq || 0 };
    // 会话已建但首帧还没到：按「无变化」让前端稍后重试，不能报成会话已断开
    if (!s.frame) return { same: true, seq: 0 };
    if (Number.isFinite(seq) && seq === s.seq) return { same: true, seq: s.seq };
    return { buf: s.frame, seq: s.seq, vw: s.vw, vh: s.vh };
  }

  async input(acctId, a) {
    const s = this.session;
    if (!s || s.acctId !== acctId || !s.cdp || s.cdp.closed) throw new Error('AI 页面会话未运行');
    if (!a || typeof a !== 'object') throw new Error('参数错误');
    const cdp = s.cdp;
    const t = String(a.t || '');
    this.touch();
    if (t === 'reload') {
      // 刷新期间同样拦帧：旧帧继续显示，等新文档 load 完成再换，不经历白屏中间帧
      armLoadGate(s, LOAD_GATE_MS);
      await cdp.send('Page.reload', { ignoreCache: true });
      return { ok: true };
    }
    const x = clampNum(a.x, 0, Math.max(0, s.vw - 1));
    const y = clampNum(a.y, 0, Math.max(0, s.vh - 1));
    if (t === 'click') {
      const button = a.button === 'right' ? 'right' : 'left';
      const count = clampNum(parseInt(a.count, 10) || 1, 1, 3, 1);
      const buttons = button === 'left' ? 1 : 2;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: count });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: count });
      return { ok: true };
    }
    if (t === 'wheel') {
      const dx = clampNum(a.dx, -2000, 2000, 0);
      const dy = clampNum(a.dy, -2000, 2000, 0);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
      return { ok: true };
    }
    if (t === 'text') {
      const text = String(a.text == null ? '' : a.text);
      if (!text) return { ok: true };
      if (text.length > 4000) throw new Error('输入内容过长');
      await cdp.send('Input.insertText', { text });
      return { ok: true };
    }
    if (t === 'key') {
      const k = KEYS[String(a.key || '')];
      if (!k) throw new Error('不支持的按键');
      const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
      if (k.text) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: k.text, ...base });
      else await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      return { ok: true };
    }
    throw new Error('未知操作');
  }

  async _stop(reason) {
    const s = this.session;
    if (!s) return;
    this.session = null;
    s.alive = false;
    clearLoadGate(s);
    if (reason) this.log.info('AiView', `会话已关闭（${reason}）：账号 ${s.acctId}`);
    try { if (s.cdp) s.cdp.close(); } catch { /* ignore */ }
    try { s.proc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (s.proc.exitCode !== null || s.proc.signalCode) return resolve();
      const t = setTimeout(() => {
        try { s.proc.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 1500);
      if (t.unref) t.unref();
      s.proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }

  async _start(acctId, jwt, opts) {
    if (!acctId) throw new Error('缺少账号');
    if (!jwt) throw new Error('当前账号未登录，请先到「设置 → 账号登录」获取凭据');
    await this._stop('重新打开 / 切换账号');
    this.lastError = '';

    const profDir = path.join(this.dataDir, 'webview', acctId);
    fs.mkdirSync(profDir, { recursive: true });
    // 清掉上次异常退出可能留下的单实例锁与端口文件
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
      try { fs.unlinkSync(path.join(profDir, f)); } catch { /* 不存在 */ }
    }
    // root 运行时把 Chromium 降权到 nobody：profile 目录必须归它所有；改属主失败则退回不解权
    let dropUid = this.dropUid;
    if (dropUid) {
      try { chownTree(profDir, dropUid, dropUid); }
      catch (e) {
        dropUid = null;
        this.log.warn('AiView', `profile 降权失败，Chromium 以当前用户运行：${e.message}`);
      }
    }

    const vw = this.view.width;
    const vh = this.view.height;
    // 清晰度：客户端按显示区物理像素传 scale=2 时用 2 倍像素密度渲染（输出 2560×1720）；
    // 逻辑视口仍是 vw×vh，输入坐标按逻辑像素换算，不随 scale 变化。
    // 注意：Headless 的 Page.startScreencast 不理会 Emulation 的 deviceScaleFactor（实测恒按 CSS
    // 像素出图，1280×860），必须用启动参数 --force-device-scale-factor=2 才能真正出 2560×1720。
    const scale = Number(opts && opts.scale) >= 2 ? 2 : 1;
    // 输出帧宽度：客户端按显示区物理像素传 opts.width。Chromium 仍以 2 倍密度栅格化（文字锐利），
    // 但 screencast 按 maxWidth 下采样输出：解码量从 2560×1720(4.4MP，实测 createImageBitmap
    // ~45ms/帧) 降到 ~1600×1075(1.7MP，~16ms/帧)，客户端帧率与输入回显都更跟手。
    const fs2 = frameSize(vw, vh, scale, opts && opts.width);
    const outW = fs2.w, outH = fs2.h;
    const args = [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-extensions', '--disable-background-networking', '--disable-sync',
      '--disable-translate', '--metrics-recording-only', '--mute-audio',
      '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
      '--disk-cache-size=52428800',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profDir,
      '--window-size=' + vw + ',' + vh,
      ...(scale >= 2 ? ['--force-device-scale-factor=2'] : []),
      '--lang=zh-CN',
      'about:blank',
    ];
    this.log.info('AiView', `启动 Chromium（账号 ${acctId}）`);
    const spawnOpt = { stdio: ['ignore', 'ignore', 'pipe'] };
    if (dropUid) {
      spawnOpt.uid = dropUid; spawnOpt.gid = dropUid;
      spawnOpt.env = Object.assign({}, process.env, { HOME: profDir });
    }
    const proc = spawn(this.chrome, args, spawnOpt);
    let errTail = '';
    let spawnErr = null;
    proc.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-600); });

    const sess = {
      acctId, proc, cdp: null, frame: null, seq: 0, vw, vh,
      lastInputAt: Date.now(), lastFrameAt: 0, lastAckAt: 0,
      startedAt: Date.now(), alive: true, loading: true, loadTimer: null, settleTimer: null, gateEpoch: 1,
    };
    proc.on('exit', (code, sig) => {
      sess.alive = false;
      if (this.session === sess) {
        this.session = null;
        this.lastError = code === 0 ? '浏览器已关闭' : `浏览器进程退出（${code ?? sig}）`;
        this.log.warn('AiView', `Chromium 退出：code=${code} sig=${sig}`);
      }
    });
    // spawn 失败（如可执行文件不存在/无权限）走 'error' 而不一定发 'exit'，
    // 不接住会成为未捕获的 error 事件；记下来让 _waitPort 立刻失败
    proc.on('error', (e) => {
      spawnErr = e;
      sess.alive = false;
      if (this.session === sess) { this.session = null; this.lastError = `浏览器进程启动失败（${e.message}）`; }
    });

    try {
      const port = await this._waitPort(profDir, proc, () => errTail, () => spawnErr);
      const list = await this._json(`http://127.0.0.1:${port}/json/list`);
      const page = Array.isArray(list) && list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!page) throw new Error('找不到页面调试目标');
      const cdp = new Cdp(page.webSocketDebuggerUrl);
      sess.cdp = cdp;
      await cdp.open();
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Network.enable');
      // 主框架 id：只对主框架的加载生命周期拦帧，子 iframe 的加载不算（登录页常带第三方 iframe）
      let mainFrameId = '';
      try {
        const ft = await cdp.send('Page.getFrameTree');
        mainFrameId = (ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.id) || '';
      } catch { /* 拿不到就按事件兜底：load 清闸，不重拦 */ }
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vw, height: vh, deviceScaleFactor: 1, mobile: false,
      });
      // 主框架每发起一次新导航（含 302 / JS 跳转的登录链路）就重新拦帧，
      // 直到该文档 load 完成才算「真画面到了」：提前放掉门闸（见 armLoadGate）
      cdp.on('Page.frameStartedLoading', (p) => {
        if (!sess.alive) return;
        if (!mainFrameId || (p && p.frameId === mainFrameId)) armLoadGate(sess, LOAD_GATE_MS);
      });
      cdp.on('Page.loadEventFired', () => { if (sess.alive) settleLoadGate(sess, cdp, LOAD_SETTLE_MS); });
      cdp.on('Page.frameStoppedLoading', (p) => {
        if (sess.alive && mainFrameId && p && p.frameId === mainFrameId) settleLoadGate(sess, cdp, LOAD_SETTLE_MS);
      });
      // 必须是非 HttpOnly：页面是用 document.cookie 读 operationToken 当 access token 的
      const ck = await cdp.send('Network.setCookie', {
        name: 'operationToken', value: jwt, url: 'https://agent.teleai.com.cn/',
        secure: true, httpOnly: false,
      });
      if (ck && ck.success === false) throw new Error('写入登录凭据失败');
      cdp.on('Page.screencastFrame', (p) => {
        if (!sess.alive) return;
        try { sess.frame = Buffer.from(p.data, 'base64'); } catch { return; }
        sess.seq++;
        sess.lastFrameAt = Date.now();
        // vw/vh 始终是逻辑视口（CDP 输入坐标用的也是逻辑像素），不能拿 metadata 里的
        // 物理像素尺寸覆盖，否则 scale=2 时点击坐标会整体偏移一倍
        const now = Date.now();
        const delay = Math.max(0, FRAME_ACK_GAP_MS - (now - sess.lastAckAt));
        sess.lastAckAt = Math.max(now, sess.lastAckAt + FRAME_ACK_GAP_MS);
        const t = setTimeout(() => {
          try { cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {}); } catch { /* ignore */ }
        }, delay);
        if (t.unref) t.unref();
      });
      // 先开 screencast 再导航：Chromium 在新文档提交前对 startScreencast 会报
      // "Not attached to an active page"（Page.navigate 返回 ≠ 文档已提交）。
      // 重复开启会报 "Screencast is already active"，视为成功。
      try {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg', quality: JPEG_QUALITY, maxWidth: outW, maxHeight: outH, everyNthFrame: 1,
        });
      } catch (e) {
        if (!/already active/i.test(e.message)) throw e;
      }
      armLoadGate(sess, LOAD_GATE_MS);
      await cdp.send('Page.navigate', { url: AI_URL });
      this.session = sess;
      this.log.info('AiView', `AI 页面已就绪（账号 ${acctId}）`);
      return this.status();
    } catch (e) {
      try { if (sess.cdp) sess.cdp.close(); } catch { /* ignore */ }
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      this.lastError = e.message;
      throw e;
    }
  }

  _waitPort(profDir, proc, getErr, getErrObj) {
    const portFile = path.join(profDir, 'DevToolsActivePort');
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let done = false;
      const fail = (e) => { if (!done) { done = true; reject(e); } };
      proc.once('exit', (code) => {
        const extra = getErr ? String(getErr() || '').slice(-160) : '';
        fail(new Error(`浏览器启动失败（exit ${code}）${extra ? '：' + extra : ''}`));
      });
      const tick = () => {
        if (done) return;
        const se = getErrObj && getErrObj();
        if (se) return fail(new Error(`浏览器启动失败：${se.message}`));
        try {
          const lines = fs.readFileSync(portFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
          if (lines[0] && /^\d+$/.test(lines[0])) { done = true; resolve(Number(lines[0])); return; }
        } catch { /* 还没写出来 */ }
        if (Date.now() - t0 > START_TIMEOUT_MS) {
          const extra = getErr ? String(getErr() || '').slice(-160) : '';
          return fail(new Error(`浏览器启动超时${extra ? '：' + extra : ''}`));
        }
        const t = setTimeout(tick, 200);
        if (t.unref) t.unref();
      };
      tick();
    });
  }

  async _json(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`调试接口返回 HTTP ${r.status}`);
    return r.json();
  }

  // 闲置回收（两级）：
  //   - 无操作满 idleMs 且画面已静止 30 秒 → 回收（长回答流式刷帧期间不会误杀）
  //   - 无操作满 2×idleMs → 即使画面还在动（动画/持续刷帧）也回收，避免动画页永久占资源
  _reap() {
    const s = this.session;
    if (!s) return;
    const now = Date.now();
    const noInput = now - (s.lastInputAt || 0);
    const quiet = now - (s.lastFrameAt || 0);
    if (noInput > this.idleMs && (quiet > 30000 || noInput > this.idleMs * 2)) {
      this.stop('闲置超时').catch(() => {});
    }
  }
}

module.exports = AiView;
module.exports.AI_URL = AI_URL;
module.exports.VIEW = VIEW;
module.exports.KEYS = KEYS;
module.exports.clampNum = clampNum;
module.exports.frameSize = frameSize;
module.exports.LOAD_GATE_MS = LOAD_GATE_MS;
module.exports.armLoadGate = armLoadGate;
module.exports.settleLoadGate = settleLoadGate;
module.exports.LOAD_SETTLE_MS = LOAD_SETTLE_MS;
module.exports.STABLE_QUIET_MS = STABLE_QUIET_MS;
module.exports.STABLE_MAX_MS = STABLE_MAX_MS;
module.exports.clearLoadGate = clearLoadGate;
