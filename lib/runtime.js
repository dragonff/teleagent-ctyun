// 账号运行时：为一个云电脑账号装配一整套独立模块。
//
// 每个账号拥有自己的：
//   - config（data/accounts/<id>/config.json）
//   - 平台会话凭据（jwt.txt）、领取记录（state.json）
//   - Auth / Api / KeepAlive / Power / Scheduler 实例
//
// 全局共享的只有：面板鉴权、通知通道、机器状态、日志（日志条目带 account 字段）。
'use strict';

const fs = require('fs');
const path = require('path');

const Auth = require('./auth');
const Login = require('./login');
const Api = require('./api');
const KeepAlive = require('./keepalive');
const Power = require('./power');
const Scheduler = require('./scheduler');
const { normalizePoints, normalizeKeepalive, normalizePlan, clampInt, TIME_RE } = require('./settings');
const { deepMerge } = require('./deepmerge');
const { writeAtomic } = require('./store');

const DEFAULT_API_BASE = 'https://agent.teleai.com.cn/superCowork/sapi';
const DEFAULT_ACCOUNT = {
  // 登录后由 Auth 写入的具体 jwt 路径（留空表示用默认的 <dir>/jwt.txt）
  token_file: '',
  auth: { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 },
  keepalive: { enabled: true, refreshSec: 1800 },
  points: {
    claim_time: '08:05',
    catchup_on_start: true,
    poll_minutes: 10,
    stats_minutes: 10,
    expire_warn_days: 7,
    expire_notify: true,
  },
  power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
  api_base: DEFAULT_API_BASE,
};

// 读盘 + 归一化。非法值（"abc" 间隔、99:99 时间）会让定时器变 NaN 死循环，
// 与单账号时代同样的处理：读盘时就纠正并落盘。
// 时间字段回落默认值时写一条 warn：静默改成 04:30 / 08:05 比不生效更危险
// （用户以为设了 99:99，实际每天凌晨按默认值重启/领取）。
function loadAccountConfig(dir, apiBase, log) {
  const fp = path.join(dir, 'config.json');
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { /* 首次运行 */ }
  const base = Object.assign({}, DEFAULT_ACCOUNT, { api_base: apiBase || DEFAULT_API_BASE });
  const merged = deepMerge(base, cur);
  merged.points = normalizePoints(merged.points);
  merged.keepalive = normalizeKeepalive(merged.keepalive);
  merged.power = Object.assign({}, merged.power, {
    restart_plan: normalizePlan(merged.power && merged.power.restart_plan),
  });
  if (log && log.warn) {
    const bad = [
      ['领取时间', cur.points && cur.points.claim_time, merged.points.claim_time],
      ['重启计划时间', cur.power && cur.power.restart_plan && cur.power.restart_plan.time, merged.power.restart_plan.time],
    ];
    for (const [label, raw, used] of bad) {
      const s = String(raw == null ? '' : raw).trim();
      if (s && !TIME_RE.test(s)) log.warn('Config', `${label}「${s}」不是合法时间（HH:MM），已回落到 ${used}`);
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(fp, JSON.stringify(merged, null, 2));
  merged._file = fp;
  return merged;
}

// 每个账号的领取时间错峰偏移（分钟）：由账号 id 派生，重启后不变。
// 集中同一分钟打领取接口会被平台按 IP 风控，错峰是最省事的一道缓冲。
function jitterFor(id, maxMin) {
  const span = clampInt(maxMin, 0, 0, 59);
  if (!span) return 0;
  let h = 2166136261;
  for (const ch of String(id)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % (span + 1);
}

// 与 Scheduler.dayKey / 积分统计保持同一口径（北京时间）。
// 旧实现用进程本地日期：容器没设 TZ 时「今日已领」会与调度的日期差一天。
function today(nowMs) {
  const d = new Date((nowMs == null ? Date.now() : nowMs) + 8 * 3600000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

class AccountRuntime {
  constructor({ meta, dir, log, notifier, apiBase, claimGate, loginGate, secretDir, jitterMin, offline }) {
    this.id = meta.id;
    this.name = meta.name;
    this.enabled = meta.enabled !== false;
    this.dir = dir;
    this.offline = !!offline;
    this.baseLog = log;
    // 日志条目按 id 归属、按名字显示：改名后历史条目仍属于同一账号
    this.log = log.scoped ? log.scoped(meta.id, meta.name) : log;
    this.config = loadAccountConfig(dir, apiBase, this.log);
    // 密钥目录默认与数据目录一致；多账号时由上层传入全局 data 目录，保证只有一份 .secret
    this.login = new Login(dir, this.log, { secretDir: secretDir || dir });
    this.auth = new Auth(this.config, this.log, this.login);
    this.auth.gate = loginGate || null;
    this.api = new Api(this.auth, this.config, this.log);
    // 通知走全局通道，但冷却 key 与正文都带上账号，避免多账号同时掉线只推一条
    const scope = (title, content) => `【${this.name}】\n${content}`;
    this.notifier = {
      // 所有调用点都是 fire-and-forget（不 await）。这里必须吞掉异常：
      // Node 22 把未处理的 Promise rejection 当致命错误，一次通知异常会直接杀掉整个面板进程。
      event: (key, title, content, cd) => {
        if (!notifier) return Promise.resolve({ ok: false, skipped: true });
        return notifier.event(`${this.id}:${key}`, title, scope(title, content), cd).catch((e) => {
          const msg = String((e && e.message) || e).slice(0, 200);
          this.log.warn('Notify', `事件通知异常（${key}）：${msg}`);
          return { ok: false, error: msg };
        });
      },
      send: (title, content) => {
        if (!notifier) return Promise.resolve({ ok: false, skipped: true });
        return notifier.send(title, scope(title, content)).catch((e) => {
          const msg = String((e && e.message) || e).slice(0, 200);
          this.log.warn('Notify', `通知发送异常：${msg}`);
          return { ok: false, error: msg };
        });
      },
    };
    this.ka = new KeepAlive(this.auth, this.config, this.log, this.notifier);
    this.power = new Power(this.config, this.log, this.notifier, this.ka);
    this.scheduler = new Scheduler({
      config: this.config,
      log: this.log,
      api: this.api,
      ka: this.ka,
      power: this.power,
      notifier: this.notifier,
      gate: claimGate || null,
      offsetMin: jitterFor(meta.id, jitterMin),
    });
    // 面板上「暂停/恢复保活」要落盘（只写本账号的 config.json）
    this.ka.persist = () => this.saveConfig();
    // 定时重启避让：本账号积分领取中、或实例正在自愈，都不该再补一刀
    this.power.setBusyCheck(() => this.scheduler.running || this.ka.state === 'healing');
    this.svcTimer = null;
    this.booted = false;
    this.stopped = false;
    // 已删除：在途请求返回后不允许再写盘（saveConfig/saveState 会重建目录）
    this.deleted = false;
    this._bootGen = 0;

    this.auth.onToken((jwt) => {
      this._onToken(jwt).catch((e) => this.log.error('System', `初始化模块失败: ${e.message}`));
    });
  }

  saveConfig() {
    // 已删除的账号绝不能再落盘：删除时有在途请求（领取/刷新）返回后仍会
    // saveConfig/saveState，writeAtomic 里的 mkdir -p 会把刚删掉的目录连同
    // 凭据密文一起重建出来。
    if (this.deleted) return false;
    const out = { ...this.config };
    delete out._file;
    try {
      writeAtomic(this.config._file, JSON.stringify(out, null, 2));
      return true;
    } catch (e) {
      this.log.error('Config', `保存配置失败: ${e.message}`);
      return false;
    }
  }

  // 凭据就绪后拉起保活 / 积分轮询 / 服务状态轮询
  async _onToken(jwt) {
    // 账号删除/停用会调 stop()，但 auth 里的在途请求可能随后才拿到 token 并回调到这里。
    // 旧实现没有防护：停掉的账号会被重新拉起 ka/scheduler/svcTimer，删掉的实例又活过来。
    if (this.stopped || this.enabled === false) {
      this.log.warn('System', '凭据回调到达时账号已停止或已停用，忽略');
      return;
    }
    this.api.bindToken(jwt);
    this.ka.bindToken(jwt);
    if (this.offline) {
      this.log.warn('System', 'TA_OFFLINE=1：离线自检模式，跳过平台连接（API/保活/领取）');
      return;
    }
    if (this.config.keepalive.enabled) {
      const wasRunning = !this.ka.stopped;
      this.ka.start(jwt);
      // 401 自动重登后旧循环可能还在 30 分钟 sleep 中，新 JWT 不会立刻换票；
      // 这里主动补一轮，避免凭据已恢复但实例掉线无人自愈的空窗。
      if (wasRunning) this.ka.ticketRound().catch(() => {});
    }
    // 退出登录 pause() 停掉了计划，重新登录后必须恢复
    this.power.start();
    // 积分刷新失败不能连带跳过领取计划 / 电源计划 / 服务状态轮询：
    // 之前一个未捕获异常就让整个面板看着正常、实际什么定时任务都没跑。
    try { await this.api.refreshPoints(); } catch (e) { this.log.warn('System', `登录后积分刷新失败（不影响定时任务）: ${e.message}`); }
    this.scheduler.checkExpiring().catch(() => {});
    this.scheduler.start();
    this.ka.pollServiceStatus().catch(() => {});
    if (this.svcTimer) clearInterval(this.svcTimer);
    this.svcTimer = setInterval(() => { this.ka.pollServiceStatus().catch(() => {}); }, 10 * 60 * 1000);
    if (this.svcTimer.unref) this.svcTimer.unref();
  }

  async boot() {
    if (this.booted) return;
    if (!this.enabled) {
      this.log.info('System', '账号已停用，跳过自动启动');
      return;
    }
    // 防重复引导：新建账号、启用账号、启动扫描都可能调到 boot()，
    // 重复执行 auth.init() 会注册两条 60s 轮询（日志刷屏 + 白耗平台接口）
    this.booted = true;
    // 停用过的账号再次启用：撤销 stop() 的停止标记，否则 token 回调会被误拦
    this.stopped = false;
    // boot() 里有 await：若期间用户点「停用」，stop() 看不到尚未注册的 Auth 定时器。
    // 用代次号让这次过期的 boot 结果失效，避免残留定时器继续拿旧凭据重登。
    const gen = ++this._bootGen;
    await this.auth.init();
    if (gen !== this._bootGen || this.stopped) {
      if (this.auth && this.auth.timer) { clearInterval(this.auth.timer); this.auth.timer = null; }
      this.booted = false;
      return;
    }
  }

  // 暂停：停掉保活 / 领取 / 服务状态轮询，但保留 Auth 的 60s 定时器，
  // 以便用户重新登录后无需重启容器即可恢复（退出登录走这条）。
  pause() {
    try { this.scheduler.stop(); } catch { /* 未启动 */ }
    try { this.ka.stop(true); } catch { /* 未启动 */ }
    try { this.power.stop(); } catch { /* 未启动 */ }
    try { this.ka.bindToken(null); } catch { /* ignore */ }
    try { this.api.bindToken(null); } catch { /* ignore */ }
    if (this.svcTimer) { clearInterval(this.svcTimer); this.svcTimer = null; }
  }

  // 卸载：在 pause 基础上连 Auth 的轮询也清掉。账号被停用 / 删除时调用，
  // 否则旧循环还会拿着已清空的 JWT 继续换票。
  stop() {
    this.stopped = true;
    this._bootGen++; // 作废旧 boot：await 期间注册的定时器也要能被清掉
    this.pause();
    if (this.auth && this.auth.timer) { clearInterval(this.auth.timer); this.auth.timer = null; }
    this.booted = false;
    this.log.info('System', '运行时已停止');
  }

  setName(name) {
    this.name = name;
    this.log = this.baseLog.scoped ? this.baseLog.scoped(this.id, name) : this.baseLog;
  }

  status() {
    return {
      account: { id: this.id, name: this.name, enabled: this.enabled },
      auth: this.auth.status(),
      keepalive: this.ka.status(),
      points: this.api.pointsSnapshot(),
      power: this.power.status(),
      scheduler: this.scheduler.status(),
    };
  }

  // 账号列表用的摘要（不含日志与实例详情，轮询开销小）
  summary() {
    const a = this.auth.status();
    const k = this.ka.status();
    const p = this.api.pointsSnapshot();
    const s = this.scheduler.status();
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      auth_ok: a.ok,
      account_masked: a.account_masked,
      has_password: a.has_password,
      days_left: a.days_left,
      keepalive_state: k.state,
      // 区分「真自愈」与「重启/重置后等复查」，否则面板会把状态滞留显示成一直自愈
      healing_reason: k.healing_reason,
      recheck_at: k.recheck_at,
      keepalive_enabled: k.enabled,
      instance_id: k.instance_id,
      instance_status_text: k.instance_status_text,
      // 失败原因：面板要显示出来，否则只看到「异常」，分不清是账号问题还是本工具问题
      keepalive_error: k.last_error || null,
      balance: p.balance,
      // 积分统计摘要：账号条上做悬浮说明用（今日消耗 / 最近到期）
      used_today: p.stats ? p.stats.used_today : null,
      added_today: p.stats ? p.stats.added_today : null,
      expiring_total: p.stats ? p.stats.expiring_total : null,
      expiring_date: p.stats && p.stats.nearest ? p.stats.nearest.date : null,
      claimed_today: s.last_claim_date === today(),
      last_claim_date: s.last_claim_date || null,
      next_claim_text: s.next_claim_text,
      effective_time: s.effective_time,
      claiming: s.claiming,
    };
  }
}

module.exports = AccountRuntime;
module.exports.loadAccountConfig = loadAccountConfig;
module.exports.jitterFor = jitterFor;
module.exports.__today = today;
module.exports.DEFAULT_ACCOUNT = DEFAULT_ACCOUNT;
module.exports.DEFAULT_API_BASE = DEFAULT_API_BASE;
