// 鉴权模块：凭据来源 = 页面「账号登录」（lib/login）→ JWT 落盘 data/jwt.txt
// 旧的本机客户端 token.json 解密链路已移除（异地部署工具无需客户端，统一登录获取）
// 自动续期：登录态剩余不足 reloginDays 天时自动重登（需保存密码）
'use strict';

const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./store');
const { bjText } = require('./bjtime');

// 会话失效后的自动重登冷却：保活/积分多个接口可能同时 401，
// 没有冷却会连环登录（每次都过 RSA + 滑块），反而更容易被平台风控。
const UNAUTH_COOLDOWN = 15 * 60 * 1000;
// 只借用它的账号掩码函数（login 不反向 require auth，无循环依赖）
const Login = require('./login');

// JWT 的 payload 段是 base64url（含 - 和 _，且不带 =）。
// 直接用 Buffer.from(seg, 'base64') 解码会因非法字符错位，JSON.parse 失败后
// exp 恒为 null → 面板显示「过期 未知」，且 ensureFresh 把 daysLeft 当 -1，
// 每 12h 无谓重登一次（既刷日志又可能触发平台风控）。
function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length < 2) return null;
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  try {
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

class Auth {
  constructor(config, log, login) {
    this.config = config;
    this.log = log;
    this.login = login || null;      // lib/login 实例（账号密码登录）
    this.jwt = null;
    this.jwtExp = null;
    this.listeners = [];
    this.lastTokenMtime = 0;
    this.timer = null;
    this.error = null;
    this.lastReloginCheck = 0;
    this.relogging = false;
    // 上次因平台 401 触发重登的时间（冷却用，见 handleUnauthorized）
    this.lastUnauthorizedAt = 0;
    // 全局登录闸门（server 注入）：每次登录都要过平台 RSA + 滑块，
    // 多账号同时重登会被按 IP 风控，必须串行
    this.gate = null;
    // 登录代次：退出登录时自增，用来作废「已经在路上」的登录结果。
    // 否则退出登录后，此前触发的自动重登返回时会把凭据重新写回磁盘。
    this._loginGen = 0;
  }

  onToken(fn) { this.listeners.push(fn); }

  jwtPath() { return this.login ? this.login.jwtPath() : path.join(this.config._file, '..', 'jwt.txt'); }

  status() {
    const a = this.config.auth || {};
    return {
      ok: !!this.jwt,
      expires_at: this.jwtExp ? new Date(this.jwtExp * 1000).toISOString() : null,
      expires_text: this.expiryText(),
      days_left: this.jwtExp ? Math.max(0, ((this.jwtExp * 1000 - Date.now()) / 86400000)).toFixed(1) : null,
      source: this.jwt ? 'jwt-file' : 'none',
      account_masked: this.maskAccount(a.account || ''),
      has_password: !!a.passwordEnc,
      auto_relogin: !!a.autoRelogin,
      relogin_days: a.reloginDays || 7,
      relogin_check_text: a.autoRelogin && a.account && a.passwordEnc
        ? `剩 ${a.reloginDays || 7} 天时自动重登` : '未配置',
      error: this.error,
    };
  }

  // 面板 / 日志 / 通知共用一套掩码规则（头 1 位 + *** + 尾 2 位），见 lib/login.js
  maskAccount(acc) {
    if (!acc) return '';
    return Login.maskAccount(acc);
  }

  // 落盘：与 server.js 共用原子写（旧实现直接 writeFileSync，写一半崩掉会把
  // config.json 弄成半截 JSON，下次启动凭据与已存密码全部静默丢失）
  // snapshot 为调用方修改前的深拷贝：写盘失败时原地回滚内存，
  // 旧实现只 log 一句就吞掉异常，页面会显示「密码已保存」，重启后却回到旧状态。
  saveConfig(snapshot) {
    const out = { ...this.config };
    delete out._file;
    try {
      writeAtomic(this.config._file, JSON.stringify(out, null, 2));
      return true;
    } catch (e) {
      this.log.error('Auth', `配置落盘失败: ${e.message}`);
      if (snapshot) {
        for (const k of Object.keys(this.config)) delete this.config[k];
        Object.assign(this.config, snapshot);
      }
      return false;
    }
  }

  expiryText() {
    if (!this.jwtExp) return '未知';
    return bjText(this.jwtExp * 1000).slice(0, 10).replace(/\//g, '-');
  }

  async init() {
    // 启动时若已有登录落盘的 JWT（data/jwt.txt）则直接加载（含 Docker 重启恢复）
    // 注意：加载后必须记录 mtime，否则 60s 后 pollTokenFile 会把同一文件误判为「更新」，
    // 重复触发 onToken → scheduler.start() 再注册一个积分轮询定时器（积分日志刷屏的根源）
    const startupPath = this.config.token_file && fs.existsSync(this.config.token_file) ? this.config.token_file : this.jwtPath();
    if (startupPath && fs.existsSync(startupPath)) {
      const raw = fs.readFileSync(startupPath, 'utf8').trim();
      this.lastTokenMtime = fs.statSync(startupPath).mtimeMs;
      this.acceptJwt(raw.split(/\r?\n/)[0].trim(), 'jwt-file');
    } else {
      this.error = '待登录：请在「🔑 账号登录」输入手机号+密码获取凭据';
      this.log.warn('Auth', this.error);
    }
    // 每分钟：检查 JWT 文件更新 + 登录态自动续期
    this.timer = setInterval(() => {
      this.pollTokenFile().catch(() => {});
      this.ensureFresh().catch(() => {});
    }, 60 * 1000);
    this.timer.unref();
  }

  acceptJwt(jwt, source) {
    this.jwt = jwt;
    this.error = null;
    const payload = decodeJwtPayload(jwt);
    this.jwtExp = (payload && payload.exp) || null;
    if (!this.jwtExp) {
      this.log.warn('Auth', 'JWT 未解析出 exp，到期时间不可知（自动续期改为依赖平台 401 兜底）');
    }
    this.log.info('Auth', `JWT 已加载（来源 ${source}，长度 ${jwt.length}，过期 ${this.expiryText()}）`);
    for (const fn of this.listeners) {
      try { fn(jwt); } catch (e) { this.log.error('Auth', `回调失败: ${e.message}`); }
    }
  }

  // ---------- 账号密码登录（唯一凭据通道） ----------
  // 登录成功 → JWT 写 data/jwt.txt；remember=true 时保存账号密码（供自动重登）
  async loginAndStore(account, password, opts = {}) {
    if (!this.login) throw new Error('登录模块未初始化');
    const remember = opts.remember !== false;
    const gen = this._loginGen;
    const r = await this.login.loginByPassword(String(account).trim(), password);
    const jwt = r.operationToken;
    // 登录耗时数秒（RSA + 滑块），此间用户可能已经点了「退出登录」：
    // 这时必须丢弃本次结果，不能把刚清掉的凭据又写回去。
    if (gen !== this._loginGen) throw new Error('登录已取消（期间退出了登录）');

    const jp = this.login.jwtPath();
    // JWT 是账号会话本身：必须原子写，写一半掉电留下半截 token 会比没有更糟
    writeAtomic(jp, jwt + '\n', { mode: 0o600 });
    // 同 store.js：目录 default ACL 会让 mode 参数失效，JWT 能被同机其他用户读走就等于账号被接管
    try { fs.chmodSync(jp, 0o600); } catch {}
    this.lastTokenMtime = fs.statSync(jp).mtimeMs;

    const snap = JSON.parse(JSON.stringify(this.config));
    if (remember) {
      this.config.auth = Object.assign({}, this.config.auth, {
        account: String(account).trim(),
        passwordEnc: this.login.encryptPassword(password),
      });
    }
    this.config.token_file = jp;
    if (!this.saveConfig(snap)) {
      throw new Error('登录已成功但凭据配置写入失败（磁盘或权限问题），请检查后重新登录');
    }

    this.acceptJwt(jwt, 'password-login');
    return {
      ok: true,
      expires_at: this.status().expires_at,
      expires_text: this.expiryText(),
      days_left: this.status().days_left,
    };
  }

  // 用已保存的账号密码立即重登（手动续期）
  async reloginSaved() {
    const a = this.config.auth || {};
    if (!a.account || !a.passwordEnc) throw new Error('未保存账号密码，请先登录');
    if (this.relogging) throw new Error('重登进行中');
    this.relogging = true;
    try {
      const password = this.login.decryptPassword(a.passwordEnc);
      return await this.loginAndStore(a.account, password, { remember: false });
    } finally {
      this.relogging = false;
    }
  }

  // 登录态保鲜：每 12h 检查一次，剩余天数不足 reloginDays 且配置了账号密码 → 自动重登
  async ensureFresh() {
    if (!this.login) return;
    const now = Date.now();
    if (now - this.lastReloginCheck < 12 * 3600 * 1000) return;
    this.lastReloginCheck = now;
    const a = this.config.auth || {};
    if (!a.autoRelogin || !a.account || !a.passwordEnc) return;
    // 拿不到 exp 时不猜：旧实现按 -1 天处理，导致每 12h 静默重登一次
    if (!this.jwtExp) return;
    const daysLeft = (this.jwtExp * 1000 - now) / 86400000;
    if (daysLeft > Number(a.reloginDays || 7)) return;
    if (this.relogging) return;
    this.relogging = true;
    try {
      // 经闸门重登：多账号共用一条登录队列，避免同时打 getRsaPublicKey / captcha
      const doRelogin = async () => {
        const password = this.login.decryptPassword(a.passwordEnc);
        return await this.loginAndStore(a.account, password, { remember: false });
      };
      if (this.gate) await this.gate.run(doRelogin);
      else await doRelogin();
      this.log.info('Auth', '自动重登成功，登录态已刷新');
    } catch (e) {
      this.log.error('Auth', `自动重登失败: ${e.message}`);
    } finally {
      this.relogging = false;
    }
  }

  // 平台侧 401：JWT 还没到期却被作废（同账号在别处登录、平台清理会话）。
  // 旧实现只在「剩余不足 reloginDays 天」时才重登，这种 JWT 明明还剩二十多天，
  // 保活与积分就会一直 401 直到用户手工点「重新登录」——面板上只看到一串「本轮保活失败」。
  // 冷却 15 分钟：多接口同时 401、或平台抽风时不至于连环登录刷滑块。
  async handleUnauthorized(reason) {
    const now = Date.now();
    if (this.relogging) return { ok: false, skipped: true, reason: '重登进行中' };
    if (now - this.lastUnauthorizedAt < UNAUTH_COOLDOWN) {
      return { ok: false, skipped: true, reason: '冷却中' };
    }
    const a = this.config.auth || {};
    // 关掉「自动续期」就必须连 401 自动重登一起关：原来只挡了定时续期，
    // 会话被顶掉后仍会用保存的密码反复重登（每 15 分钟刷一次日志）
    if (a.autoRelogin === false) {
      this.log.warn('Auth', `平台会话失效（${reason}），已关闭自动续期，请在面板手动登录`);
      return { ok: false, skipped: true, reason: '已关闭自动续期' };
    }
    if (!this.login || !a.account || !a.passwordEnc) {
      this.log.warn('Auth', `平台会话失效（${reason}），但没有可用的账号密码，只能手动重新登录`);
      return { ok: false, error: '未保存账号密码' };
    }
    this.lastUnauthorizedAt = now;
    this.relogging = true;
    this.log.warn('Auth', `平台会话失效（${reason}），用已保存的账号密码自动重登…`);
    try {
      // 走全局登录闸门：多账号不会同时过 RSA + 滑块
      const doRelogin = async () => {
        const password = this.login.decryptPassword(a.passwordEnc);
        return await this.loginAndStore(a.account, password, { remember: false });
      };
      if (this.gate) await this.gate.run(doRelogin);
      else await doRelogin();
      this.log.info('Auth', '会话失效后自动重登成功');
      return { ok: true };
    } catch (e) {
      this.log.error('Auth', `会话失效后自动重登失败: ${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      this.relogging = false;
    }
  }

  // 清除登录凭据（data/jwt.txt + 已存账号密码），回到待登录状态
  async clearLogin() {
    // 先作废在途登录，再删凭据：顺序反了会在删完之后被写回来
    this._loginGen++;
    const a = this.config.auth || {};
    const snap = JSON.parse(JSON.stringify(this.config));
    try { fs.unlinkSync(this.jwtPath()); } catch {}
    this.config.token_file = '';
    this.config.auth = { account: '', passwordEnc: '', autoRelogin: a.autoRelogin, reloginDays: a.reloginDays };
    if (!this.saveConfig(snap)) {
      throw new Error('JWT 已清除，但配置写入失败；请检查磁盘后重试（内存中已回滚）');
    }
    this.lastTokenMtime = 0;
    this.jwt = null;
    this.jwtExp = null;
    this.error = '已清除登录凭据，请重新登录';
    this.log.info('Auth', '已清除登录凭据');
    return { ok: true };
  }

  async pollTokenFile() {
    const target = this.config.token_file && fs.existsSync(this.config.token_file)
      ? this.config.token_file : this.jwtPath();
    if (!target || !fs.existsSync(target)) return;
    const mtime = fs.statSync(target).mtimeMs;
    if (mtime <= this.lastTokenMtime) return;
    this.log.info('Auth', '检测到 JWT 文件更新，正在重新加载…');
    try {
      const raw = fs.readFileSync(target, 'utf8').trim().split(/\r?\n/)[0].trim();
      this.lastTokenMtime = mtime;
      this.acceptJwt(raw, 'jwt-file');
    } catch (e) {
      this.log.error('Auth', `JWT 文件重载失败: ${e.message}`);
    }
  }
}

module.exports = Auth;
