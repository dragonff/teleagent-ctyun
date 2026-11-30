// 配置归一化：把「能被外部写入」的数值/时间字段钉在合法范围内。
//
// 为什么需要：旧实现直接信任 config.json 与 POST /api/config 的值，
//   keepalive.refreshSec = "abc"  → Math.max(60, NaN) = NaN → sleep(NaN) = setTimeout(fn, 0)
//                                  ⇒ 保活循环退化成死循环，每秒打爆平台接口（甚至触发风控）
//   points.poll_minutes  = "abc"  → setInterval(fn, NaN) 同理，1ms 一次刷积分接口
//   points.claim_time    = "99:99"→ 定时器永不命中，等于静默关闭了每日领取
//   restart_plan.time    = "99:99"→ 同上
'use strict';

const DEFAULT_POINTS = {
  claim_time: '08:05',
  catchup_on_start: true,
  poll_minutes: 10,
  // 领取时刻的错峰策略：
  //   daily = 每天在 claim_time + 0~claim_random_min 内重新抽一个（默认，避免长期固定时刻被平台看出脚本）
  //   fixed = 始终用账号 id 派生的固定偏移（多账号时彼此错开，且每天同一时刻）
  claim_jitter_mode: 'daily',
  claim_random_min: 30,
  // 积分统计（/points/detail + /usage/*）的刷新间隔。比 poll_minutes 大时不会每次都拉，
  // 三个只读请求 × N 个账号，太勤容易撞风控。
  stats_minutes: 10,
  // 到期预警窗口（天）：0 = 关闭面板高亮与通知
  expire_warn_days: 7,
  expire_notify: true,
};
const DEFAULT_KEEPALIVE = { enabled: true, refreshSec: 1800 };
const DEFAULT_NOTIFY = {
  enabled: false,
  mode: 'webhook',
  wecomWebhook: '',
  corpId: '',
  corpSecret: '',
  agentId: 0,
  toUser: '@all',
  cooldownMin: 30,
  // 事件级开关：只控制「推不推」，不影响事件本身照常执行（领取/预警计算都还在）。
  // 三项积分事件各自独立，关掉后不发消息、不写去重；默认全开以兼容旧配置。
  events: { expire: true, claim: true, claimFail: true },
};
const DEFAULT_PLAN = { enabled: false, mode: 'daily', time: '04:30', weekday: 0 };

// HH:MM（00:00 - 23:59）
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function normTime(v, def) {
  const s = String(v == null ? '' : v).trim();
  return TIME_RE.test(s) ? s : def;
}

function normalizePoints(p) {
  const src = p && typeof p === 'object' ? p : {};
  return Object.assign({}, src, {
    claim_time: normTime(src.claim_time, DEFAULT_POINTS.claim_time),
    catchup_on_start: src.catchup_on_start !== false,
    poll_minutes: clampInt(src.poll_minutes, DEFAULT_POINTS.poll_minutes, 2, 120),
    claim_jitter_mode: src.claim_jitter_mode === 'fixed' ? 'fixed' : 'daily',
    // 上限 180：再大就可能撞到「领取还没发生、别人的号已经领过了」之外的麻烦，
    // 也会让「下次领取」看着像失联（>3 小时）。0 = 不随机，精确按 claim_time。
    claim_random_min: clampInt(src.claim_random_min, DEFAULT_POINTS.claim_random_min, 0, 180),
    stats_minutes: clampInt(src.stats_minutes, DEFAULT_POINTS.stats_minutes, 1, 120),
    // 0 = 关闭预警；上限 90 天，再长就失去「提醒你来用掉」的意义
    expire_warn_days: clampInt(src.expire_warn_days, DEFAULT_POINTS.expire_warn_days, 0, 90),
    expire_notify: src.expire_notify !== false,
  });
}

function normalizeKeepalive(k) {
  const src = k && typeof k === 'object' ? k : {};
  const out = Object.assign({}, src, {
    enabled: src.enabled !== false,
    refreshSec: clampInt(src.refreshSec, DEFAULT_KEEPALIVE.refreshSec, 60, 3600),
  });
  // 历史遗留的 keepalive.mode（ticket/claim）从来没实现过第二种行为：
  // 保活始终是「connect 换票 + refresh/heartbeat 双信号」。留着字段会让人以为
  // 换个值就能改变机制，直接删掉，重新登录时也不会再写回配置。
  delete out.mode;
  return out;
}

// 企微自建应用的三件套：corpId（企业 ID）+ 应用 Secret + AgentId
// 形如 corpId = ww0123456789abcdef，Secret = 43 位 base64 风格，AgentId = 1000002
const CORP_ID_RE = /^[A-Za-z0-9]{6,64}$/;
const CORP_SECRET_RE = /^[\x21-\x7e]{8,128}$/;
const TO_USER_RE = /^(@all|([A-Za-z0-9_.\-]+)(\|[A-Za-z0-9_.\-]+)*)$/;

function normalizeNotify(n) {
  const src = n && typeof n === 'object' ? n : {};
  // enabled 保持「没写就是开」的历史语义（只填了 webhook 的用户升级后不该静默失联）
  let webhook = String(src.wecomWebhook || '').trim().slice(0, 500);
  // 必须与 Notifier._sendWebhook 的白名单一致（https + 企业微信官方域名），
  // 否则用户保存 http 地址时接口返回 200，之后所有通知却静默失败。
  if (webhook && !/^https:\/\/qyapi\.weixin\.qq\.com\//i.test(webhook)) webhook = '';
  // mode 缺省 = webhook：老配置里没有这个字段，升级后行为必须与之前完全一致
  const mode = src.mode === 'app' ? 'app' : 'webhook';
  // 非法值一律清空而不是「猜一个」：宁可让面板提示未配置，也不能把消息发到错的企业/错的成员
  const corpId = String(src.corpId || '').trim();
  const corpSecret = String(src.corpSecret || '').trim();
  const toUser = String(src.toUser || '').trim();
  return Object.assign({}, src, {
    enabled: src.enabled !== false,
    mode,
    wecomWebhook: webhook,
    corpId: CORP_ID_RE.test(corpId) ? corpId : '',
    corpSecret: CORP_SECRET_RE.test(corpSecret) ? corpSecret : '',
    agentId: clampInt(src.agentId, 0, 0, 2147483647),
    toUser: toUser ? (TO_USER_RE.test(toUser) ? toUser : '') : '@all',
    cooldownMin: clampInt(src.cooldownMin, DEFAULT_NOTIFY.cooldownMin, 1, 1440),
    events: normalizeNotifyEvents(src.events),
  });
}

// 事件开关是「显式 false 才关」：老配置没有 events 节 ⇒ 三项都按开启处理，
// 升级后行为与之前完全一致，不会静默丢掉积分提醒。
function normalizeNotifyEvents(ev) {
  const src = ev && typeof ev === 'object' ? ev : {};
  return {
    expire: src.expire !== false,
    claim: src.claim !== false,
    claimFail: src.claimFail !== false,
  };
}

function normalizePlan(p) {
  if (!p || typeof p !== 'object') return { ...DEFAULT_PLAN };
  const wd = parseInt(p.weekday, 10);
  return {
    enabled: !!p.enabled,
    mode: p.mode === 'weekly' ? 'weekly' : 'daily',
    time: normTime(p.time, DEFAULT_PLAN.time),
    // 越界不是「夹到 6」，而是回落 0（周日）：猜一个用户没选的星期是错的
    weekday: Number.isInteger(wd) && wd >= 0 && wd <= 6 ? wd : 0,
  };
}

module.exports = {
  TIME_RE,
  clampInt,
  normalizePoints,
  normalizeKeepalive,
  normalizeNotify,
  normalizeNotifyEvents,
  normalizePlan,
  // 供 /api/notify 做前置校验，给出「哪一项格式不对」的具体提示
  NOTIFY_RE: { CORP_ID: CORP_ID_RE, CORP_SECRET: CORP_SECRET_RE, TO_USER: TO_USER_RE },
};
