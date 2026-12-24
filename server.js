// teleagent-ctyun — 多账号会话保活 + 每日积分 + 电源管理 + 机器状态
// 面向 TeleAgent 平台（agent.teleai.com.cn），参考 muyicn/ctyun-dashboard 的架构思路。
//
// 多账号：每个云电脑账号一套独立运行时（config / jwt / state / 各模块实例），
// 面板级能力（登录鉴权、通知推送、机器状态、日志）保持全局单例。
// 数据布局见 lib/accounts.js 头部注释。
'use strict';

// 必须在其它模块之前：平台域名在部分 Docker 环境下 AAAA 解析失败会拖垮全部保活。
require('./lib/dnsfix').installIPv4ForPlatform();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Log = require('./lib/log');
const Notifier = require('./lib/notify');
const PanelAuth = require('./lib/panelauth');
const Accounts = require('./lib/accounts');
const AccountRuntime = require('./lib/runtime');
const SysMon = require('./lib/sysmon');
const AppVersion = require('./lib/version');
const Wallpaper = require('./lib/wallpaper');
const AiView = require('./lib/aiview');
const TaWebProxy = require('./lib/tawebproxy');
const { normalizePoints, normalizeKeepalive, normalizeNotify, normalizeNotifyEvents, normalizePlan, NOTIFY_RE, normHttpUrl, TIME_RE } = require('./lib/settings');
const { deepMerge } = require('./lib/deepmerge');
const { createGate } = require('./lib/gate');
const { bjText } = require('./lib/bjtime');

const ROOT = __dirname;
const DATA_DIR = process.env.TA_DATA_DIR || path.join(ROOT, 'data');
const PORT = parseInt(process.env.PORT || '8590', 10);

fs.mkdirSync(DATA_DIR, { recursive: true });

const log = new Log(DATA_DIR);
const accounts = new Accounts({ dataDir: DATA_DIR, log });
const gcfg = accounts.global;          // 全局配置：panel / notify / api_base / accounts[]
const panelAuth = new PanelAuth(gcfg, log);
// 去重状态落盘：否则每次容器重启都会把所有「积分即将过期」重推一遍
const notifier = new Notifier(gcfg, log, { statePath: path.join(DATA_DIR, 'notify-state.json') });
const sysmon = new SysMon(DATA_DIR);
// 面板背景：TMDB 热门电影剧照，与 MoviePilot 同一套源（key 走 TA_TMDB_KEY 环境变量）
const wallpaper = new Wallpaper({ log });
// AI 页面：按需启动的服务端 Chromium（每账号独立 profile，闲置自动回收，不打开不占内存）
const aiView = new AiView({ dataDir: DATA_DIR, log });
// AI 页面按账号免登录直开：/go/<acctId>/* 同域反代官方页，浏览器原生渲染、不串号
const taWebProxy = TaWebProxy.create({ accounts, log });

// 领取：全局串行 + 最小间隔 60s（多账号集中打接口会被平台按 IP 风控）
const claimGate = createGate(60 * 1000);
// 登录：每次都要过平台 RSA + 滑块，串行 + 20s 间隔
const loginGate = createGate(20 * 1000);
// 每个账号的领取时间错峰上限（分钟），由账号 id 派生固定偏移
const JITTER_MIN = parseInt(process.env.TA_CLAIM_JITTER_MIN || '10', 10);
const OFFLINE = process.env.TA_OFFLINE === '1';

// 敏感文件权限收紧：旧版本、或目录带 default ACL 的 bind mount（飞牛 NAS 实测）
// 会把文件落成 755。config.json 含企微 Secret 与面板密码 hash，jwt.txt 就是平台会话本身。
function tightenPermissions() {
  for (const f of ['config.json', '.secret']) {
    try { fs.chmodSync(path.join(DATA_DIR, f), 0o600); } catch { /* 不存在 */ }
  }
  for (const a of accounts.list()) {
    for (const f of ['config.json', 'jwt.txt', 'state.json']) {
      try { fs.chmodSync(path.join(accounts.dirOf(a.id), f), 0o600); } catch { /* 不存在 */ }
    }
  }
}
tightenPermissions();

// ---------- 账号运行时注册表 ----------
const runtimes = new Map();

function runtimeFor(id) {
  if (runtimes.has(id)) return runtimes.get(id);
  const meta = accounts.meta(id);
  if (!meta) return null;
  const rt = new AccountRuntime({
    meta,
    dir: accounts.dirOf(id),
    log,
    notifier,
    apiBase: gcfg.api_base,
    claimGate,
    loginGate,
    // 密码加密密钥全局一份：账号目录被单独删除/漏备份时，其他账号的密码仍能解密
    secretDir: DATA_DIR,
    jitterMin: JITTER_MIN,
    offline: OFFLINE,
  });
  runtimes.set(id, rt);
  return rt;
}

// 取本次请求指向的账号：显式 ?acct=<id> 优先，否则取第一个启用的账号
function acctFrom(url) {
  const id = String(url.searchParams.get('acct') || '').trim().toLowerCase();
  // 前端 localStorage 里可能留着已删除账号的 id：找不到就回落，
  // 由状态里的 account.id 让前端自动纠正，而不是整个面板显示「没有账号」
  if (id) {
    const rt = runtimeFor(id);
    if (rt) return rt;
  }
  const list = accounts.list();
  const pick = list.find((a) => a.enabled !== false) || list[0];
  return pick ? runtimeFor(pick.id) : null;
}

// 账号相关接口没有账号时给出可执行的提示，而不是裸的 500。
// 写操作（登录/领取/重启/重置/退出）必须严格按 ?acct= 落到指定账号：
// 显式给了 id 却找不到时一律报错，绝不能回落到「第一个启用账号」——
// 否则 localStorage 里残留的已删除账号 id，会让「重置云电脑」打到另一台机器上。
function needAcct(url, res) {
  const id = String(url.searchParams.get('acct') || '').trim().toLowerCase();
  let rt;
  if (id) {
    rt = runtimeFor(id);
    if (!rt) {
      json(res, {
        ok: false,
        error: '账号不存在（可能已被删除），请刷新页面后重试',
        no_account: true,
        stale_account: true,
      }, 404);
      return null;
    }
  } else {
    rt = acctFrom(url);
  }
  if (!rt) {
    json(res, { ok: false, error: '还没有添加云电脑账号，请先在页面顶部「+ 添加账号」新建一个', no_account: true }, 400);
    return null;
  }
  // 停用账号只保留「看状态」的能力：所有写接口（登录/领取/重启/重置/改配置）
  // 一律拒绝。旧实现只查账号是否存在，停用后仍能对云电脑下发重建/重启，
  // 而且保留的 JWT 会让在途 token 回调把定时器重新拉起来。
  if (rt.enabled === false) {
    json(res, { ok: false, error: '账号已停用，请先启用后再操作', disabled: true }, 409);
    return null;
  }
  return rt;
}

function accountSummaries() {
  return accounts.list().map((m) => {
    const rt = runtimes.get(m.id);
    if (rt) return rt.summary();
    return {
      id: m.id,
      name: m.name,
      enabled: m.enabled,
      auth_ok: false,
      account_masked: '',
      has_password: false,
      balance: null,
      claimed_today: false,
      keepalive_state: 'off',
      instance_id: null,
      instance_status_text: null,
    };
  });
}

function panelStatus() {
  return {
    enabled: panelAuth.enabled,
    user: panelAuth.user,
    setupRequired: panelAuth.setupRequired,
    legacyHash: !!panelAuth.legacyHash,
  };
}

function notifyStatus() {
  const n = gcfg.notify || {};
  // 密钥 / 带 token 的 webhook 只回传「是否已保存」，绝不下发明文
  return {
    enabled: n.enabled !== false,
    mode: NOTIFY_RE.MODES.includes(n.mode) ? n.mode : 'webhook',
    has_webhook: !!n.wecomWebhook,
    corpId: n.corpId || '',
    agentId: n.agentId || 0,
    toUser: n.toUser || '@all',
    has_secret: !!n.corpSecret,
    barkUrl: n.barkUrl || '',
    has_bark_key: !!n.barkKey,
    has_serverchan_key: !!n.serverchanKey,
    has_pushplus_token: !!n.pushplusToken,
    ntfyUrl: n.ntfyUrl || '',
    ntfyTopic: n.ntfyTopic || '',
    has_ntfy_token: !!n.ntfyToken,
    gotifyUrl: n.gotifyUrl || '',
    has_gotify_token: !!n.gotifyToken,
    has_dingtalk: !!n.dingtalkWebhook,
    has_dingtalk_secret: !!n.dingtalkSecret,
    has_feishu: !!n.feishuWebhook,
    has_feishu_secret: !!n.feishuSecret,
    has_telegram_token: !!n.telegramToken,
    telegramChatId: n.telegramChatId || '',
    cooldownMin: n.cooldownMin || 30,
    events: normalizeNotifyEvents(n.events),
  };
}

// 当前通知渠道缺哪些必填项（用于「保存时开通知」的前置校验）
function notifyMissing(n) {
  const miss = [];
  switch (n.mode) {
    case 'app':
      if (!n.corpId) miss.push('企业 CorpID');
      if (!n.corpSecret) miss.push('应用 Secret');
      if (!n.agentId) miss.push('应用 AgentId');
      break;
    case 'webhook': if (!n.wecomWebhook) miss.push('群机器人 webhook'); break;
    case 'bark': if (!n.barkKey) miss.push('Bark 设备 Key'); break;
    case 'serverchan': if (!n.serverchanKey) miss.push('Server酱 SendKey'); break;
    case 'pushplus': if (!n.pushplusToken) miss.push('PushPlus Token'); break;
    case 'ntfy': if (!n.ntfyTopic) miss.push('ntfy Topic'); break;
    case 'gotify':
      if (!n.gotifyUrl) miss.push('Gotify 服务器地址');
      if (!n.gotifyToken) miss.push('Gotify App Token');
      break;
    case 'dingtalk': if (!n.dingtalkWebhook) miss.push('钉钉 Webhook'); break;
    case 'feishu': if (!n.feishuWebhook) miss.push('飞书 Webhook'); break;
    case 'telegram':
      if (!n.telegramToken) miss.push('Telegram Bot Token');
      if (!n.telegramChatId) miss.push('Telegram Chat ID');
      break;
  }
  return miss;
}

const saveGlobal = () => accounts.save();

// 登录失败节流（固定窗口）。每次尝试都会真的走平台 RSA + 滑块登录，
// 反复触发既有风控风险（实测平台会回 code=10980040 锁号）。
// 多账号共用一个计数窗口，上限放到 20（10 个账号各登录一次要用掉 10 次）。
function createThrottle(windowMs, limit) {
  const hits = [];
  return {
    blockedMin() {
      const now = Date.now();
      while (hits.length && now - hits[0] > windowMs) hits.shift();
      if (hits.length < limit) return 0;
      return Math.max(1, Math.ceil((windowMs - (now - hits[0])) / 60000));
    },
    ok() { hits.length = 0; },
    fail() { hits.push(Date.now()); },
  };
}
const authLoginGuard = createThrottle(10 * 60 * 1000, 20);
// 首次初始化的 TA_SETUP_TOKEN 同样要防在线爆破：这是鉴权之前唯一的闸门。
const setupGuard = createThrottle(10 * 60 * 1000, 8);
const lastManualRefresh = new Map(); // 账号维度：手动积分刷新的最小间隔

// 登录链路的 e.message 里带跳转链、Set-Cookie 长度等内部诊断；只回传第一段用户可操作信息。
function loginPublicError(e) {
  const raw = String((e && e.message) || e || '');
  const head = raw.split(/[｜|]/)[0].trim()
    .replace(/Set-Cookie[^;]*/gi, '凭据细节已省略');
  return head.length > 120 ? head.slice(0, 120) + '…' : head;
}

// 对外错误文案：文件系统/内部路径类异常换成人能看的说法，
// 否则 toast 里会出现 `EACCES: ... /app/data/.config.json.12345.tmp`
function publicError(e) {
  const msg = String((e && e.message) || e || '');
  if (/(^|\s)E[A-Z]{2,}\b|\.tmp|data[\\/]|[\\/]app[\\/]/.test(msg)) {
    return `操作失败${e && e.code ? `（${e.code}）` : ''}，详情见系统日志`;
  }
  return msg;
}

// ---------- HTTP ----------
// 前端页面读取：文件缺失/被占用时给出明确失败。
// 旧写法把 readFileSync 放在 try 之外，异常落进 unhandledRejection，
// 请求既不响应也不关闭，浏览器一直转圈到超时。
function sendHtmlFile(res, name) {
  try {
    const buf = fs.readFileSync(path.join(ROOT, 'public', name));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(buf);
  } catch (e) {
    log.error('System', `读取 public/${name} 失败：${e.message}`);
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('前端文件缺失，请检查镜像或挂载');
  }
}
const server = http.createServer(async (req, res) => {
  // 统一安全响应头：面板是「能重启/重置云电脑」的入口，不该被别的站点套 iframe 点击劫持
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  // HEAD 与 GET 走同一套路由（Node 对 HEAD 不发送响应体）
  if (req.method === 'HEAD') req.method = 'GET';
  // 畸形请求目标（如 `GET //[`）会让 new URL 抛错：这里必须自己兜住，
  // 否则异常落在 async handler 的 try 之外，连接既不响应也不关闭。
  let url;
  try {
    url = new URL(req.url, 'http://x');
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('请求地址不合法');
    return;
  }

  // 同站 CSRF 防护：SameSite=Strict 只挡跨站点，同域名/同 IP 另一端口下的
  // 恶意页面仍会带上 Cookie。浏览器对跨站写请求一定会带 Origin，
  // 带了就必须与本站一致（反代场景以 X-Forwarded-Host 为准）。
  if (req.method !== 'GET' && req.headers.origin) {
    const want = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0].trim().toLowerCase();
    let got = '';
    try { got = new URL(String(req.headers.origin)).host.toLowerCase(); } catch { got = ''; }
    if (got !== want) {
      log.warn('PanelAuth', `拒绝跨站写请求：origin=${String(req.headers.origin).slice(0, 80)} host=${want}`);
      json(res, { ok: false, error: '跨站请求被拒绝（请直接从面板地址操作）' }, 403);
      return;
    }
  }

  // 站点图标：登录页/初始化页也要能显示，所以放在鉴权之前。
  // 只暴露这几张固定的图，不做通用静态目录（面板是能重启云电脑的入口，少开一个口子）
  const FAVICONS = {
    '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
    '/favicon.ico': ['favicon.ico', 'image/x-icon'],
    '/favicon-32.png': ['favicon-32.png', 'image/png'],
    '/favicon-16.png': ['favicon-16.png', 'image/png'],
    '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  };
  if (req.method === 'GET' && FAVICONS[url.pathname]) {
    const [file, type] = FAVICONS[url.pathname];
    try {
      const buf = fs.readFileSync(path.join(ROOT, 'public', file));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=604800' });
      res.end(buf);
    } catch (e) {
      res.writeHead(404, { 'cache-control': 'no-store' });
      res.end();
    }
    return;
  }

  // 登录页本身不走鉴权（静态页 + 提交到 /api/panel/login 换会话 Cookie）
  if (req.method === 'GET' && (url.pathname === '/login' || url.pathname === '/login.html')) {
    if (panelAuth.setupRequired) {
      res.writeHead(302, { 'cache-control': 'no-store', location: '/setup' });
      res.end();
      return;
    }
    sendHtmlFile(res, 'login.html');
    return;
  }
  // 首次初始化页：只在「没有任何凭据」时可访问，设完即永久关闭
  if (req.method === 'GET' && (url.pathname === '/setup' || url.pathname === '/setup.html')) {
    if (!panelAuth.setupRequired) {
      res.writeHead(302, { 'cache-control': 'no-store', location: '/' });
      res.end();
      return;
    }
    sendHtmlFile(res, 'setup.html');
    return;
  }
  // 初始化页用这个查询要不要「初始化口令」
  if (req.method === 'GET' && url.pathname === '/api/panel/setup') {
    const st = PanelAuth.setupTokenState(req);
    return json(res, {
      ok: true,
      setupRequired: panelAuth.setupRequired,
      tokenRequired: st.required,
      proxyBlocked: st.blocked,
    });
  }
  // 首次初始化提交：设置管理员账号密码 → 写入全局 config.json → 直接签发会话
  if (req.method === 'POST' && url.pathname === '/api/panel/setup') {
    if (!panelAuth.setupRequired) {
      return json(res, { ok: false, error: '面板已初始化，请直接登录' }, 409);
    }
    // 只在私网来源可用：容器/反代后面 socket 地址是 127.0.0.1 或 172.x，属私网
    const remote = (req.socket && (req.socket.remoteAddress || '')) || '';
    if (!PanelAuth.isPrivateAddr(remote)) {
      log.warn('PanelAuth', `拒绝来自公网地址 ${remote} 的初始化请求`);
      return json(res, { ok: false, error: '首次初始化只允许在本机或内网访问' }, 403);
    }
    // 关键：反代/隧道后面 socket 恒为 127.0.0.1，上面那道德检查形同虚设。
    // 只要请求带转发头又没有 TA_SETUP_TOKEN，直接拒绝（否则公网可抢先设管理员）。
    const st = PanelAuth.setupTokenState(req);
    if (st.blocked) {
      log.warn('PanelAuth', '拒绝经反代/隧道且未设置 TA_SETUP_TOKEN 的初始化请求');
      return json(res, {
        ok: false,
        error: '当前通过反向代理/隧道访问，为防他人抢先初始化，必须先设环境变量 TA_SETUP_TOKEN=<随机串> 再重启容器',
      }, 403);
    }
    let b;
    try {
      b = await readJson(req);
    } catch (e) {
      return json(res, { ok: false, error: e.message }, e.status || 400);
    }
    if (st.envToken && !safeEqualStr(String(b.token || ''), st.envToken)) {
      setupGuard.fail();
      const wait = setupGuard.blockedMin();
      log.warn('PanelAuth', '初始化请求的 TA_SETUP_TOKEN 不匹配' + (wait ? `（已触发限流，约 ${wait} 分钟）` : ''));
      if (wait) return json(res, { ok: false, error: `尝试过多，约 ${wait} 分钟后再试` }, 429);
      return json(res, { ok: false, error: '初始化口令不对（即 TA_SETUP_TOKEN 的值）' }, 403);
    }
    setupGuard.ok();
    const prevPanel = gcfg.panel;
    const snap = panelAuth.snapshot();
    let hash;
    try {
      hash = panelAuth.updateCredentials(b.user, b.password);
    } catch (e) {
      return json(res, { ok: false, error: e.message }, e.status || 400);
    }
    gcfg.panel = { user: panelAuth.user, pass_hash: hash };
    // accounts.save() 写盘失败会抛异常（从不返回 false），旧代码既不捕获也不结束响应：
    // 浏览器永远停在「保存中…」，且内存已初始化、磁盘没写，重启后又变成未初始化。
    // 这里捕获异常并整份回滚 PanelAuth 与 gcfg.panel，给用户一个明确错误。
    try {
      if (!saveGlobal()) throw new Error('写入返回失败');
    } catch (e) {
      panelAuth.restore(snap);
      gcfg.panel = prevPanel;
      return json(res, { ok: false, error: `凭据未保存：config.json 写入失败（${publicError(e)}）。请检查磁盘空间与权限后重试` }, 500);
    }
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    json(res, { ok: true, user: panelAuth.user });
    return;
  }
  // 面板登录：验证账号密码 → 签发会话 Cookie
  if (req.method === 'POST' && url.pathname === '/api/panel/login') {
    let b;
    try {
      b = await readJson(req);
    } catch (e) {
      return json(res, { ok: false, error: e.message }, e.status || 400);
    }
    const r = panelAuth.verifyLogin(b.user, b.password);
    if (!r.ok) {
      log.warn('PanelAuth', `面板登录失败：${r.error}`);
      return json(res, { ok: false, error: r.error, setupRequired: !!r.setup }, r.setup ? 409 : 401);
    }
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    log.info('PanelAuth', '面板登录成功（会话 Cookie 已签发，7 天有效）');
    json(res, { ok: true });
    return;
  }
  // 退出面板登录：轮换会话密钥（旧 Cookie 立即失效）+ 清除浏览器 Cookie
  if (req.method === 'POST' && url.pathname === '/api/panel/logout') {
    panelAuth.revokeSession();
    res.setHeader('set-cookie', panelAuth.clearCookie(req));
    log.info('PanelAuth', '面板已退出登录，旧会话已立即失效');
    json(res, { ok: true });
    return;
  }
  // 面板鉴权门禁：页面与所有 API 统一过闸
  if (!panelAuth.check(req, res)) return;
  try {
    // 官方 AI 页面免登录直开：所有 /go/<acctId>/* 请求由代理接管（含页面与 API）
    if (await taWebProxy.handle(req, res, url)) return;
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      sendHtmlFile(res, 'index.html');
      return;
    }

    // ---------- 状态 ----------
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const rt = acctFrom(url);
      const base = {
        ok: true,
        time: new Date().toISOString(),
        // 版本与构建时刻：面板页头直接显示，随这一次轮询一起下发，不额外增加请求
        version: AppVersion.info(),
        accounts: accountSummaries(),
        max_accounts: Accounts.MAX_ACCOUNTS,
        system: sysmon.snapshot(),
        panel: panelStatus(),
      };
      // 含账号掩码、实例 ID、积分余额，不该留在浏览器缓存里
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(rt ? { ...base, ...rt.status() } : { ...base, no_account: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const rt = acctFrom(url);
      // since=<本地时间戳>：只回该时刻之后的条目，供前端增量追加。
      // 旧实现每次都给最近 200 条，前端 5 秒重绘整个列表 —— 手机上既费流量，
      // 又在用户翻历史日志时把滚动条弹回顶部。
      const since = String(url.searchParams.get('since') || '').trim();
      // 增量时要覆盖整个环形缓冲（500 条），否则一秒 50 条的突发会漏旧的
      const n = Math.min(500, Math.max(1, parseInt(url.searchParams.get('n'), 10) || (since ? 500 : 200)));
      // 按账号 id 过滤：日志条目的 account 是稳定 id，account_name 才是显示名。
      // 旧实现按名字过滤，账号一改名当天的日志就全看不见了。
      const list = Log.afterCursor(log.tail(n, rt ? { id: rt.id, name: rt.name } : null), since);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(list));
      return;
    }

    // ---------- 面板背景壁纸（TMDB 源，前端 1 小时轮换 24 张） ----------
    // ?w=w780 / w1280 / original 按屏幕选尺寸，默认 w1280（原图单张 1~2.5MB，没必要）
    if (req.method === 'GET' && url.pathname === '/api/wallpaper') {
      const urls = await wallpaper.urls(url.searchParams.get('w'));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=60' });
      res.end(JSON.stringify({ ok: true, urls }));
      return;
    }

    // ---------- 账号管理 ----------
    if (req.method === 'GET' && url.pathname === '/api/accounts') {
      return json(res, { ok: true, accounts: accountSummaries(), max_accounts: Accounts.MAX_ACCOUNTS });
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts') {
      const b = await readJson(req);
      let meta;
      try {
        meta = accounts.create(b.name);
      } catch (e) {
        return json(res, { ok: false, error: e.message }, e.status || 500);
      }
      const rt = runtimeFor(meta.id);
      rt.boot().catch((e) => log.error('Accounts', `账号启动失败: ${e.message}`));
      tightenPermissions();
      return json(res, { ok: true, account: meta, accounts: accountSummaries() });
    }
    // 排序：必须放在下面的 :id 通配之前，否则 "reorder" 会被当成账号 id（7 位合法 id）返回 404
    if (req.method === 'POST' && url.pathname === '/api/accounts/reorder') {
      const b = await readJson(req);
      let list;
      try {
        list = accounts.reorder(b && b.ids);
      } catch (e) {
        return json(res, { ok: false, error: e.message }, e.status || 500);
      }
      log.info('Accounts', `账号顺序已调整：${list.map((a) => a.name).join(' → ')}`);
      return json(res, { ok: true, accounts: accountSummaries() });
    }
    const am = /^\/api\/accounts\/([a-z0-9]{6,16})(?:\/(rename|enabled|delete))$/.exec(url.pathname);
    if (req.method === 'POST' && am) {
      const id = am[1];
      const action = am[2];
      if (!accounts.has(id)) return json(res, { ok: false, error: '账号不存在' }, 404);
      const rt = runtimeFor(id);
      const b = await readJson(req);
      if (action === 'rename') {
        const meta = accounts.rename(id, b.name);
        if (rt) rt.setName(meta.name);
        return json(res, { ok: true, account: meta, accounts: accountSummaries() });
      }
      if (action === 'enabled') {
        const on = b.enabled !== false;
        accounts.setEnabled(id, on);
        if (rt) {
          rt.enabled = on;
          if (on) rt.boot().catch((e) => log.error('Accounts', `账号启动失败: ${e.message}`));
          else {
            rt.stop();
            aiView.stopIf(id, '账号已停用').catch(() => {});
          }
        }
        return json(res, { ok: true, accounts: accountSummaries() });
      }
      // 删除：目录里有 jwt.txt 与加密后的密码，必须一起清掉
      if (b.confirm !== 'DELETE') {
        return json(res, { ok: false, error: '删除需要确认（confirm=DELETE）' }, 400);
      }
      if (rt) {
        // 先打删除标记再 stop：在途的领取/刷新返回时会写 config/state，
        // 不拦住的话会把刚删掉的目录（含密码密文）重新创建出来
        rt.deleted = true;
        if (rt.scheduler) rt.scheduler.deleted = true;
        rt.stop();
        runtimes.delete(id);
      }
      aiView.dropAccount(id).catch(() => {});
      const meta = accounts.remove(id);
      return json(res, { ok: true, account: meta, warning: meta.warning || null, accounts: accountSummaries() });
    }

    // ---------- 面板自身凭据 ----------
    if (req.method === 'POST' && url.pathname === '/api/panel/credentials') {
      let b;
      try {
        b = await readJson(req);
      } catch (e) {
        return json(res, { ok: false, error: e.message }, e.status || 400);
      }
      // 已启用认证时必须提供当前密码（共用登录的失败节流，防止绕过登录页爆破）
      if (panelAuth.enabled) {
        const cur = panelAuth.verifyLogin(panelAuth.user, b.current);
        if (!cur.ok) {
          log.warn('PanelAuth', '修改面板凭据被拒：当前密码校验失败');
          return json(res, { ok: false, error: '当前密码不对' }, 401);
        }
      }
      const prevPanel = gcfg.panel;
      const snap = panelAuth.snapshot();
      let hash;
      try {
        hash = panelAuth.updateCredentials(b.user, b.password);
      } catch (e) {
        return json(res, { ok: false, error: e.message }, e.status || 400);
      }
      gcfg.panel = { user: panelAuth.user, pass_hash: hash };
      // 与初始化路由同理：写盘抛错会让响应挂起且内存/磁盘凭据分裂，必须回滚并回应
      try {
        if (!saveGlobal()) throw new Error('写入返回失败');
      } catch (e) {
        panelAuth.restore(snap);
        gcfg.panel = prevPanel;
        return json(res, { ok: false, error: `密码未保存：config.json 写入失败（${publicError(e)}）` }, 500);
      }
      // 换密码即换 Cookie 密钥，需重签当前会话，否则下一秒自己就被踢下线
      res.setHeader('set-cookie', panelAuth.issueCookie(req));
      json(res, { ok: true, user: panelAuth.user });
      return;
    }

    // ---------- 账号级操作 ----------
    if (req.method === 'POST' && url.pathname === '/api/points/refresh') {
      const rt = needAcct(url, res);
      if (!rt) return;
      // force 会跳过统计接口的 10 分钟节流，每次固定打 4 个平台请求；
      // 手动点刷新至少间隔 1 分钟，避免连点把账号打到风控。
      const key = rt.config._file || 'default';
      const now = Date.now();
      if (now - (lastManualRefresh.get(key) || 0) < 60000) {
        return json(res, { ok: false, error: '刷新过于频繁，请 1 分钟后再试' }, 429);
      }
      // 先占位再打接口：否则两个并发请求都通过检查，一起冲平台（风控）。
      // 失败时撤销占位，让用户在失败后立即重试，不必干等 60 秒。
      lastManualRefresh.set(key, now);
      const r = await rt.api.refreshPoints({ force: true });
      if (!(r && r.ok) && lastManualRefresh.get(key) === now) lastManualRefresh.delete(key);
      return json(res, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/points/claim') {
      const rt = needAcct(url, res);
      if (!rt) return;
      return json(res, await rt.scheduler.triggerClaim('manual'));
    }
    if (req.method === 'POST' && url.pathname === '/api/keepalive/toggle') {
      const rt = needAcct(url, res);
      if (!rt) return;
      return json(res, rt.ka.toggle());
    }
    if (req.method === 'POST' && url.pathname === '/api/keepalive/reconnect') {
      const rt = needAcct(url, res);
      if (!rt) return;
      return json(res, await rt.ka.reconnect());
    }
    if (req.method === 'POST' && url.pathname === '/api/desktop/open') {
      const rt = needAcct(url, res);
      if (!rt) return;
      try {
        json(res, { ok: true, url: await rt.ka.freshConnectUrl() });
      } catch (e) {
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    // ---------- AI 页面（服务端 Chromium，按需启动，单实例，闲置自动关闭） ----------
    if (req.method === 'POST' && url.pathname === '/api/aiview/start') {
      const rt = needAcct(url, res);
      if (!rt) return;
      try {
        // scale=2：2 倍像素密度渲染（高分屏/大窗口更清晰），缺省 1 倍省资源
        const scale = parseInt(url.searchParams.get('scale'), 10) === 2 ? 2 : 1;
        // w：客户端显示区所需的帧宽度（物理像素）。只决定 screencast 输出尺寸，不直接影响清晰度策略
        const w = parseInt(url.searchParams.get('w'), 10);
        const st = await aiView.start(rt.id, rt.auth.jwt, { scale, width: w });
        json(res, { ok: true, ...st });
      } catch (e) {
        log.error('AiView', `启动失败（${rt.id}）：${e.message}`);
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/aiview/stop') {
      // 只停指定账号的会话（多标签页互不顶掉）；没带 acct 才停全部
      const id = String(url.searchParams.get('acct') || '').trim().toLowerCase();
      try {
        if (id) await aiView.stopIf(id, '面板断开');
        else await aiView.stop('面板断开');
      } catch { /* ignore */ }
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/aiview/frame') {
      const id = String(url.searchParams.get('acct') || '').trim().toLowerCase();
      const seqRaw = parseInt(url.searchParams.get('seq'), 10);
      const f = aiView.frame(id, Number.isFinite(seqRaw) ? seqRaw : null);
      if (f.same) {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (!f.buf) {
        const st = aiView.status();
        return json(res, { ok: false, error: st.error || 'AI 页面会话未运行', running: st.running, acct: st.acct }, 409);
      }
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': f.buf.length,
        'cache-control': 'no-store',
        'x-frame-seq': String(f.seq),
        'x-view-w': String(f.vw),
        'x-view-h': String(f.vh),
      });
      res.end(f.buf);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/aiview/input') {
      const id = String(url.searchParams.get('acct') || '').trim().toLowerCase();
      const rt = id ? runtimeFor(id) : acctFrom(url);
      if (!rt) return json(res, { ok: false, error: '账号不存在' }, 404);
      const body = await readJson(req);
      try {
        return json(res, await aiView.input(rt.id, body));
      } catch (e) {
        return json(res, { ok: false, error: publicError(e) }, 409);
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/power/platform-rebuild') {
      const confirmWord = String(url.searchParams.get('confirm') || '');
      if (confirmWord !== 'RESET') {
        return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
      }
      const rt = needAcct(url, res);
      if (!rt) return;
      if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
      try {
        json(res, await rt.ka.platformRebuild());
      } catch (e) {
        rt.log.error('Power', `平台重置失败: ${e.message}`);
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/power/platform-cancel') {
      const rt = needAcct(url, res);
      if (!rt) return;
      if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
      try {
        json(res, await rt.ka.platformCancel());
      } catch (e) {
        rt.log.error('Power', `取消排队失败: ${e.message}`);
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/power/platform-restart') {
      const rt = needAcct(url, res);
      if (!rt) return;
      if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
      try {
        json(res, await rt.ka.platformRestart());
      } catch (e) {
        rt.log.error('Power', `平台重启失败: ${e.message}`);
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/platform/service-status') {
      const rt = needAcct(url, res);
      if (!rt) return;
      if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
      try {
        json(res, await rt.ka.pollServiceStatus());
      } catch (e) {
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }
    // 临时诊断：福利社 API 探测（定位每日登录积分的领取接口）。
    // 会把平台原始响应片段回传给面板，生产默认关闭，只有 TA_DIAG=1 才开放。
    const DIAG = process.env.TA_DIAG === '1';
    if (req.method === 'GET' && (url.pathname === '/api/welfare/probe' || url.pathname === '/api/welfare/daytask')) {
      if (!DIAG) return json(res, { ok: false, error: '诊断接口未启用（需设置 TA_DIAG=1）' }, 404);
      const rt = needAcct(url, res);
      if (!rt) return;
      try {
        json(res, url.pathname === '/api/welfare/probe'
          ? { ok: true, results: await rt.api.probeWelfareApis() }
          : await rt.api.dayTaskRaw());
      } catch (e) {
        json(res, { ok: false, error: loginPublicError(e) }, 500);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/welfare/claim-daily') {
      const rt = needAcct(url, res);
      if (!rt) return;
      try {
        // 必须走 scheduler：它带「当天已领」幂等判断、全局 60s 串行闸门、
        // 状态落盘和结果通知。旧实现直接打领取接口，手动点一下就能绕过
        // 所有保护：连点两次会重复请求平台，也不会更新 last_claim_date。
        const r = await rt.scheduler.triggerClaim('manual');
        json(res, r && r.ok === false ? { ok: false, error: r.error } : { ok: true, ...(r || {}) });
      } catch (e) {
        rt.log.error('Claim', `API 领取失败: ${e.message}`);
        json(res, { ok: false, error: publicError(e) }, 500);
      }
      return;
    }

    // ---------- 平台账号登录 ----------
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      const wait = authLoginGuard.blockedMin();
      if (wait) {
        return json(res, { ok: false, error: `登录尝试过多，约 ${wait} 分钟后再试` }, 429);
      }
      const rt = needAcct(url, res);
      if (!rt) return;
      const b = await readJson(req);
      const account = String(b.account || '').trim();
      const password = String(b.password || '');
      if (!account || !password) return json(res, { ok: false, error: '账号和密码都要填' }, 400);
      try {
        // 全局串行：多个账号同时登录会一起过滑块，被平台按 IP 风控
        const r = await loginGate.run(() => rt.auth.loginAndStore(account, password, { remember: b.remember !== false }));
        authLoginGuard.ok();
        json(res, r);
      } catch (e) {
        authLoginGuard.fail();
        rt.log.error('Login', `登录失败（${rt.auth.maskAccount(account)}）：${e.message}`);
        json(res, { ok: false, error: loginPublicError(e) || '登录失败，请查看系统日志' }, 400);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/relogin') {
      const wait = authLoginGuard.blockedMin();
      if (wait) return json(res, { ok: false, error: `登录尝试过多，约 ${wait} 分钟后再试` }, 429);
      const rt = needAcct(url, res);
      if (!rt) return;
      try {
        const r = await loginGate.run(() => rt.auth.reloginSaved());
        authLoginGuard.ok();
        json(res, r);
      } catch (e) {
        authLoginGuard.fail();
        log.error('Login', `重登失败：${e.message}`);
        json(res, { ok: false, error: loginPublicError(e) || '重登失败，请查看系统日志' }, 400);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const rt = needAcct(url, res);
      if (!rt) return;
      const r = await rt.auth.clearLogin();
      rt.pause();
      aiView.stopIf(rt.id, '已退出登录').catch(() => {});
      json(res, r);
      return;
    }

    // ---------- 通知（全局） ----------
    if (req.method === 'GET' && url.pathname === '/api/notify') {
      return json(res, { ok: true, notify: notifyStatus() });
    }
    if (req.method === 'POST' && url.pathname === '/api/notify') {
      const patch = await readJson(req);
      // 密钥类字段输入框不回显，用户不改时提交空串 ⇒ 视为「保持原值」，
      // 否则每保存一次（哪怕只改冷却时间）都会把已配好的密钥/webhook 抹掉
      const secretFields = ['corpSecret', 'wecomWebhook', 'barkKey', 'serverchanKey', 'pushplusToken', 'ntfyToken',
        'gotifyToken', 'dingtalkWebhook', 'dingtalkSecret', 'feishuWebhook', 'feishuSecret', 'telegramToken'];
      for (const f of secretFields) {
        if (patch[f] !== undefined && String(patch[f]).trim() === '' && gcfg.notify && gcfg.notify[f]) delete patch[f];
      }
      // 格式先校验再归一化：归一化会把非法值清空，直接看结果只能报「缺少××」
      const sval = (k) => (patch[k] !== undefined ? String(patch[k]).trim() : '');
      const rawHook = sval('wecomWebhook');
      if (rawHook && !/^https:\/\/qyapi\.weixin\.qq\.com\//i.test(rawHook)) {
        return json(res, { ok: false, error: 'webhook 必须是 https://qyapi.weixin.qq.com/ 开头的地址' }, 400);
      }
      const rawCorp = sval('corpId');
      if (rawCorp && !NOTIFY_RE.CORP_ID.test(rawCorp)) {
        return json(res, { ok: false, error: '企业 CorpID 格式不对（企业微信后台「我的企业」里那串，通常 ww 开头）' }, 400);
      }
      const rawTo = sval('toUser');
      if (rawTo && !NOTIFY_RE.TO_USER.test(rawTo)) {
        return json(res, { ok: false, error: '接收人填写不对：填 @all，或用 | 分隔的成员账号（如 zhangsan|lisi）' }, 400);
      }
      for (const [field, label] of [['barkUrl', 'Bark 服务器地址'], ['ntfyUrl', 'ntfy 服务器地址'], ['gotifyUrl', 'Gotify 服务器地址']]) {
        const v = sval(field);
        if (v && !normHttpUrl(v)) return json(res, { ok: false, error: `${label}必须是 http(s):// 开头的合法地址` }, 400);
      }
      const rawDt = sval('dingtalkWebhook');
      if (rawDt && !NOTIFY_RE.DINGTALK_HOOK.test(rawDt)) {
        return json(res, { ok: false, error: '钉钉 Webhook 必须是 https://oapi.dingtalk.com/robot/send? 开头的机器人地址' }, 400);
      }
      const rawFs = sval('feishuWebhook');
      if (rawFs && !NOTIFY_RE.FEISHU_HOOK.test(rawFs)) {
        return json(res, { ok: false, error: '飞书 Webhook 必须是 https://open.feishu.cn/open-apis/bot/v2/hook/ 开头的机器人地址' }, 400);
      }
      const rawNtfyTopic = sval('ntfyTopic');
      if (rawNtfyTopic && !NOTIFY_RE.NTFY_TOPIC.test(rawNtfyTopic)) {
        return json(res, { ok: false, error: 'ntfy Topic 只能包含字母、数字、下划线、短横线（1–64 位）' }, 400);
      }
      const rawTgToken = sval('telegramToken');
      if (rawTgToken && !NOTIFY_RE.TELEGRAM_TOKEN.test(rawTgToken)) {
        return json(res, { ok: false, error: 'Telegram Bot Token 格式不对（形如 123456:ABC…）' }, 400);
      }
      const rawTgChat = sval('telegramChatId');
      if (rawTgChat && !NOTIFY_RE.TELEGRAM_CHAT.test(rawTgChat)) {
        return json(res, { ok: false, error: 'Telegram Chat ID 格式不对（数字，或以 @ 开头的频道名）' }, 400);
      }
      const prev = gcfg.notify || {};
      const next = normalizeNotify(deepMerge(prev, patch));
      // 只有「真的要用」时才强制完整：关掉通知时允许保留半截配置
      if (next.enabled !== false) {
        const miss = notifyMissing(next);
        if (miss.length) {
          return json(res, { ok: false, error: `还缺：${miss.join('、')}（不想现在配就把「启用通知」关掉）` }, 400);
        }
      }
      // 换了企业 / 换了应用，必须丢掉已缓存的 access_token
      const appChanged = prev.corpId !== next.corpId || prev.corpSecret !== next.corpSecret || (prev.agentId | 0) !== (next.agentId | 0);
      const prevGlobalNotify = gcfg.notify;
      gcfg.notify = next;
      try {
        if (!saveGlobal()) throw new Error('写入返回失败');
      } catch (e) {
        gcfg.notify = prevGlobalNotify;
        return json(res, { ok: false, error: `通知配置未保存：config.json 写入失败（${publicError(e)}）` }, 500);
      }
      if (appChanged) notifier.resetToken();
      // 只有「接收人/渠道真的变了」才让过期提醒重推一次，让新接收人知道这批积分要到期。
      // 单纯改冷却时间、开关等不该清空任何去重：过期提醒 13 个账号一次就是 13 条刷屏。
      // 更绝不能 notifier.reset() 全清——那连领取/重启/掉线去重也一并抹掉。
      const channelKeys = ['mode', 'wecomWebhook', 'corpId', 'corpSecret', 'agentId', 'toUser',
        'barkUrl', 'barkKey', 'serverchanKey', 'pushplusToken', 'ntfyUrl', 'ntfyTopic', 'ntfyToken',
        'gotifyUrl', 'gotifyToken', 'dingtalkWebhook', 'dingtalkSecret', 'feishuWebhook', 'feishuSecret',
        'telegramToken', 'telegramChatId'];
      const audienceChanged = channelKeys.some((k) => String(prev[k] == null ? '' : prev[k]) !== String(next[k] == null ? '' : next[k]));
      if (audienceChanged) notifier.resetByPrefix(':expire:');
      return json(res, { ok: true, notify: notifyStatus() });
    }
    if (req.method === 'POST' && url.pathname === '/api/notify/test') {
      const r = await notifier.send('测试通知', `来自 teleagent-ctyun\n时间：${bjText()}`);
      const err = r.skipped ? '通知未配置或未启用' : r.error;
      json(res, r.ok ? { ok: true, warning: r.warning } : { ok: false, error: err }, r.ok ? 200 : 400);
      return;
    }

    // ---------- 账号配置（领取时间 / 保活间隔 / 重启计划 / 自动续期） ----------
    if (req.method === 'POST' && url.pathname === '/api/config') {
      const rt = needAcct(url, res);
      if (!rt) return;
      const patch = await readJson(req);
      // 时间字段先校验再落盘：归一化会把 99:99 静默换成默认值，
      // 用户看到「已保存」却按 04:30/08:05 执行，比直接报错危险得多。
      // 只校验本次显式提交的字段，未提交（undefined/null）表示不修改。
      const timeFields = [
        ['领取时间', patch && patch.points && patch.points.claim_time],
        ['重启计划时间', patch && patch.power && patch.power.restart_plan && patch.power.restart_plan.time],
      ];
      for (const [label, v] of timeFields) {
        if (v == null) continue;
        const s = String(v).trim();
        if (!TIME_RE.test(s)) {
          return json(res, { ok: false, error: `${label}格式不正确，应为 HH:MM（00:00–23:59）` }, 400);
        }
      }
      const cfg = rt.config;
      // 写盘失败要把内存配置整份回滚，否则「保存失败」后界面显示的是新值、
      // 重启后又变回旧值，用户以为面板坏了。深拷贝留底（_file 也要带上）。
      const snapCfg = JSON.parse(JSON.stringify(cfg));
      // 下面会先改运行时再写盘；写盘失败时这些副作用也要一起回滚，
      // 否则内存是停用/新计划、磁盘是启用/旧计划，面板要重启才恢复一致。
      const snapKa = { enabled: rt.ka.enabled, stopped: rt.ka.stopped };
      const snapPlan = JSON.parse(JSON.stringify(rt.power.plan));
      for (const k of ['points', 'keepalive']) if (patch[k]) cfg[k] = deepMerge(cfg[k], patch[k]);
      // 归一化 + 夹区间：一个 refreshSec:"abc" 就能让保活循环变成 1ms 忙循环
      cfg.points = normalizePoints(cfg.points);
      cfg.keepalive = normalizeKeepalive(cfg.keepalive);
      // 账号已停用（rt.stop()）时只落盘配置，不许拉起任何定时器/循环：
      // 旧实现会在这里把停用账号的保活重新启动，日志里天天出现换票记录。
      const live = rt.enabled !== false && !rt.stopped;
      // 改 keepalive.enabled 时也要作用到正在跑的循环
      if (patch.keepalive && typeof patch.keepalive.enabled === 'boolean') {
        rt.ka.enabled = cfg.keepalive.enabled;
        if (live && rt.ka.enabled && rt.ka.stopped) rt.ka.start(rt.ka.jwt || rt.auth.jwt);
        if (!rt.ka.enabled && !rt.ka.stopped) rt.ka.stop(true);
      }
      // power 仅允许改 restart_plan（安全门禁，禁止外部写入其他字段）
      if (patch.power && patch.power.restart_plan && typeof patch.power.restart_plan === 'object') {
        cfg.power = Object.assign({}, cfg.power || {}, {
          // 必须先与旧计划合并：normalizePlan 缺失字段会回落默认值，
          // 只提交 {time:'05:00'} 会把已启用的计划静默关掉（其他节都走 deepMerge）
          restart_plan: normalizePlan(deepMerge(cfg.power && cfg.power.restart_plan, patch.power.restart_plan)),
        });
        rt.power.applyPlan(cfg.power.restart_plan);
      }
      // auth 节仅允许改开关（账号/密码只能通过 /api/auth/login 设置）
      if (patch.auth && typeof patch.auth === 'object') {
        const a = cfg.auth || {};
        if (typeof patch.auth.autoRelogin === 'boolean') a.autoRelogin = patch.auth.autoRelogin;
        // 只夹下界会在 reloginDays 极大时把自动续期变成每 12 小时一次（每次都过滑块），
        // 与 clampInt 其他字段口径一致，上限 365 天。
        if (patch.auth.reloginDays != null) {
          a.reloginDays = Math.min(365, Math.max(1, parseInt(patch.auth.reloginDays, 10) || 7));
        }
        cfg.auth = a;
      }
      if (!rt.saveConfig()) {
        // saveConfig 内部 try/catch 返回 false：写盘失败时上面已经改了内存，
        // 这里逐字段回滚（不能直接赋 rt.config = snapCfg，其他地方持有同一个引用）。
        for (const k of Object.keys(cfg)) if (!(k in snapCfg)) delete cfg[k];
        Object.assign(cfg, snapCfg);
        rt.ka.enabled = snapKa.enabled;
        if (snapKa.stopped && !rt.ka.stopped) rt.ka.stop(true);
        if (!snapKa.stopped && rt.ka.stopped) rt.ka.start(rt.ka.jwt || rt.auth.jwt);
        rt.power.applyPlan(snapPlan);
        return json(res, { ok: false, error: '配置未保存：config.json 写入失败，请检查磁盘空间与权限' }, 500);
      }
      // 仅当保存内容真的涉及领取计划时才重排
      if (patch.points && (patch.points.claim_time != null
        || patch.points.claim_random_min != null
        || patch.points.claim_jitter_mode != null)) {
        // 改了随机范围/模式就丢弃当天已抽到的偏移，按新规则重抽一次；
        // 只改基准时间则保留，避免「换个时间点」把当天随机值也一起洗掉
        if (patch.points.claim_random_min != null || patch.points.claim_jitter_mode != null) {
          rt.scheduler.state.rand_date = null;
          rt.scheduler.state.rand_offset_min = null;
        }
        rt.scheduler.reschedule();
      }
      // 轮询间隔是 setInterval 创建时读一次的：只改配置不重建定时器时，
      // 面板显示新值、实际仍按旧间隔打接口（用户降频/加密的意图完全不生效）。
      if (patch.points && patch.points.poll_minutes != null && live) rt.scheduler.restartPoll();
      // 保活间隔是循环体里每轮才读一次的：只改字段不重启循环，
      // 「改成 1 分钟」要等旧间隔（最长 60 分钟）走完才生效，面板却已经显示新值。
      const secChanged = rt.ka.refreshSec !== cfg.keepalive.refreshSec;
      rt.ka.refreshSec = cfg.keepalive.refreshSec;
      if (secChanged && live && !rt.ka.stopped) {
        const jwt = rt.ka.jwt || rt.auth.jwt;
        rt.ka.stop();
        if (jwt) rt.ka.start(jwt);
      }
      // 改了统计间隔 / 预警窗口：立刻重算一次，别等下一个轮询周期（面板要马上看到效果）
      if (patch.points && (patch.points.stats_minutes != null || patch.points.expire_warn_days != null)) {
        if (patch.points.stats_minutes != null && live) rt.scheduler.restartStats();
        rt.api.invalidateStats();
        rt.api.refreshStats(true).then(() => rt.scheduler.checkExpiring()).catch(() => {});
      }
      json(res, { ok: true, points: cfg.points, keepalive: cfg.keepalive });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  } catch (e) {
    // readBody/readJson 用 e.status 表达 413/400，这类是用户可操作错误，原样返回；
    // 其余未分类异常可能带内部路径/配置细节，只写服务端日志，对外统一文案。
    const code = (e && e.status) || 500;
    if (code === 500) log.error('HTTP', `${req.method} ${url.pathname}: ${(e && e.stack) || e}`);
    // 413 时请求体还没读完：告诉客户端别再发了，响应写完就关连接
    if (code === 413) res.setHeader('Connection', 'close');
    json(res, { ok: false, error: code === 500 ? '服务器内部错误，请查看系统日志' : String((e && e.message) || e) }, code);
  }
});

function json(res, obj, code = 200) {
  // no-store：状态里含实例 ID、积分、账号掩码，不该留在浏览器缓存/磁盘里
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// 定长比较（初始化口令用，避免逐字符比较泄露长度/前缀）
function safeEqualStr(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// 请求体读取：上限 64KB，超限返回 413。
// 旧实现没有任何长度限制，一个超大 POST 就能把进程内存吃满。
const MAX_BODY_BYTES = 64 * 1024;
// 用事件而不是 for await：for await 在 break/throw 时会 destroy 请求流，
// 连 socket 一起断掉，413 就再也写不到对端（客户端只看到 ECONNRESET）。
// 这里只 pause 不断流，先把错误响应发出去，再由调用方关闭连接。
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    let tooBig = false;
    const chunks = [];
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // 不要立刻 reject + 断流：客户端还在写，socket 被关掉时
        // fetch 往往只看到 "socket hang up"，拿不到 413 的 JSON。
        // 这里把超出部分丢掉、继续把请求读完再回 413；
        // 超过硬上限（8MB）才认为是对抗性请求，直接断开。
        tooBig = true;
        chunks.length = 0;
        if (size > MAX_BODY_BYTES * 128) {
          settled = true;
          cleanup();
          req.destroy();
          const e = new Error('请求体过大，连接已断开');
          e.status = 413;
          reject(e);
        }
        return;
      }
      if (!tooBig) chunks.push(c);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (tooBig) {
        const e = new Error(`请求体过大（上限 ${MAX_BODY_BYTES / 1024}KB）`);
        e.status = 413;
        reject(e);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}
async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    const e = new Error('请求格式不对（需要 JSON）');
    e.status = 400;
    throw e;
  }
}

// ---------- 启动 ----------
const HOST = process.env.TA_HOST || '127.0.0.1';
const LOOPBACK_ONLY = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';
const shownHost = HOST === '0.0.0.0' ? '<本机IP>' : HOST;

if (panelAuth.setupRequired) {
  log.warn('System', `面板尚未初始化：请打开 http://${shownHost}:${PORT}/setup 设置管理员账号密码`);
  console.warn([
    '',
    '=============== 面板首次初始化 ===============',
    `打开 http://${shownHost}:${PORT}/setup 设置管理员账号密码`,
    '设置前，除该页面外的所有页面与接口都不可访问（页面 302 到 /setup，接口返回 401）。',
    LOOPBACK_ONLY
      ? '当前只监听回环地址，只有本机能完成初始化。'
      : '只接受本机/内网来源的初始化请求；经反向代理/隧道访问时必须设 TA_SETUP_TOKEN=<随机串>（否则一律拒绝，防止被抢先设置管理员）。',
    '账号密码以 scrypt（带随机盐）哈希写入 data/config.json，不需要写进 .env。',
    '=============================================',
  ].join('\n'));
}

// 长连接与请求头超时：Node 默认 keepAliveTimeout 只有 5 秒，而常见反向代理
// （Nginx 默认 keepalive_timeout 60s、Lucky / Cloudflare Tunnel 同量级）会把
// 请求发到一条 Node 已经关掉的连接上，表现为「偶发 502 / 白屏，刷新一下又好了」。
// 规则是「让 Node 比反代晚关」：这里提到 65 秒，由反代先回收空闲连接。
// headersTimeout 必须大于 keepAliveTimeout，否则 Node 会拒绝启动。
// requestTimeout 保持默认 300 秒：登录要过滑块、批量刷新要串行请求平台，
// 放到无限（0）反而给慢速攻击留了口子。
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;

// 官方 AI 页面 WebSocket（语音输入 ASR / relay）升级代理：与 HTTP 代理共用鉴权与按账号 token 注入。
// 非 /go/<id>/* 的 upgrade 请求不受影响（handleUpgrade 返回 false）。
server.on('upgrade', (req, socket, head) => {
  try {
    taWebProxy.handleUpgrade(req, socket, head, (r) => panelAuth.allowed(r));
  } catch (e) {
    log.warn('TaWebProxy', `WebSocket 升级异常：${e.message}`);
    try { socket.destroy(); } catch {}
  }
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
  log.info('System', `teleagent-ctyun 已就绪: http://${shown}:${PORT}（${AppVersion.text()}）`);
  if (panelAuth.enabled) log.info('System', `面板登录保护已开启（用户 ${panelAuth.user}，会话 Cookie / Basic 双通道）`);
  else log.warn('System', `面板待初始化：访问 http://${shown}:${PORT}/setup 设置账号密码后才能使用`);
  const list = accounts.list();
  if (!list.length) {
    log.warn('System', '还没有云电脑账号：打开面板后点「+ 添加账号」新建，再逐个登录');
  } else {
    log.info('System', `共 ${list.length} 个云电脑账号，开始逐个恢复（单个失败不影响其他账号）`);
  }
});

// 逐个启动账号：串行 + 固定错峰，避免多个账号同时登录/换票。
// boot() 内部会立刻打一轮保活（instance/list + connect），13 个账号若在同一秒
// 发出去，等于主动给平台一个「同 IP 密集请求」的样本（实测会回 code=10980040 锁号）。
const START_STAGGER_MS = 1200;
(async () => {
  let i = 0;
  for (const meta of accounts.list()) {
    if (meta.enabled === false) continue;
    const rt = runtimeFor(meta.id);
    if (!rt) continue;
    if (i++ > 0) await new Promise((r) => setTimeout(r, START_STAGGER_MS));
    try {
      await rt.boot();
    } catch (e) {
      log.error('System', `账号「${meta.name}」启动失败: ${e.message}`);
    }
  }
})();

// 优雅退出：Docker stop / systemd 发的是 SIGTERM，旧实现只接 SIGINT，
// 容器只能干等 10 秒被 SIGKILL——若正好在换票中途，会留下半开连接
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('System', `收到 ${sig}，正在停止…`);
  for (const rt of runtimes.values()) {
    try { rt.stop(); } catch { /* 未启动 */ }
  }
  try { aiView.dispose(); } catch { /* 未启动 */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// 面板是常驻服务：单次未捕获异常不该让整个保活停摆，先记录再继续
process.on('unhandledRejection', (e) => log.error('System', `未处理的 Promise 拒绝: ${(e && e.message) || e}`));
process.on('uncaughtException', (e) => log.error('System', `未捕获异常: ${(e && e.stack) || e}`));
