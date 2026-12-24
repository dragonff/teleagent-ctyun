// 面板前端逻辑（jsdom 跑真实 index.html）：切换账号后输入框必须重新填充
//
// 这四个输入框（保活间隔 / 领取时间 / 随机范围 / 重启计划时间）只在「空」时才用
// 服务端值填充，避免每 3 秒轮询覆盖用户正在输入的内容。代价是切账号后会残留上一个
// 账号的数字 —— 曾经从 A(1800s) 切到 B(600s) 还显示 1800，看着像配置串了。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

const mkStatus = (id, name, refreshSec, claimTime, randMin, planTime) => ({
  ok: true,
  time: new Date().toISOString(),
  version: { version: '2.2.7', built_at: '2026-11-16 13:20', revision: 'fda96c6', node: 'v22.22.2' },
  accounts: [
    { id: 'aaa', name: 'A账号', enabled: true, auth_ok: true, account_masked: 'sa***a', has_password: true, days_left: '28', keepalive_state: 'online', keepalive_enabled: true, instance_id: 'i-a', instance_status_text: '运行中', balance: '100', claimed_today: true, last_claim_date: null, next_claim_text: '2026/11/16 08:20', effective_time: '08:20', claiming: false },
    { id: 'bbb', name: 'B账号', enabled: true, auth_ok: true, account_masked: 'sa***b', has_password: true, days_left: '29', keepalive_state: 'online', keepalive_enabled: true, instance_id: 'i-b', instance_status_text: '运行中', balance: '200', claimed_today: true, last_claim_date: null, next_claim_text: '2026/11/16 08:40', effective_time: '08:40', claiming: false },
  ],
  max_accounts: 10,
  system: { scope: 'docker', cpu_pct: 5, mem_total_gb: 12, mem_used_gb: 5, mem_pct: 41, disk_free_gb: 100, disk_total_gb: 160, disk_pct: 37, disk_mount: 'data', uptime_text: '5分12秒', uptime_scope: 'container', platform: 'Linux 6.18', hostname: 'h' },
  panel: { enabled: true, user: 'dragon', setupRequired: false, legacyHash: false },
  account: { id, name, enabled: true },
  auth: { ok: true, expires_at: null, expires_text: '2026-12-14', days_left: '28', source: 'jwt-file', account_masked: 'sa***a', has_password: true, auto_relogin: true, relogin_days: 7, relogin_check_text: '剩 7 天时自动重登', error: null },
  keepalive: { enabled: true, mode: 'ticket', state: 'online', refresh_sec: refreshSec, instance_id: 'i-' + id, instance_status: 100, instance_status_text: '运行中', instance_info: {}, last_ticket_at: Date.now(), last_ticket_text: '1 分钟前', cycles: 2, healed: 0, heartbeats: 2, service_status: { ok: true, at: Date.now(), data: { status: 'ok' } }, last_error: null },
  points: { balance: '100', plan: '免费版', updated_at: new Date().toISOString(), error: null },
  power: { restart_plan: { enabled: false, mode: 'daily', time: planTime, weekday: 0 }, restart_plan_text: '无', plan_available: true },
  scheduler: { claim_time: claimTime, claim_jitter_mode: 'daily', claim_random_min: randMin, offset_min: 15, effective_time: '08:20', poll_minutes: 10, next_claim_at: null, next_claim_text: '2026/11/16 08:20:00', last_result: null, last_claim_date: '2026-11-15', claiming: false, catchup_on_start: true },
});

const STATUS = {
  aaa: mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30'),
  bbb: mkStatus('bbb', 'B账号', 600, '07:30', 60, '05:45'),
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(opts = {}) {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://127.0.0.1:8590/',
    beforeParse(win) {
      // 页面里 setInterval 每 3 秒 poll、每 5 秒拉日志：测试中直接停掉，
      // 否则定时器会让测试进程一直不退出（跑到超时被杀）。轮询时机由测试手动调 poll() 控制。
      win.setInterval = () => 0;
      // jsdom 未实现 canvas：统一返回 null（aiBlankFrame 会安全跳过），避免刷 not-implemented 噪音
      try { win.HTMLCanvasElement.prototype.getContext = () => null; } catch (e) {}
      win.fetch = async (url, opt) => {
        const u = String(url);
        if (u.includes('/api/status')) {
          const m = /acct=([^&]+)/.exec(u);
          const id = m ? decodeURIComponent(m[1]) : 'aaa';
          const mine = (opts.status && opts.status[id]) || STATUS[id] || STATUS.aaa;
          return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(mine)), headers: new Map() };
        }
        if (u.includes('/api/accounts/reorder')) {
          const body = JSON.parse((opt && opt.body) || '{}');
          const out = opts.onReorder ? opts.onReorder(body.ids) : { ok: true, accounts: STATUS.aaa.accounts };
          return { ok: true, status: 200, json: async () => out, headers: new Map() };
        }
        if (u.includes('/api/notify')) {
          const base = { mode: 'app', enabled: true, corpId: 'wwabcdef', agentId: 1000002, toUser: '@all', has_secret: true, events: { expire: true, claim: true, claimFail: true } };
          if (u.includes('/test')) return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
          if ((opt && opt.method) === 'POST') {
            const body = JSON.parse((opt && opt.body) || '{}');
            if (opts.onNotifyPatch) opts.onNotifyPatch(body);
            return { ok: true, status: 200, json: async () => ({ ok: true, notify: Object.assign({}, base, body) }), headers: new Map() };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, notify: Object.assign({}, base, opts.notify || {}) }), headers: new Map() };
        }
        return { ok: true, status: 200, json: async () => [], headers: new Map() };
      };
    },
  });
  await wait(200);
  return dom;
}

test('切换账号后四个输入框按新账号重新填充（不再残留上一个账号的值）', async () => {
  const dom = await boot();
  const win = dom.window;
  const $ = (id) => win.document.getElementById(id);

  // 首屏 = A 账号
  assert.equal($('cfg-refresh').value, '30', 'A 的保活间隔（1800s 显示为 30 分钟）');
  assert.equal($('cfg-time').value, '08:05', 'A 的领取基准时间');
  assert.equal($('cfg-rand').value, '30', 'A 的随机范围');
  assert.equal($('pw-plan-time').value, '04:30', 'A 的重启计划时间');

  win.setAcct('bbb');
  await wait(200);
  assert.equal($('cfg-refresh').value, '10', '切到 B 后必须是 B 的 10 分钟');
  assert.equal($('cfg-time').value, '07:30');
  assert.equal($('cfg-rand').value, '60');
  assert.equal($('pw-plan-time').value, '05:45');

  win.setAcct('aaa');
  await wait(200);
  assert.equal($('cfg-refresh').value, '30', '切回 A 再变回来');

  dom.window.close();
});

test('轮询不覆盖用户正在输入的内容', async () => {
  const dom = await boot();
  const win = dom.window;
  const $ = (id) => win.document.getElementById(id);
  $('cfg-refresh').value = '45';        // 模拟用户正在改、还没保存
  await win.poll();                     // 手动跑一轮轮询 + 渲染
  await wait(50);
  assert.equal($('cfg-refresh').value, '45', '轮询不能把输入重置回服务端值');
  dom.window.close();
});

test('容器场景显示容器自身的运行时长', async () => {
  const dom = await boot();
  const $ = (id) => dom.window.document.getElementById(id);
  // uptime_scope=container 时不加「（宿主）」后缀
  assert.equal($('sy-uptime').textContent, '5分12秒');
  dom.window.close();
});

// 积分统计：服务端把 points.stats 塞进来后，面板必须按口径显示，
// 而不是把「本周期累计」当成「今日」。之前这类口径错误最容易糊过去。
test('积分统计区块按 stats 渲染（今日获得 / 今日消耗 / 到期 / 趋势）', async () => {
  const backup = STATUS.aaa.points;
  const trend = [];
  for (let i = 6; i >= 0; i--) trend.push({ date: '2026-11-' + String(10 + i).padStart(2, '0'), used: i === 0 ? 42.11 : 0 });
  STATUS.aaa.points = {
    balance: '8604.53', plan: '免费版', updated_at: new Date().toISOString(), error: null,
    stats: {
      total: 8604.53, added_today: 100, used_today: 42.11,
      used_period: 695.47, added_period: 9300,
      period: { added: 9300, used: 695.47, percent: 7.48, tasks: 14, calls: 30 },
      expiring: [{ date: '2026-11-30', amount: 2304.53, days: 14, names: ['月度积分赠礼'] }],
      expiring_total: 2304.53,
      nearest: { date: '2026-11-30', amount: 2304.53, days: 14 },
      upcoming: [{ date: '2026-11-30', amount: 2304.53, days: 14, names: ['月度积分赠礼'] }],
      expired: [], trend, warn_days: 30, today: '2026-11-16',
    },
    stats_error: null,
  };
  try {
    const dom = await boot();
    const $ = (id) => dom.window.document.getElementById(id);
    assert.equal($('pt-add').textContent, '+100', '今日获得');
    assert.equal($('pt-use').textContent, '-42.11', '今日消耗（不是周期累计 695.47）');
    assert.equal($('pt-exp').textContent, '2304.53 · 11/30', '最近到期（金额 · 日期）');
    assert.equal($('pt-period').textContent, '695.47 / 9300', '本周期已用/发放');
    assert.equal($('pt-spark').children.length, 7, '7 根柱子');
    assert.equal($('pt-spark').children[6].className.indexOf('today') > -1, true, '末位是今天');
    assert.equal($('pt-explist').className, 'explist on', '到期明细可见');
    assert.equal($('pt-explist').children.length, 1);
    // 账号条读的是 accounts 摘要（fixture 里 balance=100），不是 points.stats
    const chip = dom.window.document.querySelector('.chip[data-id="aaa"]');
    assert.ok(/余额 100/.test(chip.title), '账号条悬浮显示余额：' + chip.title);
    dom.window.close();
  } finally {
    STATUS.aaa.points = backup;
  }
});

// stats 缺失（刚部署 / 接口失败）时不能崩，显示占位符
test('stats 缺失时显示占位符而不是抛异常', async () => {
  const dom = await boot();
  const $ = (id) => dom.window.document.getElementById(id);
  assert.equal($('pt-add').textContent, '--');
  assert.equal($('pt-use').textContent, '--');
  assert.equal($('pt-exp').textContent, '--');
  assert.equal($('pt-spark').children.length, 0);
  dom.window.close();
});

// 状态文案：healing 有三种成因，不能一律显示「自愈中」。
// 现场问题：点了「重启云电脑」后，面板僵在「自愈中」直到下一个 1800s 轮次，
// 用户据此以为实例在无限自愈。
test('healing 按成因区分文案：重启中 / 重置中 / 自愈中', async () => {
  const backup = { ...STATUS.aaa.keepalive };
  const $ = (dom) => (id) => dom.window.document.getElementById(id);
  try {
    STATUS.aaa.keepalive = { ...backup, state: 'healing', healing_reason: 'restart', recheck_at: Date.now() + 200000 };
    let d = await boot();
    assert.equal($(d)('ka-state').textContent, '重启中', '重启窗口内应显示「重启中」');
    assert.ok(/自动复查/.test($(d)('ka-state').title), '悬浮需说明何时自动复查：' + $(d)('ka-state').title);
    d.window.close();

    STATUS.aaa.keepalive = { ...backup, state: 'healing', healing_reason: 'rebuild', recheck_at: Date.now() + 320000 };
    d = await boot();
    assert.equal($(d)('ka-state').textContent, '重置中');
    d.window.close();

    STATUS.aaa.keepalive = { ...backup, state: 'healing', healing_reason: 'down', recheck_at: null };
    d = await boot();
    assert.equal($(d)('ka-state').textContent, '自愈中', '真掉线拉起仍是「自愈中」');
    assert.ok(/自动拉起/.test($(d)('ka-state').title));
    d.window.close();

    STATUS.aaa.keepalive = { ...backup, state: 'online' };
    d = await boot();
    assert.equal($(d)('ka-state').textContent, '保活中');
    assert.equal($(d)('ka-state').title, '', '正常状态不该残留悬浮说明');
    d.window.close();
  } finally {
    STATUS.aaa.keepalive = backup;
  }
});

// 卡片必须自报「我是哪个账号的数据」。
// 现场：账号名 7935 与 7935-2 只差一位，两账号余额 6100 / 100 天差地别，
// 用户在两者之间点来点去，很容易把 7935 的 6100 当成 7935-2 的数字，
// 进而以为面板「串号」。
test('保活 / 积分卡片标题标明当前账号名', async () => {
  const d = await boot();
  const win = d.window;
  const $ = (id) => win.document.getElementById(id);
  assert.equal($('pt-acct').textContent, ' · A账号', '首屏是 A 账号');
  assert.equal($('ka-acct').textContent, ' · A账号');
  assert.ok(/账号 A账号/.test($('pt-acct').title), '悬浮给出账号 id：' + $('pt-acct').title);

  win.setAcct('bbb');
  await wait(200);
  assert.equal($('pt-acct').textContent, ' · B账号', '切到 B 后标题跟着变');
  assert.equal($('ka-acct').textContent, ' · B账号');
  d.window.close();
});

// 切号瞬间可能有两个 /api/status 在飞：旧账号那一发如果后到，
// 会把 A 的余额/实例铺到 B 的卡片上 —— 看起来就是「切了账号数字不变/变成别人的」。
test('切号后上一账号的慢响应不得覆盖当前账号', async () => {
  const backup = STATUS.bbb.points;
  STATUS.bbb.points = { ...backup, balance: '200' }; // fixture 里两个账号默认都是 100，这里要让 A/B 能区分
  const d = await boot();
  const win = d.window;
  const $ = (id) => win.document.getElementById(id);
  win.fetch = async (url) => {
    const u = String(url);
    const m = /acct=([^&]+)/.exec(u);
    const id = m ? decodeURIComponent(m[1]) : 'aaa';
    if (u.includes('/api/status') && id === 'aaa') await wait(150); // A 的响应慢
    if (u.includes('/api/status')) return { ok: true, status: 200, json: async () => STATUS[id] || STATUS.aaa, headers: new Map() };
    return { ok: true, status: 200, json: async () => [], headers: new Map() };
  };
  const slow = win.poll(); // 这一发问的是 A
  win.setAcct('bbb');      // 立刻切到 B，会再发一发
  await wait(80);          // B 的响应先到
  await slow;              // A 的慢响应最后到
  await wait(80);
  assert.equal($('pt-balance').textContent, '200 积分', '积分必须停在 B 的 200');
  assert.equal($('pt-acct').textContent, ' · B账号', '标题也必须还是 B');
  assert.equal($('cfg-refresh').value, '10', '输入框同样是 B 的配置');
  d.window.close();
  STATUS.bbb.points = backup;
});

// 顶部概览条：四格从状态聚合，缺字段时降级为占位符而不是抛异常中断整页渲染
test('顶部概览条显示在线数 / 积分 / 下次领取 / 平台服务', async () => {
  const d = await boot();
  const el = (id) => d.window.document.getElementById(id);
  assert.equal(el('ov-online').textContent, '2/2', '两个账号都在线');
  assert.equal(el('ov-points').textContent, '100');
  assert.equal(el('ov-next').textContent, '08:20', '只取「时:分」，不能截成 20:00 这种「分:秒」');
  assert.equal(el('ov-health').textContent, '正常');
  assert.ok(/var\(--ok\)/.test(el('ov-health').style.color), '正常时染绿');
  d.window.close();
});

test('顶部概览条在字段缺失时显示占位符', async () => {
  const backup = STATUS.aaa.points;
  try {
    STATUS.aaa.points = {};
    const d = await boot();
    const el = (id) => d.window.document.getElementById(id);
    assert.equal(el('ov-points').textContent, '--');
    d.window.close();
  } finally {
    STATUS.aaa.points = backup;
  }
});

// 页头版本号：镜像构建时显示「版本 · 构建日期 · 提交号」，源码直跑显示「源码运行」
test('页头显示版本号与更新日期', async () => {
  const d = await boot();
  const el = d.window.document.getElementById('ver');
  assert.equal(el.textContent, 'v2.2.7 · 2026-11-16 13:20', '页头不放提交号');
  assert.ok(/镜像构建于 2026-11-16 13:20/.test(el.title), '悬浮应说明构建时间：' + el.title);
  d.window.close();
});

test('无构建信息时如实显示「源码运行」而不是空日期', async () => {
  const backup = {};
  try {
    for (const k of Object.keys(STATUS)) {
      if (STATUS[k] && STATUS[k].version) {
        backup[k] = STATUS[k].version;
        STATUS[k].version = { version: '2.2.7', built_at: null, revision: null, node: 'v22.22.2' };
      }
    }
    const d = await boot();
    const el = d.window.document.getElementById('ver');
    assert.equal(el.textContent, 'v2.2.7 · 源码运行');
    d.window.close();
  } finally {
    for (const k of Object.keys(backup)) STATUS[k].version = backup[k];
  }
});

// 保活失败时面板必须说清楚原因。
// 现场：新账号在平台上还没有云电脑，/instance/list 返回空数组，
// 面板只显示「异常」+「--」，用户无法判断是账号问题还是面板问题。
test('保活异常时显示失败原因，无实例时文案为「无实例」', async () => {
  const backup = { ...STATUS.aaa.keepalive };
  try {
    STATUS.aaa.keepalive = {
      ...backup, state: 'error', instance_id: null, instance_status_text: null,
      keepalive_error: '账号名下没有实例',
    };
    const dom = await boot();
    const d = dom.window.document;
    assert.equal(d.getElementById('ka-uptime').textContent, '无实例');
    assert.equal(d.getElementById('ka-err').style.display, '');
    assert.ok(/账号名下没有实例/.test(d.getElementById('ka-err').textContent), d.getElementById('ka-err').textContent);
    assert.ok(/账号名下没有实例/.test(d.getElementById('ka-state').title), d.getElementById('ka-state').title);
    dom.window.close();

    // 恢复正常后必须把旧错误清掉，否则红字一直挂着
    STATUS.aaa.keepalive = { ...backup, state: 'online', instance_id: 'ins-1', instance_status_text: '运行中' };
    const dom2 = await boot();
    const d2 = dom2.window.document;
    assert.equal(d2.getElementById('ka-err').style.display, 'none');
    assert.equal(d2.getElementById('ka-uptime').textContent, '运行中');
    assert.equal(d2.getElementById('ka-state').title, '');
    dom2.window.close();
  } finally {
    STATUS.aaa.keepalive = backup;
  }
});

test('账号数到上限时点「+ 添加账号」直接提示，不再发创建请求', async () => {
  const dom = await boot();
  const w = dom.window;
  const $x = (id) => w.document.getElementById(id);
  let posted = 0;
  w.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/status')) {
      // 上限压到当前账号数（2），模拟「已经加满」
      return { ok: true, status: 200, json: async () => ({ ...STATUS.aaa, max_accounts: 2 }), headers: new Map() };
    }
    posted += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
  };
  await w.poll();
  let prompted = false;
  w.prompt = () => { prompted = true; return '新账号'; };
  await $x('acct-add').onclick();
  await wait(60);
  assert.equal(prompted, false, '到上限后不该再弹输入框');
  assert.equal(posted, 0, '不该向 /api/accounts 发请求');
  assert.match($x('toast').textContent, /已达上限 2/, $x('toast').textContent);
  dom.window.close();
});

test('保活间隔按分钟输入，保存时换算成秒发给后端', async () => {
  const dom = await boot();
  const w = dom.window;
  const $x = (id) => w.document.getElementById(id);
  let sent = null;
  w.fetch = async (url, opt) => {
    const u = String(url);
    if (u.includes('/api/status')) return { ok: true, status: 200, json: async () => STATUS.aaa, headers: new Map() };
    if (u.includes('/api/config')) {
      sent = JSON.parse((opt && opt.body) || '{}');
      return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
    }
    return { ok: true, status: 200, json: async () => ({}), headers: new Map() };
  };
  await w.poll();

  // 单位错了会直接把「45 分钟」写成 45 秒，请求量放大 60 倍，必须锁死
  $x('cfg-refresh').value = '45';
  await $x('ka-refresh-save').onclick();
  await wait(60);
  assert.equal(sent && sent.keepalive && sent.keepalive.refreshSec, 2700, '45 分钟必须换算成 2700 秒');

  // 下限 1 分钟：填 0 不发请求，只提示
  sent = null;
  $x('cfg-refresh').value = '0';
  await $x('ka-refresh-save').onclick();
  await wait(60);
  assert.equal(sent, null, '低于 1 分钟不该发请求');
  assert.match($x('toast').textContent, /不能小于 1 分钟/, $x('toast').textContent);
  dom.window.close();
});

// 卡片「下次自动领取」曾经直接贴 toLocaleString 全文（2026/11/25 08:10:00），
// 在手机上占掉整行还难读；概览那格则曾把它 slice(-5) 成「10:00」（分:秒）。
// 两边现在都从 next_claim_at 推北京时间，这里守住「明天 HH:MM」这种紧凑写法。
test('卡片与概览的下次领取都用紧凑北京时间，不受时区影响', async () => {
  const backup = STATUS.aaa.scheduler;
  const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
  const tomorrow0810 = Date.UTC(
    bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() + 1, 8, 10
  ) - 8 * 3600 * 1000;
  STATUS.aaa.scheduler = {
    ...backup,
    next_claim_at: new Date(tomorrow0810).toISOString(),
    next_claim_hhmm: '08:10',
    next_claim_text: '2026/11/25 08:10:00',
  };
  const dom = await boot();
  const el = (id) => dom.window.document.getElementById(id);
  assert.equal(el('pt-next').textContent, '明天 08:10', '卡片要写「明天 08:10」');
  assert.equal(el('ov-next').textContent, '08:10', '概览只写时:分，不能是分:秒');
  dom.window.close();
  STATUS.aaa.scheduler = backup;
});

// 分区：部署机状态 / 账号登录 / 面板安全 / 通知推送 必须都在「设置」里，
// 概览只留账号级的三张卡 + 日志。之前八张卡一路平铺，找当前账号的积分
// 要跨过四张和账号无关的卡，多账号对比时尤其乱。
test('概览只放账号卡，四项全局配置收在设置视图', async () => {
  const dom = await boot();
  const doc = dom.window.document;
  const dash = doc.getElementById('view-dash');
  const set = doc.getElementById('view-set');
  assert.ok(dash && set, '两个视图容器都要在');
  assert.equal(dash.querySelectorAll('.card').length, 3, '概览 = 保活 / 积分 / 电源 三张');
  assert.ok(dash.querySelector('#logs'), '日志跟账号数据一起留在概览');
  assert.equal(set.querySelectorAll('.card').length, 5, '设置 = 登录 / 面板 / 通知 / 部署机 / AI 页面内嵌');
  ['lg-pill', 'pn-pill', 'nt-pill', 'sy-scope', 'ai-embed-pill'].forEach((id) => {
    assert.ok(set.contains(doc.getElementById(id)), id + ' 应在设置视图内');
  });
  assert.equal(set.hidden, true, '默认停在概览');
  // 该配的都配好了（已登录 + 面板有密码 + 没开通知）→ 不打扰
  assert.equal(doc.getElementById('set-dot').hidden, true, '无待办时设置 Tab 不显示黄点');
  dom.window.close();
});

test('切到设置后账号登录卡标出当前账号，选择会记住', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  doc.getElementById('tab-set').click();
  assert.equal(doc.getElementById('view-set').hidden, false);
  assert.equal(doc.getElementById('view-dash').hidden, true);
  assert.equal(doc.getElementById('tab-set').className, 'tab on');
  assert.equal(win.localStorage.getItem('ta-view'), 'set', 'Tab 选择要落本地');
  assert.equal(doc.getElementById('lg-acct').textContent, ' · A账号', '登录卡要标明属于哪个账号');
  doc.getElementById('tab-dash').click();
  assert.equal(doc.getElementById('view-dash').hidden, false);
  assert.equal(doc.getElementById('view-set').hidden, true);
  dom.window.close();
});

test('当前账号未登录时，设置 Tab 亮黄点提示去登录', async () => {
  const backup = STATUS.aaa.auth;
  STATUS.aaa.auth = { ...backup, ok: false, error: '登录态已过期' };
  try {
    const dom = await boot();
    const doc = dom.window.document;
    assert.equal(doc.getElementById('set-dot').hidden, false, '未登录要有提示');
    assert.ok(/未登录/.test(doc.getElementById('tab-set').title), '悬浮说明原因：' + doc.getElementById('tab-set').title);
    dom.window.close();
  } finally {
    STATUS.aaa.auth = backup;
  }
});

// 图标语言统一：原来顶栏是字符 ✦、标题/概览用系统 emoji（👥🎁⏰📡🔌…），
// 不同系统渲染不一致、风格跳脱。现在顶栏用真实 logo、功能图标走线性 SVG symbol。
test('顶栏 logo 用真实 favicon，功能图标统一为线性 SVG', () => {
  const doc = new JSDOM(html).window.document;
  const logo = doc.querySelector('.appbar .logo img');
  assert.ok(logo, '顶栏应有 img logo');
  assert.equal(logo.getAttribute('src'), '/favicon.svg', 'logo 指向真实矢量图标');
  assert.ok(!/\u2726/.test(doc.querySelector('.appbar .logo').textContent), '不再是 ✦ 占位符');
  // 图标 symbol 定义齐全
  const ids = Array.from(doc.querySelectorAll('symbol')).map((s) => s.id);
  for (const want of ['i-users', 'i-gift', 'i-clock', 'i-signal', 'i-activity', 'i-bolt',
                      'i-key', 'i-lock', 'i-bell', 'i-server', 'i-doc']) {
    assert.ok(ids.includes(want), '缺图标 symbol：' + want);
  }
  // 卡片标题 + 概览的图标都走 <use>，没有残留 emoji
  const uses = doc.querySelectorAll('.ico .ic use, .sico .ic use');
  assert.ok(uses.length >= 12, '应有 12 处线性图标引用，实得 ' + uses.length);
  for (const u of uses) {
    assert.ok(/^#i-/.test(u.getAttribute('href')), '图标引用应指向 symbol：' + u.getAttribute('href'));
  }
  const functionalEmoji = /[\u{1F50C}\u{1F381}\u{23F0}\u{1F4E1}\u{26A1}\u{1F511}\u{1F512}\u{1F514}\u{1F5A5}\u{1F4DC}]/u;
  assert.ok(!functionalEmoji.test(doc.querySelector('#view-dash').textContent +
    doc.querySelector('#view-set').textContent), '卡片标题不应残留功能 emoji');
});

// 7 天消耗图必须能"读懂"：原来只有一排色块，没有标题/单位/时间轴，
// 用户分不清是获得还是消耗、哪根是今天。补上标题合计 + 周几刻度（今天标今）。
test('积分 7 日消耗图带标题、合计与周几刻度', () => {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = async () => ({ ok: true, status: 200, json: async () => [], headers: new Map() });
      win.HTMLCanvasElement.prototype.getContext = () => null;
    },
  });
  const doc = dom.window.document;
  const cap = doc.querySelector('.spark-cap');
  assert.ok(cap, '柱状图应有标题行');
  assert.ok(/近 7 日消耗/.test(cap.textContent) && /分/.test(cap.textContent), '标题要说明含义与单位');
  assert.ok(doc.getElementById('pt-trend-sum'), '应有合计元素');
  assert.ok(doc.getElementById('pt-spark-axis'), '应有周几刻度容器');
  // 直接调渲染函数验证刻度内容（jsdom 里图标 SVG 不影响这里）
  dom.window.renderSpark([
    { date: '2026-11-19', used: 10 }, { date: '2026-11-20', used: 0 },
    { date: '2026-11-21', used: 5 },  { date: '2026-11-22', used: 8 },
    { date: '2026-11-23', used: 3 },  { date: '2026-11-24', used: 7 },
    { date: '2026-11-25', used: 12 },
  ]);
  const ticks = Array.from(doc.querySelectorAll('#pt-spark-axis span')).map((s) => s.textContent);
  assert.equal(ticks.length, 7, '7 个刻度');
  assert.equal(ticks[6], '今', '最后一根标今');
  assert.equal(ticks[0], '四', '11-19 是周四');
  assert.ok(/合计/.test(doc.getElementById('pt-trend-sum').textContent), '合计已填充');
  assert.ok(doc.querySelector('#pt-spark .today'), '今天那根柱子高亮');
  dom.window.close();
});

// 账号排序：管理弹窗按住手柄拖到目标位置，松手提交「全集 id 排列」。
// jsdom 没有布局，给每行塞一个假 rect，再用 pointer 事件走真实的拖拽路径。
function fakeRects(rows, height = 40) {
  rows.forEach((r, i) => {
    r.getBoundingClientRect = () => ({ top: i * height, bottom: (i + 1) * height,
      height, left: 0, right: 0, width: 0 });
  });
}
function dragRow(win, handle, fromY, toY) {
  const ev = (type, y) => new win.MouseEvent(type, { bubbles: true, cancelable: true,
    button: 0, clientX: 0, clientY: y });
  handle.dispatchEvent(ev('pointerdown', fromY));
  win.dispatchEvent(ev('pointermove', toY));
  return () => win.dispatchEvent(ev('pointerup', toY));
}

test('账号管理：鼠标拖到目标位置重排，芯片顺序同步，选中账号不随位置漂移', async () => {
  const calls = [];
  const dom = await boot({ onReorder: (ids) => {
    calls.push(ids.slice());
    return { ok: true, accounts: ids.map((id) => STATUS.aaa.accounts.find((a) => a.id === id)) };
  } });
  const { window: win } = dom;
  const doc = win.document;

  assert.ok(doc.getElementById('i-grip'), '拖拽手柄 SVG symbol 要存在');

  doc.getElementById('acct-manage').click();
  const rows = () => Array.from(doc.querySelectorAll('#acct-list .amrow[data-id]'));
  assert.equal(rows().length, 2);
  assert.deepEqual(rows().map((r) => r.querySelector('.ord').textContent), ['1', '2']);
  assert.equal(rows()[0].querySelectorAll('.achandle').length, 1, '每行都有拖拽手柄');
  assert.equal(doc.querySelectorAll('#acct-list [data-act="up"],#acct-list [data-act="down"]').length, 0, '不再用上移/下移按钮');

  // 把 A 拖到 B 的下半部分：提交顺序 [B, A]
  fakeRects(rows());
  const dropA = dragRow(win, rows()[0].querySelector('.achandle'), 10, 60);
  assert.ok(rows()[0].classList.contains('dragging'), '拖动中的行有视觉反馈');
  assert.ok(rows()[1].classList.contains('drop-after'), '目标行下方有落点提示线');
  dropA();
  await wait(80);
  assert.deepEqual(calls[0], ['bbb', 'aaa'], '松手提交完整 id 排列');
  const chipIds = () => Array.from(doc.querySelectorAll('#acct-chips .chip')).map((c) => c.dataset.id);
  assert.deepEqual(chipIds(), ['bbb', 'aaa'], '顶部芯片立刻按新顺序重画');
  assert.equal(doc.querySelector('#acct-chips .chip.on').dataset.id, 'aaa', '选中账号按 id 保持');
  assert.ok(rows()[0].querySelector('.nm').textContent.includes('B账号'), '管理列表顺序同步');
  assert.equal(doc.body.classList.contains('acct-drag'), false, '松手后拖拽状态清理');

  // 键盘可达：焦点在手柄上按 ArrowDown，把 B 挪回末位
  rows()[0].querySelector('.achandle').dispatchEvent(
    new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await wait(80);
  assert.deepEqual(calls[1], ['aaa', 'bbb'], '键盘也能调整顺序');
  assert.deepEqual(chipIds(), ['aaa', 'bbb']);
  dom.window.close();
});

test('账号排序：后端拒绝时保留原顺序并提示', async () => {
  const dom = await boot({ onReorder: () => ({ ok: false, error: '排序列表含未知或重复的账号' }) });
  const { window: win } = dom;
  const doc = win.document;
  doc.getElementById('acct-manage').click();
  const rows = () => Array.from(doc.querySelectorAll('#acct-list .amrow[data-id]'));
  fakeRects(rows());
  dragRow(win, rows()[1].querySelector('.achandle'), 60, 10)(); // B 拖到 A 之前
  await wait(80);
  assert.deepEqual(Array.from(doc.querySelectorAll('#acct-chips .chip')).map((c) => c.dataset.id), ['aaa', 'bbb'], '失败不能改顺序');
  assert.ok(/排序列表/.test(doc.getElementById('toast').textContent), '要显示后端错误');
  dom.window.close();
});

test('操作习惯：芯片可键盘切换，弹窗支持 Esc / 点遮罩关闭，错误提示停留更久', async () => {
  const dom = await boot();
  const { window: win } = dom;
  const doc = win.document;
  const chips = () => Array.from(doc.querySelectorAll('#acct-chips .chip'));

  assert.equal(chips()[1].getAttribute('role'), 'tab');
  assert.equal(chips()[1].getAttribute('tabindex'), '0', '芯片可被 Tab 聚焦');
  chips()[1].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(200);
  assert.ok(chips()[1].classList.contains('on'), '回车能切换账号');

  doc.getElementById('acct-manage').click();
  assert.equal(doc.getElementById('acct-modal').classList.contains('on'), true);
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(doc.getElementById('acct-modal').classList.contains('on'), false, 'Esc 关闭弹窗');

  doc.getElementById('acct-manage').click();
  doc.getElementById('acct-modal').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(doc.getElementById('acct-modal').classList.contains('on'), false, '点遮罩关闭弹窗');

  const delays = [];
  const realTimeout = win.setTimeout;
  win.setTimeout = (fn, ms) => { delays.push(ms); return 0; };
  win.toast('出错了', false);
  win.toast('好了', true);
  win.setTimeout = realTimeout;
  assert.deepEqual(delays, [4200, 2600], '错误提示比成功提示停留久');
  dom.window.close();
});

// 通知里的三项积分开关：服务端状态要回填到复选框；保存时把三个值一起提交；
// 老配置没有 events 节时三个都按「开」回填，不能因为升级就静默关掉提醒。
test('通知设置：积分三项开关可独立回填与提交', async () => {
  const patches = [];
  const dom = await boot({
    notify: { events: { expire: false, claim: true, claimFail: false } },
    onNotifyPatch: (p) => patches.push(p),
  });
  const doc = dom.window.document;
  const get = (id) => doc.getElementById(id);
  await wait(120);

  assert.equal(get('nt-ev-expire').checked, false, '过期提醒回填为关');
  assert.equal(get('nt-ev-claim').checked, true, '领取成功回填为开');
  assert.equal(get('nt-ev-fail').checked, false, '领取异常回填为关');

  get('nt-ev-expire').checked = true;
  get('nt-ev-fail').checked = true;
  get('nt-save').click();
  await wait(200);
  assert.equal(patches.length, 1, '只提交一次');
  assert.deepEqual(patches[0].events, { expire: true, claim: true, claimFail: true }, '三个开关要一起提交');
  dom.window.close();

  const legacy = await boot({ notify: { events: undefined } });
  await wait(120);
  const lg = legacy.window.document;
  assert.equal(lg.getElementById('nt-ev-expire').checked, true, '老配置默认开');
  assert.equal(lg.getElementById('nt-ev-claim').checked, true);
  assert.equal(lg.getElementById('nt-ev-fail').checked, true);
  legacy.window.close();
});

// 账号名由用户输入，服务端只去控制字符；属性上下文不能共用只转义 < > & 的 esc()
test('账号名含引号不会从 aria-label 逃逸（存储型 XSS 回归）', async () => {
  const original = STATUS.aaa.accounts[0].name;
  STATUS.aaa.accounts[0].name = 'A" onmouseover="alert(1)';
  try {
    const dom = await boot();
    const doc = dom.window.document;
    doc.getElementById('acct-manage').click();
    const handle = doc.querySelector('#acct-list .achandle');
    assert.equal(handle.getAttribute('onmouseover'), null, '不能生成事件处理器属性');
    assert.equal(handle.getAttribute('aria-label'), '拖动排序：A" onmouseover="alert(1)');
    dom.window.close();
  } finally {
    STATUS.aaa.accounts[0].name = original;
  }
});

test('立即领取网络失败后按钮恢复可用并给出提示', async () => {
  const dom = await boot();
  const win = dom.window;
  win.fetch = async () => { throw new Error('offline'); };
  const btn = win.document.getElementById('pt-claim');
  btn.click();
  await wait(100);
  assert.equal(btn.disabled, false, '网络失败不能让按钮永久禁用');
  assert.ok(/领取失败/.test(win.document.getElementById('toast').textContent));
  dom.window.close();
});

test('排序请求断网时提示失败且保持原顺序', async () => {
  const dom = await boot();
  const win = dom.window;
  const doc = win.document;
  const orig = win.fetch;
  win.fetch = async (u, o) => {
    if (String(u).includes('/api/accounts/reorder')) throw new Error('断网');
    return orig(u, o);
  };
  doc.getElementById('acct-manage').click();
  doc.querySelector('#acct-list .achandle').dispatchEvent(
    new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await wait(100);
  assert.ok(/排序失败/.test(doc.getElementById('toast').textContent), '断网也要有提示');
  assert.deepEqual(Array.from(doc.querySelectorAll('#acct-chips .chip')).map((c) => c.dataset.id), ['aaa', 'bbb']);
  dom.window.close();
});

test('「刷新状态」有客户端冷却：连点只发一次，失败立即解冻', async () => {
  const dom = await boot();
  const win = dom.window;
  const doc = win.document;
  let calls = 0;
  let failNext = false;
  win.fetch = async (u, o) => {
    const s = String(u);
    if (s.includes('/api/points/refresh')) {
      calls++;
      return failNext
        ? { ok: false, status: 429, json: async () => ({ ok: false, error: '刷新过于频繁，请 1 分钟后再试' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true, balance: '120' }) };
    }
    if (s.includes('/api/status')) {
      const m = /acct=([^&]+)/.exec(s);
      const id = m ? decodeURIComponent(m[1]) : 'aaa';
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(STATUS[id] || STATUS.aaa)) };
    }
    if (s.includes('/api/logs')) return { ok: true, status: 200, json: async () => [] };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const btn = doc.getElementById('pt-refresh');
  btn.click();
  await wait(80);
  assert.equal(calls, 1, '第一次点击应发一次请求');
  assert.equal(btn.disabled, true, '冷却期内按钮应禁用，避免连点');
  assert.match(btn.textContent, /刷新状态（\d+s）/, '按钮要显示剩余秒数');
  btn.click();
  await wait(40);
  assert.equal(calls, 1, '禁用状态下的点击不能再发请求');

  // 服务端冷却按账号记账：切到另一个账号后按钮必须立刻可用
  doc.querySelector('#acct-chips .chip[data-id="bbb"]').click();
  await wait(80);
  assert.equal(btn.disabled, false, '切号后应重置客户端冷却');
  assert.equal(btn.textContent, '刷新状态');

  // 冷却结束后允许再点；失败不该让用户干等 60 秒
  win.eval('ptRefreshUntil = 0; ptRefreshPaint();');
  failNext = true;
  btn.click();
  await wait(80);
  assert.equal(calls, 2);
  assert.equal(btn.disabled, false, '失败后立即恢复可点');
  dom.window.close();
});

test('到期明细缓存 key 包含 warn_days（切号后红色预警不残留）', async () => {
  const ba = STATUS.aaa.points, bb = STATUS.bbb.points;
  const mk = (warn) => ({
    balance: '100', plan: '免费版', updated_at: new Date().toISOString(), error: null,
    stats: {
      total: 100, added_today: 0, used_today: 0, used_period: 0, added_period: 0,
      period: { added: 0, used: 0, percent: 0, tasks: 0, calls: 0 },
      expiring: [{ date: '2026-11-30', amount: 100, days: 2, names: ['x'] }],
      expiring_total: 100, nearest: null,
      upcoming: [{ date: '2026-11-30', amount: 100, days: 2, names: ['x'] }],
      expired: [], trend: [], warn_days: warn, today: '2026-11-16',
    }, stats_error: null,
  });
  STATUS.aaa.points = mk(30); // 2 天内到期 → 标红
  STATUS.bbb.points = mk(1);  // 同样 2 天，但预警窗口 1 天 → 不该标红
  try {
    const dom = await boot();
    const w = dom.window;
    w.eval('setAcct("aaa")');
    await wait(60);
    assert.ok(w.document.querySelector('#pt-explist .ex.hot'), 'A 应标红');
    w.eval('setAcct("bbb")');
    await wait(60);
    assert.equal(w.document.querySelector('#pt-explist .ex.hot'), null, 'B 不该继承 A 的红色预警');
    w.close();
  } finally {
    STATUS.aaa.points = ba;
    STATUS.bbb.points = bb;
  }
});

test('删除当前账号后日志与刷新冷却复位', async () => {
  const dom = await boot();
  const w = dom.window;
  const doc = w.document;
  w.eval('setAcct("aaa")');
  await wait(60);
  w.eval('ptRefreshArm(60000)');
  const logs = doc.getElementById('logs');
  logs.innerHTML = '<div class="logline">AAA-ONLY-LOG</div>';
  w.eval('LOG_LAST="2026-11-28 00:00:00|1"');
  const orig = w.fetch;
  w.fetch = async (u, o) => {
    if (String(u).includes('/api/accounts/aaa/delete')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (String(u).includes('/api/status')) {
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(STATUS.bbb)) };
    }
    return orig(u, o);
  };
  w.eval('acctManageAction("delete","aaa")');
  await wait(20);
  doc.getElementById('cf-yes').click();
  await wait(120);
  assert.equal(w.eval('ACCT'), 'bbb', '当前账号被删后应切到服务端回落的新账号');
  assert.ok(!logs.innerHTML.includes('AAA-ONLY-LOG'), '旧账号日志应清空');
  assert.equal(w.eval('LOG_LAST'), '', '日志游标应复位');
  assert.equal(doc.getElementById('pt-refresh').disabled, false, '刷新冷却应复位');
  w.close();
});

test('登录类 POST 带 15 秒超时信号（不会永久禁用按钮）', async () => {
  const dom = await boot();
  const w = dom.window;
  let signal = 'missing';
  w.fetch = async (u, o) => {
    if (String(u).includes('/api/auth/login')) {
      signal = o && o.signal ? 'set' : 'missing';
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  w.document.getElementById('lg-user').value = '13800000000';
  w.document.getElementById('lg-pass').value = 'pw';
  w.document.getElementById('lg-login').click();
  await wait(60);
  assert.equal(signal, 'set', '登录请求必须带 AbortSignal');
  assert.equal(w.document.getElementById('lg-login').disabled, false, '请求完成后按钮应恢复');
  w.close();
});

// 账号芯片的状态点：必须反映「能不能用」，不能只看登录态。
// 事故背景：账号被平台封禁（保活 state=error）时 JWT 仍然有效，芯片一直是绿点，
// 右侧卡片却同时挂「异常」徽章，两侧口径打架。
test('账号芯片状态点：保活异常时不能还是绿点', async () => {
  const st = mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30');
  st.accounts[0] = Object.assign({}, st.accounts[0], {
    keepalive_state: 'error', keepalive_enabled: true, keepalive_error: '用户被封禁',
  });
  const dom = await boot({ status: { aaa: st } });
  const doc = dom.window.document;
  const chip = doc.querySelector('#acct-chips .chip.on');
  const dot = chip.querySelector('.st');
  assert.ok(dot.classList.contains('err'), '保活失败必须显示红点');
  assert.equal(dot.classList.contains('ok'), false, '不能同时带 ok');
  assert.match(chip.getAttribute('title') || '', /保活异常：用户被封禁/, '悬浮提示要给出失败原因');
  dom.window.close();
});

test('账号芯片状态点：登录有效且保活正常为绿，登录失效为红', async () => {
  const ok = mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30');
  let dom = await boot({ status: { aaa: ok } });
  let dot = dom.window.document.querySelector('#acct-chips .chip.on .st');
  assert.ok(dot.classList.contains('ok'), '正常账号仍是绿点');
  dom.window.close();

  const bad = mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30');
  bad.accounts[0] = Object.assign({}, bad.accounts[0], { auth_ok: false });
  dom = await boot({ status: { aaa: bad } });
  const doc = dom.window.document;
  dot = doc.querySelector('#acct-chips .chip.on .st');
  assert.ok(dot.classList.contains('err'), '登录失效显示红点');
  assert.match(doc.querySelector('#acct-chips .chip.on').getAttribute('title') || '', /登录已失效/);
  dom.window.close();
});

test('账号芯片状态点：用户主动关掉保活、启动中/自愈中不误报为故障', async () => {
  const off = mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30');
  off.accounts[0] = Object.assign({}, off.accounts[0], { keepalive_state: 'off', keepalive_enabled: false });
  let dom = await boot({ status: { aaa: off } });
  let dot = dom.window.document.querySelector('#acct-chips .chip.on .st');
  assert.ok(dot.classList.contains('ok'), '主动关闭保活不该标红');
  dom.window.close();

  const healing = mkStatus('aaa', 'A账号', 1800, '08:05', 30, '04:30');
  healing.accounts[0] = Object.assign({}, healing.accounts[0], { keepalive_state: 'healing', keepalive_enabled: true });
  dom = await boot({ status: { aaa: healing } });
  dot = dom.window.document.querySelector('#acct-chips .chip.on .st');
  assert.ok(dot.classList.contains('warn'), '自愈中用黄点区分');
  dom.window.close();
});

// 多渠道通知：切换推送方式只显示对应配置区；保存时按当前渠道提交字段，
// 已保存的密钥留空不提交（由后端的「空串=保持原值」兜底）。
test('通知设置：多渠道切换面板与按渠道提交字段', async () => {
  const patches = [];
  const dom = await boot({ onNotifyPatch: (p) => patches.push(p) });
  const doc = dom.window.document;
  const get = (id) => doc.getElementById(id);
  await wait(120);

  assert.equal(get('nt-app').style.display, '', '默认 app 显示企微应用区');
  assert.equal(get('nt-bark').style.display, 'none');

  get('nt-mode').value = 'bark';
  get('nt-mode').dispatchEvent(new dom.window.Event('change'));
  assert.equal(get('nt-bark').style.display, '', '切到 Bark 显示 Bark 区');
  assert.equal(get('nt-app').style.display, 'none', '企微应用区隐藏');
  assert.equal(get('nt-telegram').style.display, 'none');

  get('nt-bark-url').value = 'https://api.day.app';
  get('nt-bark-key').value = 'DEVKEY';
  get('nt-save').click();
  await wait(200);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].mode, 'bark');
  assert.equal(patches[0].barkKey, 'DEVKEY');
  assert.equal(patches[0].barkUrl, 'https://api.day.app');
  assert.equal(patches[0].corpSecret, undefined, '不应带上企微字段');

  get('nt-mode').value = 'telegram';
  get('nt-mode').dispatchEvent(new dom.window.Event('change'));
  assert.equal(get('nt-telegram').style.display, '');
  assert.equal(get('nt-bark').style.display, 'none');
  dom.window.close();
});

test('通知设置：多渠道密钥只回填占位提示、留空保存不覆盖已存值', async () => {
  const patches = [];
  const dom = await boot({
    notify: { mode: 'telegram', enabled: true, has_telegram_token: true, telegramChatId: '12345' },
    onNotifyPatch: (p) => patches.push(p),
  });
  const doc = dom.window.document;
  const get = (id) => doc.getElementById(id);
  await wait(150);

  assert.equal(get('nt-mode').value, 'telegram');
  assert.equal(get('nt-telegram').style.display, '');
  assert.equal(get('nt-telegram-token').value, '', 'Token 不回显明文');
  assert.match(get('nt-telegram-token').placeholder, /已保存/);
  assert.equal(get('nt-telegram-chat').value, '12345', '非密钥字段正常回填');
  assert.match(get('nt-pill').textContent, /Telegram/);

  get('nt-save').click();
  await wait(200);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].mode, 'telegram');
  assert.equal(patches[0].telegramToken, undefined, '留空不能提交空串覆盖已存 Token');
  assert.equal(patches[0].telegramChatId, '12345');
  dom.window.close();
});

// 多渠道通知后设置页黄点回归：切到新渠道时旧企微字段仍留在配置里，
// 不能拿旧字段判断新渠道完整性；残缺的新渠道配置必须提示。
test('设置黄点：新渠道配好不因旧企微字段残留误报，残缺时才提示', async () => {
  // 场景1：曾配过企微应用（corpId/has_secret 保留），现已切到 Telegram 且完整配置
  let dom = await boot({
    notify: {
      mode: 'telegram', enabled: true, has_telegram_token: true, telegramChatId: '12345',
      corpId: 'wwabcdef', has_secret: true, has_webhook: false,
      events: { expire: true, claim: true, claimFail: true },
    },
  });
  let doc = dom.window.document;
  await wait(120);
  assert.equal(doc.getElementById('set-dot').hidden, true, 'Telegram 已配好，不应亮黄点');
  dom.window.close();

  // 场景2：Bark 启用但缺 Key，且旧企微 webhook 字段仍残留（残缺），必须亮黄点
  dom = await boot({
    notify: {
      mode: 'bark', enabled: true, has_bark_key: false, has_webhook: true,
      corpId: '', has_secret: false, events: { expire: true, claim: true, claimFail: true },
    },
  });
  doc = dom.window.document;
  await wait(120);
  assert.equal(doc.getElementById('set-dot').hidden, false, 'Bark 缺 Key 应亮黄点');
  assert.match(doc.getElementById('tab-set').title, /通知配置不完整/);
  dom.window.close();

  // 场景3：Bark 配好 → 不提示
  dom = await boot({
    notify: {
      mode: 'bark', enabled: true, has_bark_key: true, has_webhook: false,
      corpId: '', has_secret: false, events: { expire: true, claim: true, claimFail: true },
    },
  });
  doc = dom.window.document;
  await wait(120);
  assert.equal(doc.getElementById('set-dot').hidden, true, 'Bark 已配好，不应亮黄点');
  dom.window.close();
});

// 页脚项目地址：左下角页脚应指向公开仓库，且新窗口打开时带 noopener/noreferrer。
test('页脚项目地址：链接指向公开仓库并安全地新窗口打开', async () => {
  const dom = await boot({});
  const doc = dom.window.document;
  const foot = doc.querySelector('.wrap > .projfoot');
  assert.ok(foot, '应存在项目地址页脚');
  const link = foot.querySelector('a');
  assert.ok(link, '页脚应包含项目地址链接');
  assert.equal(link.getAttribute('href'), 'https://github.com/dragonff/teleagent-ctyun');
  assert.equal(link.getAttribute('target'), '_blank');
  const rel = link.getAttribute('rel') || '';
  assert.match(rel, /noopener/);
  assert.match(rel, /noreferrer/);
  dom.window.close();
});

// AI 页面弹窗：点「AI 页面」按钮打开弹窗并启动会话、渲染实时画面；关闭弹窗会断开（省资源）
test('AI 页面弹窗：点按钮打开弹窗启动会话、渲染画面并转发输入，关闭弹窗会断开', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  // jsdom 默认 document.hidden=true（visibilityState=prerender）；真实可见浏览器是 false
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  const calls = [];
  let frameN = 0;
  win.URL.createObjectURL = () => 'blob:mock-frame';
  win.URL.revokeObjectURL = () => {};
  win.fetch = async (url, opt) => {
    const u = String(url);
    const method = (opt && opt.method) || 'GET';
    calls.push(method + ' ' + u);
    if (u.includes('/api/aiview/start')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: true, acct: 'aaa' }), headers: new Map() };
    }
    if (u.includes('/api/aiview/frame')) {
      if (u.includes('seq=1')) return { ok: false, status: 204, json: async () => ({}), headers: new Map() };
      frameN++;
      return {
        ok: true, status: 200,
        blob: async () => ({ size: 3 }),
        headers: new Map([['x-frame-seq', '1'], ['x-view-w', '1280'], ['x-view-h', '860']]),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
  };

  doc.getElementById('ai-embed-open').click();
  await wait(400);
  assert.ok(doc.getElementById('ai-modal').classList.contains('on'), 'AI 页面弹窗应打开');
  assert.equal(doc.getElementById('view-dash').hidden, false, '概览视图保持不变');
  assert.match(doc.getElementById('ai-pill').textContent, /运行中/);
  assert.equal(doc.getElementById('ai-mask').hidden, true, '收到首帧后遮罩应隐藏');
  assert.ok(frameN >= 1, '应至少拉取到一帧画面');
  assert.ok(calls.some((c) => c.includes('/api/aiview/start')), '进入页签应调用 start');
  const frameCall = calls.find((c) => c.includes('/api/aiview/frame'));
  assert.ok(frameCall && /acct=/.test(frameCall), '拉帧请求应带账号参数');

  // 后续帧返回 204（无变化），避免后续轮询走 blob 分支
  const baseFetch = win.fetch;
  win.fetch = async (url, opt) => {
    const u = String(url);
    calls.push(((opt && opt.method) || 'GET') + ' ' + u);
    if (u.includes('/api/aiview/frame')) return { ok: false, status: 204, json: async () => ({}), headers: new Map() };
    return baseFetch(url, opt);
  };

  // 点击画面 → 转发 input
  doc.getElementById('ai-shot').dispatchEvent(new win.MouseEvent('click', { clientX: 10, clientY: 10, bubbles: true }));
  await wait(50);
  assert.ok(calls.some((c) => c.includes('/api/aiview/input')), '点击画面应转发输入事件');

  // 关闭弹窗 → 断开并通知服务端 stop
  doc.getElementById('ai-close').click();
  await wait(50);
  assert.equal(doc.getElementById('ai-modal').classList.contains('on'), false, '关闭后弹窗应隐藏');
  assert.ok(calls.some((c) => c.includes('POST /api/aiview/stop')), '关闭弹窗应通知服务端关闭浏览器');
  dom.window.close();
});

// 触屏轻点只能转发一次点击（touchend 已转发；浏览器随后合成的 click 必须忽略）
test('AI 页面触屏：轻点只转发一次点击，pagehide 会通知服务端断开', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  const calls = [];
  win.URL.createObjectURL = () => 'blob:mock-frame';
  win.URL.revokeObjectURL = () => {};
  win.fetch = async (url, opt) => {
    const u = String(url);
    const method = (opt && opt.method) || 'GET';
    const body = opt && opt.body ? String(opt.body) : '';
    calls.push({ m: method, u, body });
    if (u.includes('/api/aiview/start')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: true, acct: 'aaa' }), headers: new Map() };
    }
    if (u.includes('/api/aiview/frame')) {
      return { ok: false, status: 204, json: async () => ({}), headers: new Map() };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
  };
  doc.getElementById('ai-embed-open').click();
  await wait(300);
  assert.match(doc.getElementById('ai-pill').textContent, /运行中/);

  const mkTouch = (type, x, y) => {
    const e = new win.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
    return e;
  };
  const img = doc.getElementById('ai-shot');
  img.dispatchEvent(mkTouch('touchstart', 20, 20));
  img.dispatchEvent(mkTouch('touchend', 21, 20));
  // 浏览器在 touchend 之后合成的原生 click：不应再转发一次
  img.dispatchEvent(new win.MouseEvent('click', { clientX: 21, clientY: 20, bubbles: true }));
  await wait(80);
  const clicks = calls.filter((c) => c.u.includes('/api/aiview/input') && /"t":"click"/.test(c.body));
  assert.equal(clicks.length, 1, '一次轻点只能转发一次点击');

  // 关闭标签页/刷新（pagehide）：带账号通知服务端停掉会话
  win.dispatchEvent(new win.Event('pagehide'));
  await wait(30);
  assert.ok(calls.some((c) => c.m === 'POST' && c.u.includes('/api/aiview/stop') && /acct=/.test(c.u)), 'pagehide 应通知服务端断开');
  dom.window.close();
});

// AI 弹窗里点其它账号：自动关闭弹窗（并停掉旧账号会话）再切换账号，不用先手动关弹窗
test('AI 页面弹窗：点账号标签自动关闭弹窗并切换账号', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  const calls = [];
  const baseFetch = win.fetch;
  win.URL.createObjectURL = () => 'blob:mock-frame';
  win.URL.revokeObjectURL = () => {};
  win.fetch = async (url, opt) => {
    const u = String(url);
    const method = (opt && opt.method) || 'GET';
    calls.push(method + ' ' + u);
    if (u.includes('/api/aiview/start')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: true, acct: 'aaa' }), headers: new Map() };
    }
    if (u.includes('/api/aiview/frame')) {
      return { ok: false, status: 204, json: async () => ({}), headers: new Map() };
    }
    if (u.includes('/api/aiview/')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
    }
    return baseFetch(url, opt);
  };

  doc.getElementById('ai-embed-open').click();
  await wait(250);
  assert.ok(doc.getElementById('ai-modal').classList.contains('on'), 'AI 弹窗应打开');
  const chipB = doc.querySelector('#ai-chips .chip[data-id="bbb"]');
  assert.ok(chipB, '弹窗里应渲染全部账号标签');
  assert.ok(doc.querySelector('#ai-chips .chip.on[data-id="aaa"]'), '当前账号标签应高亮');

  chipB.click();
  await wait(150);
  assert.equal(doc.getElementById('ai-modal').classList.contains('on'), false, '点其它账号应自动关闭弹窗');
  assert.equal(win.localStorage.getItem('ta-acct'), 'bbb', '应切到点击的账号');
  assert.ok(calls.some((c) => c.includes('/api/aiview/stop') && /acct=aaa/.test(c)), '应通知服务端停掉旧账号会话');
  assert.ok(calls.some((c) => c.includes('/api/status') && /acct=bbb/.test(c)), '切换后应拉新账号状态');
  dom.window.close();
});

// 复制粘贴/连打多字：输入串行发送、连续文字合并，不并发、不乱序
test('AI 页面输入：串行排队并按序送达，连续文字合并成一条', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  const inputCalls = [];
  let releaseFirst = null;
  win.URL.createObjectURL = () => 'blob:mock-frame';
  win.URL.revokeObjectURL = () => {};
  win.fetch = async (url, opt) => {
    const u = String(url);
    if (u.includes('/api/aiview/start')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: true }), headers: new Map() };
    }
    if (u.includes('/api/aiview/frame')) {
      return { ok: false, status: 204, json: async () => ({}), headers: new Map() };
    }
    if (u.includes('/api/aiview/input')) {
      const body = JSON.parse((opt && opt.body) || '{}');
      inputCalls.push(body);
      if (inputCalls.length === 1) {
        await new Promise((res) => { releaseFirst = res; });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }), headers: new Map() };
  };

  doc.getElementById('ai-embed-open').click();
  await wait(250);
  const ime = doc.getElementById('ai-ime');
  const type = (v) => { ime.value = v; ime.dispatchEvent(new win.Event('input', { bubbles: true })); };
  type('a');
  type('b');
  type('c');
  await wait(30);
  assert.equal(inputCalls.length, 1, '前一条未返回时不应并发发送后续输入');
  assert.deepEqual(inputCalls[0], { t: 'text', text: 'a' });
  releaseFirst();
  await wait(40);
  assert.equal(inputCalls.length, 2, '待发文字应合并成一条再发');
  assert.deepEqual(inputCalls[1], { t: 'text', text: 'bc' }, '顺序不能乱、连续文字要合并');
  dom.window.close();
});


// 「打开 AI 页面」按钮：新标签打开按账号隔离的免登录代理页，浏览器原生渲染
test('「打开 AI 页面」：新标签直开当前账号的免登录代理页，不再打开内嵌流弹窗', async () => {
  const dom = await boot();
  const win = dom.window, doc = win.document;
  await win.poll();
  const opened = [];
  win.open = (url, target) => { opened.push({ url: String(url), target: String(target || '') }); return null; };
  doc.getElementById('ka-ai').click();
  await wait(30);
  assert.ok(opened.some((o) => o.url === '/go/aaa/teleagent' && o.target === '_blank'),
    '应在新标签打开当前账号的 /go/<acct>/teleagent');
  assert.equal(doc.getElementById('ai-modal').classList.contains('on'), false, '不应打开内嵌流弹窗');
  dom.window.close();
});
