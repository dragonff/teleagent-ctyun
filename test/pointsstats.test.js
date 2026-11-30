// 积分统计：把平台三条接口的返回算成面板上的几个数字
//
// 样本取自真实账号（2026-11-16）：周期发放 9300、当前余额 8604.53、
// 当日消耗 42.11，且 usage/detail 逐日合计 695.47 正好等于 9300 − 8604.53。
// 这几个数字互相咬合，所以任何一处算错都会在这个 fixture 上暴露。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildStats, dayOf, daysBetween } = require('../lib/pointsstats');

const NOW = new Date('2026-11-16T09:30:00+08:00');

const detail = {
  pointsBalance: 8604.53,
  userRole: 'INDIVIDUAL',
  groups: [{
    type: 'campaign',
    typeName: '积分福利社',
    active: [{
      name: '积分福利社',
      status: 'consuming',
      totalQuota: 9300,
      usedQuota: 695.47,
      balance: 8604.53,
      effectiveStart: '2026-11-01 00:00:00',
      effectiveEnd: '2026-11-30 23:59:59',
      isAggregated: true,
      subItems: [
        { name: '月度积分赠礼', totalQuota: 3000, usedQuota: 695.47, balance: 2304.53, effectiveStart: '2026-11-01 00:00:00', effectiveEnd: '2026-11-30 23:59:59', isAggregated: false },
        { name: '每日登录积分', totalQuota: 100, usedQuota: 0, balance: 100, effectiveStart: '2026-11-14 10:48:28', effectiveEnd: '2026-12-13 23:59:59', isAggregated: false },
        { name: '邀请共享积分礼-受邀者权益', totalQuota: 3000, usedQuota: 0, balance: 3000, effectiveStart: '2026-11-14 07:54:28', effectiveEnd: '2026-12-14 07:54:28', isAggregated: false },
        { name: '每日登录积分', totalQuota: 100, usedQuota: 0, balance: 100, effectiveStart: '2026-11-15 09:53:23', effectiveEnd: '2026-12-14 23:59:59', isAggregated: false },
        { name: '每日登录积分', totalQuota: 100, usedQuota: 0, balance: 100, effectiveStart: '2026-11-16 08:22:00', effectiveEnd: '2026-12-15 23:59:59', isAggregated: false },
        { name: '首登即赠积分礼', totalQuota: 3000, usedQuota: 0, balance: 3000, effectiveStart: '2026-11-14 07:54:29', effectiveEnd: '2027-02-14 07:54:29', isAggregated: false },
      ],
    }],
    invalid: [],
  }],
};

const usageSummary = {
  todayTaskCount: 14,
  todayCallCount: 30,
  todayPointsUsed: 695.47,
  todayPointsAdded: 9300,
};

const usageDetail = {
  total: 4,
  list: [
    { date: '2026-11-16T00:00:00+08:00', scene: 'web', totalUsage: 42.11 },
    { date: '2026-11-15T00:00:00+08:00', scene: 'web', totalUsage: 629.49 },
    { date: '2026-11-15T00:00:00+08:00', scene: 'desktop', totalUsage: 7.29 },
    { date: '2026-11-14T00:00:00+08:00', scene: 'web', totalUsage: 4.26 },
    { date: '2026-11-14T00:00:00+08:00', scene: 'desktop', totalUsage: 12.32 },
  ],
};

function base(over) {
  return buildStats(Object.assign({ detail, usageSummary, usageDetail, now: NOW, warnDays: 7 }, over || {}));
}

test('总积分取平台 pointsBalance', () => {
  assert.strictEqual(base().total, 8604.53);
});

test('今日获得只看「生效日 = 今天」的额度（每日登录积分）', () => {
  // 11-14/11-15/11-16 各 100，只有今天的算
  assert.strictEqual(base().added_today, 100);
});

test('今日消耗按天合并 web/desktop 多条记录', () => {
  assert.strictEqual(base().used_today, 42.11);
});

test('7 天趋势含今天、缺的补 0、末位是今天', () => {
  const t = base().trend;
  assert.strictEqual(t.length, 7);
  assert.strictEqual(t[6].date, '2026-11-16');
  assert.strictEqual(t[6].used, 42.11);
  assert.strictEqual(t[5].date, '2026-11-15');
  assert.strictEqual(t[5].used, 636.78); // 629.49 + 7.29
  assert.strictEqual(t[0].used, 0);      // 11-10 无记录
});

test('聚合父项不重复计数（父 9300 不能和子项相加成 18600）', () => {
  const s = base();
  // 若父子都被计入，今日获得会变成 200（父项生效日 11-01 不算今天，所以这里用发放日验证）
  // 更直接的验证：upcoming 各期金额之和应等于余额 8604.53
  const sum = s.upcoming.reduce((a, x) => a + x.amount, 0);
  assert.strictEqual(Math.round(sum * 100) / 100, 8604.53);
});

test('同一到期日的多笔合并成一行', () => {
  const s = base();
  const d1214 = s.upcoming.find((x) => x.date === '2026-12-14');
  assert.ok(d1214, '12-14 应有一行');
  assert.strictEqual(d1214.amount, 3100);        // 邀请 3000 + 每日 100
  assert.strictEqual(d1214.names.length, 2);
});

test('最近到期取未来最早的一笔', () => {
  const s = base();
  assert.strictEqual(s.nearest.date, '2026-11-30');
  assert.strictEqual(s.nearest.amount, 2304.53);
  assert.strictEqual(s.nearest.days, 14);
});

test('预警窗口 7 天：11-30 还有 14 天，不算即将过期', () => {
  const s = base({ warnDays: 7 });
  assert.deepStrictEqual(s.expiring, []);
  assert.strictEqual(s.expiring_total, 0);
});

test('预警窗口放大到 15 天就能圈住 11-30 那笔', () => {
  const s = base({ warnDays: 15 });
  assert.strictEqual(s.expiring.length, 1);
  assert.strictEqual(s.expiring_total, 2304.53);
});

test('expire_warn_days=0 时彻底关闭预警（但 nearest 仍给出参考）', () => {
  const s = base({ warnDays: 0 });
  assert.deepStrictEqual(s.expiring, []);
  assert.strictEqual(s.expiring_total, 0);
  assert.strictEqual(s.nearest.date, '2026-11-30');
});

test('本周期口径来自 usage/summary，不是「今天」', () => {
  const s = base();
  assert.strictEqual(s.period.added, 9300);
  assert.strictEqual(s.period.used, 695.47);
  assert.strictEqual(s.period.percent, 7.48);
});

test('已过期额度从 invalid 里取，余额为 0 的不列', () => {
  const d2 = JSON.parse(JSON.stringify(detail));
  d2.groups[0].invalid = [
    { name: '过期礼包', totalQuota: 500, usedQuota: 0, balance: 500, effectiveEnd: '2026-11-10 23:59:59', isAggregated: false },
    { name: '已用光', totalQuota: 100, usedQuota: 100, balance: 0, effectiveEnd: '2026-11-09 23:59:59', isAggregated: false },
  ];
  const s = base({ detail: d2 });
  assert.strictEqual(s.expired.length, 1);
  assert.strictEqual(s.expired[0].amount, 500);
  assert.strictEqual(s.expired[0].date, '2026-11-10');
});

test('日期字符串按字面取，不因 +08:00 时区换算掉到前一天', () => {
  assert.strictEqual(dayOf('2026-11-30 23:59:59'), '2026-11-30');
  assert.strictEqual(dayOf('2026-11-16T00:00:00+08:00'), '2026-11-16');
  // ISO 带 Z 的按东八区换算
  assert.strictEqual(dayOf('2026-11-15T20:00:00Z'), '2026-11-16');
  assert.strictEqual(dayOf(''), null);
  assert.strictEqual(daysBetween('2026-11-16', '2026-11-30'), 14);
  assert.strictEqual(daysBetween('2026-11-30', '2026-12-01'), 1);
});

test('字段缺失不抛异常，给出空统计', () => {
  const s = buildStats({ now: NOW });
  assert.strictEqual(s.total, 0);
  assert.strictEqual(s.added_today, 0);
  assert.strictEqual(s.used_today, 0);
  assert.strictEqual(s.nearest, null);
  assert.deepStrictEqual(s.expiring, []);
  assert.strictEqual(s.trend.length, 7);
  assert.strictEqual(s.period.percent, null);
});

test('余额字段缺失时用各笔剩余自算', () => {
  const d2 = JSON.parse(JSON.stringify(detail));
  delete d2.pointsBalance;
  const s = base({ detail: d2 });
  assert.strictEqual(s.total, 8604.53);
});

test('只认今天：昨天领取的每日 100 不算今日获得', () => {
  const later = new Date('2026-11-17T10:00:00+08:00');
  const s = base({ now: later });
  assert.strictEqual(s.added_today, 0);
  assert.strictEqual(s.used_today, 0);
  // 11-30 变成 13 天
  assert.strictEqual(s.nearest.days, 13);
});
