'use strict';
// 面板登录：会话 Cookie + Basic 双通道
//   - 页面/浏览器：登录页 POST /api/panel/login → 签名 Cookie（HttpOnly, SameSite=Strict, 7 天）
//   - API/脚本：Authorization: Basic（照旧支持）
// 凭据来源与优先级（高 → 低）：
//   1) data/config.json -> { "panel": { "user": ..., "pass_hash": "<scrypt(...) 或旧版 sha256(user:密码)>" } }
//      —— 首次访问 /setup 或在面板里「改账号密码」时写入，因此**改动会覆盖 env**，重启后依然生效
//   2) env TA_PANEL_PASSWORD_HASH —— sha256("user:password") 的 64 位 hex（可选的预置方式）
//   3) env TA_PANEL_USER（默认 admin）+ TA_PANEL_PASSWORD —— 仅作预置种子，可完全不设
//   4) 都没有 = **未初始化**（setupRequired）：只放行 /setup 与 /api/panel/setup，
//      其余请求一律拦住。所以 env 里不需要写任何账号密码，首次打开网页自己设。
// 忘记密码时设 env TA_PANEL_RESET=1 启动一次：忽略 config.json 里存的凭据，
// 于是重新回到「未初始化」状态，打开 /setup 重设一遍即可。
// Cookie 密钥由 pass_hash 派生：密码不变则重启后会话仍有效，改密码则全部失效。
const crypto = require('crypto');

const COOKIE_NAME = 'ta_panel';
const COOKIE_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
// 暴力破解节流：10 分钟内连续失败 N 次后锁定该窗口剩余时间
// （Basic 与登录表单共用同一计数，旧实现只节流表单，Basic 通道可无限试密码）
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;

// .env.example 里的模板值。旧实现把它当普通密码算 sha256 → 认证「已开启」，
// 但密码是公开在仓库里的字符串，比不设密码更危险（看起来有保护，实际人人可登）。
const TEMPLATE_PASSWORDS = /^(change-?me|changeme|your-?password|password)/i;

// ---------- 口令哈希 ----------
// 旧版存的是裸 sha256(user:密码)：无盐、无迭代，config.json 一旦外泄（备份、同步盘、
// 误传 git）就是一次 GPU 秒破。新版改成 scrypt（带随机盐、内存硬），格式
// `scrypt$<salt-hex>$<key-hex>`；旧记录仍能校验，用户下次改密码时自动升级。
const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, SCRYPT_LEN = 32;
const SCRYPT_OPTS = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 96 * 1024 * 1024 };
const SCRYPT_RE = /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/;
const LEGACY_RE = /^[0-9a-f]{64}$/;

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmacHex(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function hashPassword(pair) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pair), salt, SCRYPT_LEN, SCRYPT_OPTS);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function isStoredHash(s) { return SCRYPT_RE.test(s) || LEGACY_RE.test(s); }
function verifyPair(stored, pair) {
  if (!stored || !pair) return false;
  if (SCRYPT_RE.test(stored)) {
    const [, saltHex, keyHex] = stored.split('$');
    const want = Buffer.from(keyHex, 'hex');
    let got;
    try {
      got = crypto.scryptSync(String(pair), Buffer.from(saltHex, 'hex'), want.length, SCRYPT_OPTS);
    } catch { return false; }
    return crypto.timingSafeEqual(got, want);
  }
  // 旧版裸 sha256：保留兼容，verifyLogin 成功后由调用方提示/升级
  return safeEq(sha256(pair), stored);
}
// 是否经过反代/隧道（这类请求的 socket 地址恒为 127.0.0.1 或 172.x，不能拿它判断来源）
const FORWARD_HEADERS = ['x-forwarded-for', 'x-real-ip', 'x-forwarded-host', 'cf-connecting-ip', 'forwarded'];
function isForwarded(req) {
  const h = (req && req.headers) || {};
  for (const k of FORWARD_HEADERS) if (h[k]) return true;
  return false;
}

// 来源地址是否属于内网/本机（首次初始化只接受这类来源，避免公网被人抢先设密码）
function isPrivateAddr(ip) {
  let a = String(ip || '').trim();
  if (a.startsWith('::ffff:')) a = a.slice(7); // IPv4-mapped IPv6
  if (a === '::1' || a === '127.0.0.1' || a === 'localhost') return true;
  if (/^127\./.test(a)) return true;
  if (/^10\./.test(a)) return true;
  if (/^192\.168\./.test(a)) return true;
  if (/^169\.254\./.test(a)) return true;
  const m = /^172\.(\d{1,2})\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(a)) return true; // fc00::/7 唯一本地地址
  if (/^fe[89ab][0-9a-f]:/i.test(a)) return true; // fe80::/10 链路本地
  return false;
}

class PanelAuth {
  constructor(config, log) {
    this.log = log;
    this.config = config || {};
    // 面板里改过的凭据存在 config.json，优先级最高；TA_PANEL_RESET=1 可临时忽略（忘记密码的逃生口）
    const reset = process.env.TA_PANEL_RESET === '1';
    const stored = (!reset && this.config.panel) || {};
    const storedHash = String(stored.pass_hash || '').trim().toLowerCase();
    const storedUser = String(stored.user || '').trim();
    const envUser = String(process.env.TA_PANEL_USER || 'admin').trim() || 'admin';

    this.ignoredTemplatePassword = false;
    let hash = '';
    let user = envUser;

    if (isStoredHash(storedHash)) {
      // 面板内设置的凭据：hash 与用户名一起存，用户名缺失时（旧版写入）退回 env 用户名
      hash = storedHash;
      user = storedUser || envUser;
    } else {
      // env 里的 hash 也接受 scrypt 格式；旧的 64 位 sha256 照样能用（一条命令就能生成，
      // 且密钥/会话在重启后仍稳定）
      const envHash = String(process.env.TA_PANEL_PASSWORD_HASH || '').trim().toLowerCase();
      const pass = String(process.env.TA_PANEL_PASSWORD || '');
      if (isStoredHash(envHash)) {
        hash = envHash;
      } else if (pass) {
        if (TEMPLATE_PASSWORDS.test(pass)) {
          // 视为未设置：不生成 hash ⇒ 进入「未初始化」，只放行 /setup
          this.ignoredTemplatePassword = true;
        } else {
          hash = sha256(user + ':' + pass);
        }
      }
    }

    this.user = user;
    this.enabled = isStoredHash(hash);
    this.hash = this.enabled ? hash : '';
    // 旧版裸 sha256：登录成功后提示可以在面板里改一次密码（改成 scrypt）
    this.legacyHash = LEGACY_RE.test(this.hash);
    // 未初始化：没有任何可用凭据 ⇒ 只放行 /setup（首次打开网页自己设账号密码）
    this.setupRequired = !this.enabled;
    this.showHint = process.env.TA_PANEL_HINT === '1';
    // Cookie 签名密钥：派生自 pass_hash + 会话代次（内存中），不额外落盘
    this._cookieEpoch = 0;
    this._rotateCookieKey();
    this._fails = [];
    if (this.ignoredTemplatePassword) {
      this.log.error('PanelAuth', 'TA_PANEL_PASSWORD 仍是模板占位值（CHANGE-ME-...），已忽略：'
        + '这不是「设了密码」，而是把密码写进了公开仓库。请删掉该环境变量，打开面板首页按提示设置。');
    }
  }

  _rotateCookieKey() {
    // epoch 参与派生：退出登录时只换 epoch，不动密码 hash，
    // 就能让所有已签发的会话 Cookie 立即失效（旧实现只让浏览器自删 Cookie，
    // 复制走/日志残留的旧 Cookie 在 7 天内仍能进面板）。
    this._cookieKey = crypto.createHash('sha256')
      .update('ta-panel-cookie-v1:' + (this.hash || 'none') + ':' + this._cookieEpoch)
      .digest();
  }

  // 退出登录：轮换会话密钥，服务端立即作废所有旧 Cookie。
  revokeSession() {
    this._cookieEpoch = (this._cookieEpoch || 0) + 1;
    this._rotateCookieKey();
    this._fails = [];
  }

  // 内存状态快照 / 回滚：初始化和改密码都是「先改内存、再由调用方写 config.json」，
  // 写盘失败时必须能整份退回去，否则会出现「页面提示成功、重启后又要求初始化」。
  snapshot() {
    return {
      user: this.user, hash: this.hash, legacyHash: this.legacyHash,
      enabled: this.enabled, setupRequired: this.setupRequired,
      ignoredTemplatePassword: this.ignoredTemplatePassword,
      _fails: this._fails.slice(), _cookieKey: this._cookieKey,
      _cookieEpoch: this._cookieEpoch,
    };
  }

  restore(s) {
    this.user = s.user;
    this.hash = s.hash;
    this.legacyHash = s.legacyHash;
    this.enabled = s.enabled;
    this.setupRequired = s.setupRequired;
    this.ignoredTemplatePassword = s.ignoredTemplatePassword;
    this._fails = s._fails.slice();
    this._cookieKey = s._cookieKey;
    this._cookieEpoch = s._cookieEpoch || 0;
  }

  // ---------- 面板内改账号密码 ----------
  // 只更新内存状态并返回新 hash，落盘由调用方（server.js）负责写 config.json。
  // 换 hash ⇒ Cookie 密钥一起换 ⇒ 其他设备的旧会话立即失效（当前会话由调用方重签）。
  updateCredentials(user, password) {
    const u = String(user || '').trim();
    const p = String(password || '');
    if (!u) throw Object.assign(new Error('用户名不能为空'), { status: 400 });
    if (u.length > 64) throw Object.assign(new Error('用户名不能超过 64 个字符'), { status: 400 });
    if (/[:\s]/.test(u)) throw Object.assign(new Error('用户名不能包含冒号或空格'), { status: 400 });
    if (p.length < 8) throw Object.assign(new Error('新密码至少 8 位'), { status: 400 });
    if (p.length > 128) throw Object.assign(new Error('新密码不能超过 128 位'), { status: 400 });
    if (TEMPLATE_PASSWORDS.test(p)) throw Object.assign(new Error('新密码不能用模板占位值'), { status: 400 });

    const firstRun = this.setupRequired;
    this.user = u;
    this.hash = hashPassword(u + ':' + p);
    this.legacyHash = false;
    this.enabled = true;
    this.setupRequired = false;
    this.ignoredTemplatePassword = false;
    this._rotateCookieKey();
    this._fails = [];
    this.log.info('PanelAuth', firstRun
      ? `面板初始化完成（管理员 ${u}），/setup 入口已关闭，其他设备上的旧会话已失效`
      : `面板账号密码已更新（用户 ${u}，其他设备上的旧会话已失效）`);
    return this.hash;
  }

  // 失败计数窗口（表单与 Basic 共用）
  _blockedFor() {
    const now = Date.now();
    this._fails = this._fails.filter((t) => now - t < FAIL_WINDOW_MS);
    if (this._fails.length >= FAIL_LIMIT) {
      const wait = Math.ceil((FAIL_WINDOW_MS - (now - this._fails[0])) / 60000);
      return Math.max(wait, 1);
    }
    return 0;
  }

  // ---------- 凭证校验（登录表单用，带节流） ----------
  verifyLogin(user, password) {
    // 未初始化时不允许「空密码直通」：先把账号密码设好再登录
    if (!this.enabled) {
      return { ok: false, error: '面板尚未初始化，请先在 /setup 设置账号密码', setup: true };
    }
    const wait = this._blockedFor();
    if (wait) return { ok: false, error: `尝试次数过多，约 ${wait} 分钟后再试` };
    const pair = String(user || '') + ':' + String(password || '');
    let ok = false;
    if (pair.length <= 256) {
      ok = verifyPair(this.hash, pair);
    }
    if (ok) {
      this._fails = [];
      if (this.hash && this.legacyHash) {
        this.log.warn('PanelAuth', '当前面板密码仍是旧版无盐 sha256 存储，建议在「🔒 面板安全」里重设一次密码以升级');
      }
      return { ok: true };
    }
    this._fails.push(Date.now());
    return { ok: false, error: '用户名或密码不对' };
  }

  // ---------- Cookie ----------
  issueCookie(req) {
    return this._cookie(req, Date.now() + COOKIE_TTL_MS, Math.floor(COOKIE_TTL_MS / 1000));
  }
  clearCookie(req) {
    return this._cookie(req, 0, 0);
  }
  _cookie(req, exp, maxAge) {
    const parts = [
      `${COOKIE_NAME}=${exp}.${hmacHex(this._cookieKey, String(exp))}`,
      'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`,
    ];
    // 经 HTTPS（直连 https 或 CF Tunnel 的 x-forwarded-proto）时加 Secure
    const fwd = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    if (fwd === 'https' || (req.socket && req.socket.encrypted)) parts.push('Secure');
    return parts.join('; ');
  }
  _verifyCookie(req) {
    // 未初始化时密钥是从空 hash 派生的固定值，任何人都能伪造签名——直接判否
    if (!this.enabled) return false;
    const raw = String(req.headers.cookie || '');
    // 必须锚定到 cookie 名的边界，否则 `xta_panel=...` 也会被匹配
    const m = new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([0-9]+)\\.([0-9a-f]{64})').exec(raw);
    if (!m) return false;
    const exp = m[1];
    if (Date.now() > Number(exp)) return false;
    return safeEq(m[2], hmacHex(this._cookieKey, exp));
  }

  // ---------- 请求门禁 ----------
  // 供 WebSocket upgrade 等没有 ServerResponse 的场景复用同一鉴权规则（未初始化一律拒绝）
  allowed(req) {
    return this.enabled && (this._verify(req) || this._verifyCookie(req));
  }

  // 未初始化：只放行 /setup 页面与其提交接口，其他请求一律挡掉（页面 302 到 /setup）
  // 已初始化：Basic 或 Cookie 任一通过放行；
  //   页面请求未认证 → 302 登录页；API 请求未认证 → 401（不带 WWW-Authenticate，避免浏览器弹原生框）
  check(req, res) {
    const pathname = String(req.url || '/').split('?')[0];
    if (!this.enabled) {
      if (pathname === '/setup' || pathname === '/setup.html') return true;
      if (pathname === '/api/panel/setup') return true;
      return this._deny(req, res, '/setup');
    }
    if (this.allowed(req)) return true;
    return this._deny(req, res, '/login' + (this.showHint ? `?hint=1&user=${encodeURIComponent(this.user)}` : ''));
  }

  _deny(req, res, location) {
    const accept = String(req.headers.accept || '');
    const wantsHtml = /text\/html/.test(accept) || /application\/xhtml/.test(accept);
    const isPage = (req.method === 'GET' || req.method === 'HEAD') && !/api\//.test(req.url) && wantsHtml;
    if (isPage) {
      res.writeHead(302, { 'cache-control': 'no-store', location });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: this.enabled ? 'unauthorized' : 'setup_required', setupRequired: !this.enabled }));
    }
    return false;
  }

  _verify(req) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    // Basic 通道同样受节流约束（否则脚本可绕过表单的失败锁定无限爆破）
    if (this._blockedFor()) return false;
    let pair = '';
    try { pair = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
    if (!pair || pair.length > 256) { this._fails.push(Date.now()); return false; }
    const ok = verifyPair(this.hash, pair);
    if (ok) { this._fails = []; return true; }
    this._fails.push(Date.now());
    return false;
  }
}

// Host 是否本机：反代若未设置任何转发头，socket 地址仍是 127.0.0.1，
// 只靠转发头判断会把这类反代当成「内网直连」，公网访客可直接抢设管理员。
// Host 头是浏览器/反代 routinely 转发的，域名不是 localhost/127.0.0.1 就要求口令。
// 无 Host 头（HTTP/1.0 内部调用/单测）按直连处理，保持兼容。
function isLocalSetupHost(req) {
  const raw = String(((req && req.headers) || {}).host || '').trim();
  if (!raw) return true;
  const host = raw.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

// 首次初始化时「是否需要初始化口令 / 是否可以放行」：
//   - 设了 TA_SETUP_TOKEN  → 一律要求填对
//   - 反代/隧道（带转发头，或 Host 不是本机地址）→ 没有口令就**直接拒绝**
//     否则任何人通过反代访问 /setup 都能把管理者设成自己（实测可 200 抢占）
//   - 本机直连、无转发头 → 沿用「内网来源即可」的老行为
function setupTokenState(req) {
  const envToken = String(process.env.TA_SETUP_TOKEN || '');
  const forwarded = isForwarded(req);
  const localHost = isLocalSetupHost(req);
  const remote = !forwarded && !localHost;
  return {
    envToken, forwarded, localHost,
    required: !!envToken || forwarded || remote,
    blocked: (forwarded || remote) && !envToken,
  };
}

PanelAuth.isPrivateAddr = isPrivateAddr;
PanelAuth.isForwarded = isForwarded;
PanelAuth.isLocalSetupHost = isLocalSetupHost;
PanelAuth.setupTokenState = setupTokenState;
PanelAuth.isStoredHash = isStoredHash;
module.exports = PanelAuth;
