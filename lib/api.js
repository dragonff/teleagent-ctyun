// 平台 API 模块（只读）：userCenter / points detail / usage / dayTask
'use strict';

// 北京时间日期键（不依赖进程 TZ）：统计快照跨天失效用
function bjDayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600000);
  return `${t.getUTCFullYear()}-${t.getUTCMonth() + 1}-${t.getUTCDate()}`;
}

const https = require('https');
const { URL } = require('url');
const { buildStats } = require('./pointsstats');

// 注意：这里不能 unref。两个请求之间的空档如果没有别的活动句柄，
// 进程会直接退出（真机上就是「余额刷新完就没有下文了」）——200ms 的定时器不 unref 无成本。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Api {
  constructor(auth, config, log) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.jwt = null;
    this.snap = {
      balance: null,
      plan: null,
      updated_at: null,
      error: null,
      // 积分统计（总积分 / 今日获得 / 今日消耗 / 到期预警 / 7 天趋势），失败时保持上一次结果
      stats: null,
      stats_error: null,
    };
    this._t = null;
    this._statsAt = 0;
    // 统计快照属于哪一天（北京时间）：跨零点的「今日获得/消耗」必须重算，
    // 否则面板会一直显示昨天的数字，直到下一个统计周期
    this._statsDay = '';
    // 跨天重算的失败退避：面板每 3 秒轮询一次，失败时 _statsDay 不会更新，
    // 没有退避就会每次轮询都重打 3 个统计接口，把故障会话推到平台风控。
    this._statsRetryAt = 0;
  }

  bindToken(jwt) { this.jwt = jwt; }

  pointsSnapshot() {
    // 跨天主动失效：先返回旧值（不阻塞接口），同时后台重算一次。
    // 必须先占位再发请求：失败时 _statsDay 仍是昨天，若每次轮询都重算，
    // N 个账号 × 3 秒轮询会变成每秒 N 轮统计请求，直接把会话打到风控。
    if (this.snap.stats && this._statsDay && this._statsDay !== bjDayKey()) {
      const now = Date.now();
      if (now >= this._statsRetryAt) {
        this._statsRetryAt = now + this._statsIntervalMs();
        const day = bjDayKey();
        this.refreshStats(true).then(() => {
          // refreshStats 内部吞掉异常，靠 _statsDay 是否更新判断成败
          if (this._statsDay === day) this._statsRetryAt = 0;
        }, () => {});
        this._statsAt = 0;
      }
    }
    return { ...this.snap };
  }

  // 统计接口比余额贵（3 个请求），单独节流：默认 10 分钟一次，
  // 而余额仍按 poll_minutes 走。poll 比统计更频繁时，统计自动跳过。
  _statsIntervalMs() {
    const p = (this.config && this.config.points) || {};
    const m = Math.min(120, Math.max(1, parseInt(p.stats_minutes, 10) || 10));
    return m * 60 * 1000;
  }

  _warnDays() {
    const p = (this.config && this.config.points) || {};
    const n = parseInt(p.expire_warn_days, 10);
    return Number.isFinite(n) ? Math.min(90, Math.max(0, n)) : 7;
  }

  // 改了统计间隔 / 预警窗口后调用：丢掉节流时间戳，让下一次 refresh 立刻生效
  invalidateStats() { this._statsAt = 0; }

  _req(pathname, timeoutMs = 12000) {
    const base = new URL(this.config.api_base);
    // 关键：base.pathname 含 /superCowork/sapi 前缀，必须拼上（hostname+path 构造会丢弃它）
    const basePath = base.pathname.replace(/\/+$/, '');
    const fullPath = pathname.startsWith('/') ? basePath + pathname : pathname;
    return new Promise((resolve, reject) => {
      if (!this.jwt) return reject(new Error('无会话凭据'));
      const req = https.request({
        hostname: base.hostname,
        port: 443,
        path: fullPath,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TeleAgentDashboard/1.0',
          Accept: 'application/json, text/plain, */*',
          Origin: `https://${base.hostname}`,
          Referer: `https://${base.hostname}/teleagent`,
          Cookie: `operationToken=${this.jwt}`,
        },
        timeout: timeoutMs,
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          if (res.statusCode === 401) {
            // 会话被平台作废：通知 Auth 用已保存密码重登（内部有冷却，重复调用无害）。
            // 旧实现只把错误记进快照，面板会一直显示「会话已失效」而无人处理。
            if (this.auth && typeof this.auth.handleUnauthorized === 'function') {
              this.auth.handleUnauthorized('积分接口 401').catch(() => {});
            }
            return reject(new Error('会话已失效(401)，等待客户端续期或重新配置'));
          }
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('响应非 JSON')); }
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', reject);
      req.end();
    });
  }

  async refreshPoints(opts) {
    const force = !!(opts && opts.force);
    try {
      const uc = await this._req('/user/portal/companyStore/userCenter');
      const d = (uc && uc.data) || {};
      // 平台实际把余额当字符串返回（实测 "8283.35"），v2.2.44 起只认 number，
      // 导致所有账号余额变成 null。数字字符串按数值接受；非数字/空值保留上次成功值，
      // 不能把面板余额抹成 null（0 是合法余额，不能当成空值丢掉）。
      const raw = d.current_points_balance;
      if (raw != null && raw !== '') {
        const n = typeof raw === 'number' ? raw : Number(raw);
        if (Number.isFinite(n)) this.snap.balance = n;
      }
      this.snap.plan = d.plan_display_name || null;
      this.snap.updated_at = new Date().toISOString();
      this.snap.error = null;
      this.log.info('Points', `积分状态已刷新：余额 ${this.snap.balance}${this.snap.plan ? '（' + this.snap.plan + '）' : ''}`);
    } catch (e) {
      this.snap.error = e.message;
      this.snap.updated_at = new Date().toISOString();
      this.log.warn('Points', `刷新失败: ${e.message}`);
    }
    // 余额接口挂了也继续试统计：统计里的 pointsBalance 能兜底显示总积分
    await this.refreshStats(force).catch(() => {});
    return { ok: !this.snap.error, ...this.snap };
  }

  // 积分统计（总积分 / 今日获得 / 今日消耗 / 到期预警 / 7 天趋势）。
  // 串行 3 个只读请求，中间留 200ms 间隔，避免被当成密集扫描。
  async refreshStats(force) {
    const now = Date.now();
    if (!force && this._statsAt && now - this._statsAt < this._statsIntervalMs()) return this.snap.stats;
    try {
      const detail = await this._req('/user/portal/points/detail');
      await sleep(200);
      const summary = await this._req('/user/portal/usage/summary');
      await sleep(200);
      const dayDetail = await this._req('/user/portal/usage/detail');
      this.snap.stats = buildStats({
        detail: (detail && detail.data) || {},
        usageSummary: (summary && summary.data) || {},
        usageDetail: (dayDetail && dayDetail.data) || {},
        now: new Date(),
        warnDays: this._warnDays(),
      });
      this.snap.stats_error = null;
      this._statsAt = Date.now();
      this._statsDay = bjDayKey();
      const s = this.snap.stats;
      const near = s.nearest ? `，最近 ${s.nearest.date} 到期 ${s.nearest.amount}` : '';
      this.log.info('Points', `统计已刷新：总积分 ${s.total}，今日 +${s.added_today} / -${s.used_today}${near}`);
      return s;
    } catch (e) {
      this.snap.stats_error = e.message;
      this.log.warn('Points', `统计刷新失败: ${e.message}`);
      return null;
    }
  }

  // 每日任务数据（活动/领取态的原始信息）
  async dayTask() {
    return this._req('/user/portal/companyStore/v3/checkDayTask?theme=light');
  }

  // ---------- 福利社每日登录积分（API 探测/领取） ----------
  // 页面 https://agent.teleai.com.cn/meter/teleagent/user/portal/star-welfare 的「每日登录积分」
  // 候选 API 探测（GET 版）
  async probeWelfareApis() {
    const candidates = [
      '/user/portal/star-welfare',
      '/user/portal/starWelfare',
      '/user/portal/welfare/daily',
      '/user/portal/companyStore/dailyLogin',
      '/user/portal/companyStore/starWelfare',
      '/user/portal/welfare/status',
      '/user/portal/dailyLogin/status',
    ];
    const results = [];
    for (const p of candidates) {
      try {
        const r = await this._req(p, 8000);
        results.push({ path: p, ok: true, data: JSON.stringify(r).slice(0, 200) });
        this.log.info('Welfare', `探测成功 ${p}: ${JSON.stringify(r).slice(0, 120)}`);
      } catch (e) {
        results.push({ path: p, ok: false, err: e.message });
      }
    }
    return results;
  }

  // 每日任务原始返回（checkDayTask 里可能就有领取态/领取 action 标识）
  async dayTaskRaw() {
    try {
      const r = await this._req('/user/portal/companyStore/v3/checkDayTask?theme=light');
      return r;
    } catch (e) { return { error: e.message }; }
  }

  // ---------- 每日登录积分领取（API 版，替代 UIA） ----------
  // dayTask 返回 action_type:api + jump_url:/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login
  claimDailyLogin() {
    return this._req('/user/portal/companyStore/checkTask?type=daily_login');
  }
}

module.exports = Api;
