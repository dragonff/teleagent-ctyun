// 调度模块：每日积分领取（纯 API）+ 补跑
'use strict';

const fs = require('fs');
const path = require('path');
const { clampInt } = require('./settings');
const { writeAtomic } = require('./store');
const { bjText } = require('./bjtime');

class Scheduler {
  constructor({ config, log, api, ka, power, notifier, gate, offsetMin }) {
    this.config = config;
    this.log = log;
    this.api = api;
    this.ka = ka;
    this.power = power;
    this.notifier = notifier || { event: async () => {} };
    // 多账号：每个账号的领取时间要错开，否则 N 个账号同一分钟集火平台接口。
    // gate 是全局串行闸门（server 注入），保证两次领取之间至少间隔一段时间。
    this.gate = gate || null;
    // fixed 模式下用这个偏移（由账号 id 派生，每天同一时刻）；
    // daily 模式改用 config.points.claim_random_min，每天重新抽一次。
    this.offsetMin = clampInt(offsetMin, 0, 0, 59);
    this.state = loadState(path.join(config._file, '..', 'state.json'));
    this.timer = null;
    this.catchupTimer = null;
    this.pollTimer = null;
    this.refreshTimer = null;
    this.running = false;
    this.lastResult = this.state.last_result || null;
    this.nextAt = null;
    // 统计刷新自己的定时器：stats_minutes 比 poll_minutes 小时，
    // 只靠轮询会把「每 1 分钟刷新统计」这个设置彻底吃掉（面板答应了却不生效）。
    this.statsTimer = null;
    // 账号被删除：在途的领取结果不能再写 state.json（会把删掉的目录重建出来）
    this.deleted = false;
    // 退出登录/停用账号后 stop() 会置位；期间任何 reschedule/restart 都要拒绝，
    // 否则保存一次配置就能把定时器「复活」，登出账号继续打接口、继续推失败通知。
    this.stopped = false;
  }

  status() {
    const eff = this._effectiveInfo();
    return {
      claim_time: this.config.points.claim_time,
      // 错峰策略：daily=每天在范围内重新随机；fixed=按账号 id 固定偏移
      claim_jitter_mode: this.jitterMode(),
      claim_random_min: this.randomSpan(),
      // 实际生效时间 = claim_time + 偏移（面板显示真实值，不是基准值）
      offset_min: eff ? eff.offset : null,
      effective_time: eff ? eff.hhmm : null,
      poll_minutes: this.config.points.poll_minutes || 10,
      stats_minutes: this.config.points.stats_minutes != null ? this.config.points.stats_minutes : 10,
      expire_warn_days: this.config.points.expire_warn_days != null ? this.config.points.expire_warn_days : 7,
      expire_notify: this.config.points.expire_notify !== false,
      next_claim_at: this.nextAt ? new Date(this.nextAt).toISOString() : null,
      // hhmm 是给界面直接用的「时:分」。旧实现前端对 toLocaleString 结果 slice(-5)，
      // 拿到的是「分:秒」（08:10:00 → 10:00），会让人误读成上午十点，这里在后端给准值。
      next_claim_hhmm: this.nextAt ? bjHHMM(this.nextAt) : null,
      next_claim_text: this.nextAt ? bjText(this.nextAt) : null,
      last_result: this.lastResult,
      last_claim_date: this.state.last_claim_date || null,
      claiming: this.running,
      catchup_on_start: !!this.config.points.catchup_on_start,
    };
  }

  // 解析基准时刻。旧代码用 `h || 8` / `m || 5`，把合法的 00 点、00 分当成假值，
  // 于是「00:30」被排成 08:30、「08:00」被排成 08:05，用户改了时间却不生效。
  _claimHM() {
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(String((this.config.points || {}).claim_time || '').trim());
    if (!m) return { h: 8, m: 5 };
    const h = parseInt(m[1], 10), mm = parseInt(m[2], 10);
    if (!Number.isInteger(h) || !Number.isInteger(mm) || h < 0 || h > 23 || mm < 0 || mm > 59) {
      return { h: 8, m: 5 };
    }
    return { h, m: mm };
  }

  jitterMode() {
    return this.config.points.claim_jitter_mode === 'fixed' ? 'fixed' : 'daily';
  }

  randomSpan() {
    return clampInt(this.config.points.claim_random_min, 30, 0, 180);
  }

  // 从已排好的 nextAt 反推「实际偏移」与「当天几点领」。
  // 不用 state 反推是因为 nextAt 才是真正要触发的时刻，比估算更可信。
  _effectiveInfo() {
    if (!this.nextAt) return null;
    const next = new Date(this.nextAt);
    const { h, m } = this._claimHM();
    // 在「北京墙上时间」域上算：UTC getter 读出的就是北京时间，全程不碰进程 TZ。
    const nextWall = bjWall(next);
    const base = new Date(nextWall);
    base.setUTCHours(h, m, 0, 0);
    let offset = Math.round((nextWall.getTime() - base.getTime()) / 60000);
    if (offset < 0) offset += 1440; // 偏移把时刻推到次日（如 23:50 + 30 分）
    return { offset, hhmm: bjHHMM(next) };
  }

  // 某一天用多少偏移。daily 模式下**每天抽一次并落盘**：
  // 同一天重启不会换时间（否则早上抽到 08:12、晚上重启变 08:40，行为无法解释）。
  _offsetForDay(day) {
    const mode = this.jitterMode();
    if (mode === 'fixed') return { offset: this.offsetMin, mode, span: 0 };
    const span = this.randomSpan();
    if (!span) return { offset: 0, mode, span: 0 };
    const key = dayKey(day);
    const cached = this.state.rand_offset_min;
    if (this.state.rand_date === key && Number.isInteger(cached) && cached >= 0 && cached <= span) {
      return { offset: cached, mode, span };
    }
    const off = Math.floor(Math.random() * (span + 1));
    this.state.rand_date = key;
    this.state.rand_offset_min = off;
    this._save();
    this.log.info('Scheduler', `今日随机错峰：${key} 在 ${this.config.points.claim_time} 基础上 +${off} 分钟（范围 0~${span}）`);
    return { offset: off, mode, span };
  }

  // 给基准时刻加上当天偏移；加完仍「太近」（小于 minGapMs）则返回 null，由调用方跳到下一天
  _withOffset(base, minGapMs) {
    const { offset } = this._offsetForDay(base);
    // 加分钟用绝对时间戳，避免本地时区（含夏令时）把偏移算歪
    const next = new Date(base.getTime() + offset * 60000);
    if (next.getTime() - Date.now() <= minGapMs) return null;
    return next;
  }

  start() {
    this.stopped = false;
    this.scheduleNext();
    if (this.pollTimer) clearInterval(this.pollTimer); // 防重复注册：onToken 重复触发（自动重登/文件误判）会再次 start()
    // 认证活动轮询：每 poll_minutes 分钟带 JWT 查一次积分（确定的账号活动信号，兼作保活心跳）
    // 必须夹到 [2,120]：旧实现 Math.max(2, parseInt(x)) 在 x 非数字时得到 NaN，
    // setInterval(fn, NaN) 会被当成 1ms → 疯狂刷积分接口 / 触发风控。
    const pm = clampInt(this.config.points.poll_minutes, 10, 2, 120);
    this.pollTimer = setInterval(() => {
      this.api.refreshPoints().catch(() => {}).then(() => this.checkExpiring()).catch(() => {});
    }, pm * 60 * 1000);
    this.pollTimer.unref && this.pollTimer.unref();
    if (this.config.points.catchup_on_start && this.state.last_claim_date !== today()) {
      this.log.info('Scheduler', `启动补跑：今日（${today()}）尚未领取，3 秒后执行`);
      // 必须留住句柄：退出登录 / 优雅退出时若不清掉，3 秒后还会拿已清空的凭据再打一次接口
      clearTimeout(this.catchupTimer);
      this.catchupTimer = setTimeout(() => this.triggerClaim('catchup'), 3000);
      if (this.catchupTimer.unref) this.catchupTimer.unref();
    } else {
      this.log.info('Scheduler', `今日已领取过（${this.state.last_claim_date}），等待下一周期`);
    }
    this.restartStats();
  }

  // 统计刷新间隔：与轮询分开，取配置值（1~120 分钟）。
  // 两者都在时各自触发，refreshStats 内部还有 stats_minutes 节流兜底，不会重复打接口。
  restartStats() {
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    if (this.stopped) return;
    const sm = clampInt(this.config.points.stats_minutes, 10, 1, 120);
    this.statsTimer = setInterval(() => {
      this.api.refreshStats(true).then(() => this.checkExpiring()).catch(() => {});
    }, sm * 60 * 1000);
    if (this.statsTimer.unref) this.statsTimer.unref();
  }

  // 配置里改了 poll_minutes 后必须重建 interval：间隔只在 start() 里读过一次，
  // 不重建的话面板显示新值、实际仍按旧频率打平台接口。
  restartPoll() {
    // 已退出登录/已停用：不能凭空造一个轮询出来
    if (this.stopped) return;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    const pm = clampInt(this.config.points.poll_minutes, 10, 2, 120);
    this.pollTimer = setInterval(() => {
      this.api.refreshPoints().catch(() => {}).then(() => this.checkExpiring()).catch(() => {});
    }, pm * 60 * 1000);
    if (this.pollTimer.unref) this.pollTimer.unref();
    this.log.info('Scheduler', `积分轮询间隔已更新：${pm} 分钟`);
  }

  // 状态落盘的唯一入口：删除账号后不再写盘
  _save() {
    if (this.deleted) return false;
    saveState(path.join(this.config._file, '..', 'state.json'), this.state, this.log);
    return true;
  }

  // 停止全部定时器（退出登录 / 优雅退出时用，避免拿已清空的凭据继续空转）
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    clearTimeout(this.catchupTimer);
    this.catchupTimer = null;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.nextAt = null;
  }

  reschedule() {
    // 登出/停用后保存配置不应重排：重排等于给已停的账号重新点一次「每日领取」
    if (this.stopped || this.deleted) return;
    clearTimeout(this.timer);
    this.scheduleNext();
    const span = this.randomSpan();
    const plan = this.jitterMode() === 'fixed' || !span
      ? `每日 ${this.config.points.claim_time}`
      : `每日 ${this.config.points.claim_time} 起 ${span} 分钟内随机`;
    this.log.info('Scheduler', `计划已更新：${plan} 领取`);
  }

  scheduleNext(minGapMs = 0) {
    // 领取请求可能在闸门里排队，期间账号被删/被停用。此时 stop() 刚清掉定时器，
    // 若 finally 再排一次，就会给已停账号留下一个每天触发「无会话凭据」的孤儿定时器。
    if (this.stopped || this.deleted) return;
    const { h, m } = this._claimHM();
    const now = new Date();
    // 先定「哪一天」（按北京时间），再在该天上加当天的随机偏移。
    // 旧实现用 setHours/getDate 跟进程 TZ 走：TZ=UTC 时配置 08:05 实际在北京 16:05 触发，
    // 而 dayKey/bjHHMM 又按 UTC+8 记账，同一面板里两处口径能差 8 小时。
    const nowWall = bjWall(now);
    const baseWall = new Date(nowWall);
    baseWall.setUTCHours(h, m, 0, 0);
    if (baseWall <= nowWall) baseWall.setUTCDate(baseWall.getUTCDate() + 1);
    const base = fromBjWall(baseWall);
    let next = this._withOffset(base, minGapMs);
    if (!next) {
      // 加偏移后离现在不足 minGapMs（定时器毫秒截断可能提前零点几秒触发）→ 跳到下一天
      baseWall.setUTCDate(baseWall.getUTCDate() + 1);
      const base2 = fromBjWall(baseWall);
      next = this._withOffset(base2, minGapMs) || new Date(base2.getTime() + 60000);
    }
    this.nextAt = next.getTime();
    const wait = this.nextAt - Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.triggerClaim('scheduled'), wait);
    this.timer.unref && this.timer.unref();
    this.log.info('Scheduler', `下一次领取：${bjText(next)}`);
  }

  // 积分到期预警：未来 N 天内有积分要过期就推一条通知。
  // 冷却按「到期日」做 key，同一批过期只推一次（20 小时），换一批日期才会再推，
  // 这样既不会每天刷屏，也不会把 12/30 那一大笔悄悄漏掉。
  async checkExpiring() {
    if (!this.notifier) return { ok: false, skipped: true };
    const warn = clampInt(this.config.points.expire_warn_days, 7, 0, 90);
    if (!warn || this.config.points.expire_notify === false) return { ok: false, skipped: true };
    const st = this.api.pointsSnapshot().stats;
    if (!st || !Array.isArray(st.expiring) || !st.expiring.length) return { ok: false, skipped: true };
    const head = st.expiring[0];
    const lines = st.expiring.slice(0, 6)
      .map((x) => `${x.date}　${x.amount} 分（${x.days} 天后）`)
      .join('\n');
    const tip = head.days <= 3 ? '⚠️ 3 天内到期，尽快使用' : '记得在到期前用掉，过期不补';
    // 冷却键必须覆盖整批到期日：只用 head.date 时，更晚到期的一批新进预警窗口
    // 会被旧批次的 20 小时冷却压住，积分可能真的过期。
    const signature = st.expiring.map((x) => x.date).join('|').slice(0, 160);
    return this.notifier.event(
      `expire:${signature}`,
      '积分即将过期',
      `未来 ${warn} 天内有 ${st.expiring_total} 积分到期：\n${lines}\n当前余额：${st.total}\n${tip}`,
      20 * 60,
    );
  }

  async triggerClaim(source) {
    if (this.running) return { ok: false, error: '领取任务执行中' };
    this.running = true;
    // 按「触发时」的日期记账：23:5x 的计划被排队/随机窗口推到 00:0x 才成功时，
    // 旧实现记成新的一天，今天的补跑与「今日已领」都跟着错位。
    const planDay = today();
    this.log.info('Claim', `开始领取（触发：${source}，通道：API）`);
    try {
      // 多账号串行：同一时刻只允许一个账号打领取接口，且两次之间有最小间隔。
      // 不做这件事的话，N 个账号在同一分钟集中请求会被平台按 IP 风控。
      if (this.gate && this.gate.queued > 1) {
        this.log.info('Claim', `其他账号正在领取，排队等待（前方 ${this.gate.queued - 1} 个）`);
      }
      const r = this.gate ? await this.gate.run(() => this.claimViaApi()) : await this.claimViaApi();
      this.lastResult = { ...r, source, at: new Date().toISOString() };
      this.state.last_result = this.lastResult;
      if (r.status === 'claimed' || r.status === 'already_claimed') {
        this.state.last_claim_date = planDay;
      }
      this._save();
      this.log.info('Claim', `结果：${r.status}${r.balance ? '，余额 ' + r.balance : ''}`);
      if (r.status === 'claimed' && this.notifier) {
        this.notifier.event('claim', '积分已领取', `今日 +100 积分\n余额：${r.balance || '未知'}\n时间：${bjText()}`, 60);
      }
      // 领取后刷新积分状态（保存句柄：退出登录/删号时一并清掉）
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        this.api.refreshPoints().catch(() => {});
      }, 3000);
      if (this.refreshTimer.unref) this.refreshTimer.unref();
      return { ok: true, ...r };
    } catch (e) {
      this.log.error('Claim', `异常: ${e.message}`);
      if (this.notifier) {
        this.notifier.event('claim-fail', '积分领取异常', `原因：${e.message}`, 60);
      }
      return { ok: false, error: e.message };
    } finally {
      this.running = false;
      // 领取后重排：30 秒内即将到达的「今日同一时刻」直接跳到明天（防止边界提前触发导致 1 秒内连领两次）
      if (source !== 'manual') this.scheduleNext(30 * 1000);
    }
  }

  // API 领取：checkDayTask 查状态 → 未领则调 checkTask?\u003cdaily_login\u003e → 刷新余额
  async claimViaApi() {
    // 1. 查状态（幂等：已领则直接返回 already_claimed）
    let dt = null;
    try {
      dt = await this.api.dayTaskRaw();
      const act = (dt && dt.data && dt.data.activity_data || []).find((a) => (a.jump_url || '').includes('checkTask'));
      if (act && act.action_status === 'completed') {
        const bal = await this.api.refreshPoints().catch(() => null);
        return { status: 'already_claimed', balance: this.api.pointsSnapshot().balance };
      }
    } catch (e) {
      this.log.warn('Claim', `查任务状态失败（${e.message}），直接尝试领取`);
    }
    // 2. 领取
    const r = await this.api.claimDailyLogin();
    if (r && (r.code === 200 || r.code === 0)) {
      await this.api.refreshPoints().catch(() => {});
      return { status: 'claimed', balance: this.api.pointsSnapshot().balance, detail: r.data || null };
    }
    // 3. 领后复核：可能已领过（服务端幂等返回非成功码）
    const dt2 = await this.api.dayTaskRaw().catch(() => null);
    const act2 = (dt2 && dt2.data && dt2.data.activity_data || []).find((a) => (a.jump_url || '').includes('checkTask'));
    if (act2 && act2.action_status === 'completed') {
      return { status: 'already_claimed', balance: this.api.pointsSnapshot().balance };
    }
    throw new Error('领取接口返回非成功（' + JSON.stringify(r).slice(0, 120) + '）');
  }
}

// 与 pointsstats.dayOf() 一致：平台按北京时间切日。
// 旧实现用进程本地日期，容器没设 TZ（或用户机器在 UTC/美洲）时，
// 领取记录会和中奖/过期统计差一天，补跑判断也随之错乱。
// 北京墙上时间：偏移 +8h 后用 UTC getter 读到的就是北京时间；
// fromBjWall 把墙上时间还原成真实时间戳。全程与进程 TZ 无关。
const BJ_MS = 8 * 3600000;
function bjWall(at) { return new Date(new Date(at).getTime() + BJ_MS); }
function fromBjWall(d) { return new Date(d.getTime() - BJ_MS); }

function dayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}
function today() {
  return dayKey(new Date());
}
// 北京时间「时:分」，同样不依赖容器 TZ：界面把它直接贴在「下次领取」上，
// 必须和 dayKey 的 UTC+8 口径一致，否则日期按北京、时刻按本地会差好几个小时。
function bjHHMM(at) {
  const t = new Date(new Date(at).getTime() + 8 * 3600000);
  if (Number.isNaN(t.getTime())) return null;
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}
function loadState(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return {}; }
}
function saveState(fp, s, log) {
  try { writeAtomic(fp, JSON.stringify(s, null, 2)); }
  catch (e) {
    // 领取记录写不进去 = 明天会重复点领取（平台幂等不会多给分，但日志/通知会多一条），
    // 必须留痕，旧实现完全静默。
    if (log && log.warn) log.warn('Scheduler', `领取状态落盘失败: ${e.message}`);
  }
}

Scheduler.dayKey = dayKey;
Scheduler.bjHHMM = bjHHMM;
module.exports = Scheduler;
