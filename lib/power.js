// 电源模块：定时重启计划（统一走平台 instance/restart，重启云电脑本身，不动部署机）
// 重启/重置/取消排队等即时操作由 keepalive 模块提供（server.js 直接路由）。
'use strict';

const { normalizePlan } = require('./settings');
const { bjText } = require('./bjtime');

// 与 Scheduler.dayKey 一致按北京时间（UTC+8）计算，不依赖容器 TZ 环境变量。
// 否则同一面板里「领取按北京时间、重启按本地时区」，迁移到未设 TZ 的环境就错位。
function bjParts(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600000);
  return {
    h: t.getUTCHours(),
    min: t.getUTCMinutes(),
    weekday: t.getUTCDay(),
    dayKey: `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`,
  };
}

class Power {
  constructor(config, log, notifier, ka) {
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };
    this.ka = ka || null; // 注入 KeepAlive：定时计划走 instance/restart
    // 定时重启计划（每日/每周）：平台 instance/restart
    this.plan = Power.normalizePlan(config.power && config.power.restart_plan);
    this.busyCheck = null;   // () => boolean，外部注入（如积分领取进行中则延后）
    // 已触发标记：`日期:时间` 而不是只按日期。
    // 只按日期会带来两个坑：进程重启标记丢失→同一分钟重复重启；
    // 白天改了计划时间→当天新时间被旧标记挡住，要等到明天才生效。
    this.lastPlanKey = '';
    this._planning = false;  // 同一分钟内的并发 tick 只放行一个
    this.start();
  }

  static normalizePlan(p) {
    return normalizePlan(p);
  }

  setBusyCheck(fn) { this.busyCheck = fn; }

  // 账号停用 / 删除 / 退出登录时调用。旧实现没提供停止方法，
  // 计划检查的 30 秒定时器会永久保留，删号后仍按旧计划调用平台重启接口。
  stop() {
    if (this.planTimer) { clearInterval(this.planTimer); this.planTimer = null; }
  }

  // 幂等重启计划检查。退出登录会 stop()，重新登录必须再 start()，
  // 否则定时重启静默失效，而 status() 仍显示计划存在。
  start() {
    if (this.planTimer) return;
    this.planTimer = setInterval(() => {
      this.planTick().catch((e) => this.log.error('Power', `计划检查异常: ${e.message}`));
    }, 30 * 1000);
    this.planTimer.unref && this.planTimer.unref();
  }

  applyPlan(p) {
    this.plan = Power.normalizePlan(p);
    this.log.info('Power', `重启计划已更新：${this.planText()}`);
  }

  planText() {
    if (!this.plan.enabled) return '无';
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][this.plan.weekday];
    return this.plan.mode === 'weekly' ? `每周${wd} ${this.plan.time}` : `每日 ${this.plan.time}`;
  }

  // 定时计划检查（每 30 秒）：命中时间点且无冲突 → 调平台 instance/restart 重启云电脑。
  // 允许 10 分钟内的补发：事件循环被长任务阻塞、或进程刚好在计划分钟重启时，
  // 旧实现整分钟没有 tick 就会永久漏掉当天的计划。
  async planTick() {
    const p = this.plan;
    if (!p.enabled) return;
    const now = new Date();
    const bj = bjParts(now);
    const [ph, pm] = String(p.time).split(':').map(Number);
    if (!Number.isFinite(ph) || !Number.isFinite(pm)) return;
    // 用「相对计划时刻的分钟差」并对 1440 取模：23:55 的计划在 00:0x 补发时
    // 原式得到负数，跨零点的补发永远不成立（weekly 更是整周丢失一次）。
    const delay = ((bj.h * 60 + bj.min) - (ph * 60 + pm) + 1440) % 1440;
    if (delay > 10) return;
    if (this._planning) return;
    // 计划时刻所属的那一天（跨零点补发时就是昨天），weekly 与去重都按它算
    const planBj = bjParts(new Date(now.getTime() - delay * 60000));
    if (p.mode === 'weekly' && planBj.weekday !== p.weekday) return;
    const planKey = `${planBj.dayKey}:${p.time}`;
    if (this.lastPlanKey === planKey) return;
    if (this.busyCheck && this.busyCheck()) {
      this.log.warn('Power', '定时重启：有任务进行中（如积分领取），本轮跳过');
      return;
    }
    if (!this.ka || !this.ka.jwt) {
      // 没登录就没有平台凭据：这一分钟先跳过（不占用当天的 lastPlanKey，
      // 否则登出/凭据过期当天就再也补不上了）
      this.log.warn('Power', '定时重启：尚无平台凭据（未登录），本轮跳过');
      return;
    }
    this.log.warn('Power', `⏰ 定时重启触发：${this.planText()}`);
    this._planning = true;
    try {
      // silent：通知统一由这里发一条「定时重启执行」，
      // 否则手动/计划两条 key 不同、冷却各自独立，群里每次收两条一样的消息
      const r = await this.ka.platformRestart({ silent: true });
      // 「已有重启进行中」不是成功：写进 lastPlanKey 会占掉当天且推一条假成功
      if (r && r.ok === false) throw new Error(r.error || '重启未下发');
      // 只有下发成功才占用当天：接口失败却写了标记，
      // 后续 30 秒 tick 全部跳过，当天再也不会补发。
      this.lastPlanKey = planKey;
      // 平台侧已在重启中（ECPC_1002）不是失败：说明这次计划与另一条重启撞车了
      if (r && r.already) {
        this.log.warn('Power', '定时重启：平台侧已在重启中，本次按「已下发」处理，不重复下发');
      } else {
        this.notifier.event('restart-plan', '定时重启执行', `计划：${this.planText()}\n时间：${bjText(now)}\n已调用 instance/restart，约 1 分钟恢复。`, 60);
      }
    } catch (e) {
      const msg = String((e && e.message) || '');
      // 撞上手动重启/重置：keepalive 的 _destructive 守卫会拒绝本次下发。
      // 这不是平台故障，不推「失败」告警、也不占用 lastPlanKey，
      // 下一个 30 秒 tick 会在手动操作结束后正常补发。
      if (/已有重启\/重置操作进行中/.test(msg)) {
        this.log.warn('Power', '定时重启：与手动操作撞车，本轮跳过，30 秒后重试');
      } else {
        this.log.error('Power', `定时重启失败（平台接口）：${msg}`);
        this.notifier.event('restart-plan-fail', '定时重启失败', `计划：${this.planText()}\n错误：${msg}`, 10);
      }
    } finally {
      this._planning = false;
    }
  }

  status() {
    return {
      restart_plan: this.plan,
      restart_plan_text: this.planText(),
      plan_available: !!(this.ka && this.ka.jwt),
    };
  }
}

module.exports = Power;
module.exports.bjParts = bjParts;
