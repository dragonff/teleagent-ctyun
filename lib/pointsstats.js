// 积分统计：把平台三条只读接口的原始返回揉成面板要的几个数字。
//
// 数据来源（均为 GET，走 operationToken Cookie）：
//   /user/portal/points/detail    积分分片：每笔额度的 totalQuota / usedQuota / balance / 生效起止
//   /user/portal/usage/summary    本周期汇总：todayPointsAdded / todayPointsUsed（字段名带 today，实为周期累计）
//   /user/portal/usage/detail     按天用量明细，可用 totalUsage 累加成「今日消耗」
//
// 三者的自洽关系已实测：Σ使用明细 = 周期发放 − 当前余额（9300 − 695.47 = 8604.53）。
//
// 本模块是纯函数：不联网、不读系统时间（now 由调用方注入），便于单测。
'use strict';

const DAY = 86400000;
const TZ = 8 * 3600000; // 平台按北京时间切日

function pad(n) { return String(n).padStart(2, '0'); }

// 取「日期」而非时刻。两条路：
//   无时区信息（"2026-11-30 23:59:59"）→ 按字面取日期，别拿本地时区去解释平台的时间
//   带时区（"...T00:00:00+08:00" / "...Z"）→ 交给 Date 解析，再换算到东八区
// 后者是必要的：UTC 的 11-15T20:00 在北京已经是 11-16，按字面取会算错一天。
const TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
function dayOf(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string') {
    const s = v.trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m && !TZ_RE.test(s)) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  const t = new Date(d.getTime() + TZ);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function dayNum(s) {
  const [y, m, d] = String(s).split('-').map((x) => parseInt(x, 10));
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
}

function daysBetween(from, to) {
  if (!from || !to) return null;
  return Math.round((dayNum(to) - dayNum(from)) / DAY);
}

function shiftDay(s, delta) {
  const d = new Date(dayNum(s) + delta * DAY);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// 把 groups[].active[] 摊平成「笔」。isAggregated 的父项是子项汇总，只取子项，否则重复计数。
function lotsOf(detail) {
  const out = [];
  for (const g of (detail && detail.groups) || []) {
    for (const it of g.active || []) {
      const subs = (it && it.isAggregated && Array.isArray(it.subItems) && it.subItems.length)
        ? it.subItems : [it];
      for (const s of subs) {
        if (!s) continue;
        out.push({
          name: s.name || (g && g.typeName) || '',
          group: (g && g.typeName) || '',
          total: num(s.totalQuota) || 0,
          used: num(s.usedQuota) || 0,
          balance: num(s.balance) || 0,
          start: dayOf(s.effectiveStart),
          end: dayOf(s.effectiveEnd),
          planCode: s.planCode || '',
        });
      }
    }
  }
  return out;
}

function expiredOf(detail) {
  const out = [];
  for (const g of (detail && detail.groups) || []) {
    for (const it of g.invalid || []) {
      const subs = (it && it.isAggregated && Array.isArray(it.subItems) && it.subItems.length)
        ? it.subItems : [it];
      for (const s of subs) {
        if (!s) continue;
        const bal = num(s.balance);
        const amt = (bal != null && bal > 0)
          ? bal
          : Math.max(0, (num(s.totalQuota) || 0) - (num(s.usedQuota) || 0));
        const end = dayOf(s.effectiveEnd);
        if (!end || !amt) continue;
        out.push({ name: s.name || '', date: end, amount: round2(amt) });
      }
    }
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/**
 * @param {object} input
 * @param {object} input.detail        /points/detail 的 data
 * @param {object} input.usageSummary  /usage/summary 的 data
 * @param {object} input.usageDetail   /usage/detail 的 data
 * @param {Date|number} [input.now]    统计基准时刻
 * @param {number} [input.warnDays]    过期预警窗口（天），0 = 不预警
 */
function buildStats(input) {
  const src = input || {};
  const warnDays = Math.max(0, parseInt(src.warnDays, 10) || 0);
  const today = dayOf(src.now || new Date());
  const detail = src.detail || {};
  const lots = lotsOf(detail);

  // 总积分：优先平台给的 pointsBalance（= 各活动剩余合计），缺失时自算
  let total = num(detail.pointsBalance);
  if (total == null) total = lots.reduce((a, l) => a + l.balance, 0);
  total = round2(total);

  // 今日获得：生效日落在今天的额度。每日登录积分每天一笔（+100），正好对上；
  // 月度赠礼 / 邀请礼会算在发放当天，属于正确语义（那天确实到账了那么多）。
  let addedToday = 0;
  for (const l of lots) if (l.start === today) addedToday += l.total;

  // 今日消耗：usage/detail 按天，同一天可能有多条（web / desktop），先合并再取今天
  const byDay = new Map();
  for (const row of (src.usageDetail && src.usageDetail.list) || []) {
    const d = dayOf(row && row.date);
    if (!d) continue;
    byDay.set(d, (byDay.get(d) || 0) + (num(row.totalUsage) || 0));
  }
  const usedToday = round2(byDay.get(today) || 0);

  // 最近 7 天消耗（含今天），缺的补 0，前端画迷你柱
  const trend = [];
  for (let i = 6; i >= 0; i--) {
    const d = shiftDay(today, -i);
    trend.push({ date: d, used: round2(byDay.get(d) || 0) });
  }

  // 未来到期：同一到期日多笔合并成一行（每日登录积分会各自到期，合并后更好读）
  const future = new Map();
  for (const l of lots) {
    if (!l.end || l.balance <= 0) continue;
    const days = daysBetween(today, l.end);
    if (days == null || days < 0) continue; // 已过期的不算未来
    const cur = future.get(l.end) || { date: l.end, amount: 0, days, names: [] };
    cur.amount += l.balance;
    if (l.name && cur.names.indexOf(l.name) === -1) cur.names.push(l.name);
    future.set(l.end, cur);
  }
  const upcoming = [...future.values()]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((x) => ({ ...x, amount: round2(x.amount) }));

  const expiring = warnDays > 0 ? upcoming.filter((x) => x.days <= warnDays) : [];
  const expiringTotal = round2(expiring.reduce((a, x) => a + x.amount, 0));
  const nearest = upcoming[0] || null;

  // 本周期（自然月）累计：接口字段名为 todayPointsAdded/Used，实测是周期口径，
  // 面板上必须标「本周期」，否则会和「今日」打架。
  const pAdd = num(src.usageSummary && src.usageSummary.todayPointsAdded);
  const pUse = num(src.usageSummary && src.usageSummary.todayPointsUsed);
  const period = {
    added: pAdd == null ? null : round2(pAdd),
    used: pUse == null ? null : round2(pUse),
    percent: (pAdd && pAdd > 0 && pUse != null) ? round2((pUse / pAdd) * 100) : null,
    tasks: num(src.usageSummary && src.usageSummary.todayTaskCount),
    calls: num(src.usageSummary && src.usageSummary.todayCallCount),
  };

  return {
    total,
    added_today: round2(addedToday),
    used_today: usedToday,
    used_period: period.used,
    added_period: period.added,
    period,
    expiring,
    expiring_total: expiringTotal,
    nearest,
    upcoming: upcoming.slice(0, 6),
    expired: expiredOf(detail).slice(0, 6),
    trend,
    warn_days: warnDays,
    today,
    updated_at: new Date().toISOString(),
  };
}

module.exports = { buildStats, dayOf, daysBetween, shiftDay, lotsOf };
