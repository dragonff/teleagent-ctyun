// 保活模块 v5：teleagent-manager 实例 API（官方接口表逆向自网页版前端包）
// 机制：每轮先发官方心跳（instance/refresh + instance/heartbeat，活跃信号），
//       再 instance/connect 换票（活跃信号，也是「打开云电脑」入口票据的来源）；
//       自愈——instance/list 发现 status=3(关机)/5(排队) 时 instance/start 拉起。
// 电源相关：instance/restart 重启、instance/rebuild 重置（高危）、instance/cancel 取消排队。
// 鉴权：JWT（页面登录换取）→ Cookie: operationToken=<JWT>
'use strict';

const https = require('https');
const { performance } = require('perf_hooks');
const { clampInt } = require('./settings');
const { bjText } = require('./bjtime');

const MGR_BASE = 'https://agent.teleai.com.cn/teleagent-manager/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/137.0.0.0';

// status 码含义（参考代码注释）
// 100 = 运行中；4 = 运行中(另一种)；3 = 关机；5 = 排队
const STATUS_TEXT = { 100: '运行中', 4: '运行中', 3: '已关机', 5: '排队中' };

// 重启/重置后复查：首次等待略长于平台窗口，失败按 STEP 退避，最多 MAX 次。
const RECHECK_STEP = 60 * 1000;
const RECHECK_MAX = 8;
const RESTART_WINDOW = 180 * 1000; // 平台重启约 3 分钟
const REBUILD_WINDOW = 300 * 1000; // 重置约 5 分钟

// 平台瞬时可重试错误：实例拉起超时 / simple describe 的 http-403（错误体里常带 code 10012）。
// 快速重试与「延后一条通知」共用同一个正则，避免两处口径漂移：
// 实测这类错误几分钟后就自愈，首轮就推通知会造成一天数条无意义的告警。
const TRANSIENT_ERROR = /拉起超时|http-403|10012/;

class KeepAlive {
  constructor(auth, config, log, notifier) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };
    this.jwt = null;
    this.instanceId = null;
    this.instanceInfo = null;
    this.enabled = config.keepalive.enabled !== false;
    // 必须夹到合法区间：旧实现直接 parseInt + Math.max，config 里写成非数字时得到 NaN，
    // 而 sleep(NaN) = setTimeout(fn, 0) → 保活循环退化成每秒打平台接口的忙循环。
    this.refreshSec = clampInt(config.keepalive.refreshSec, 1800, 60, 3600);
    // 只有一种保活机制（换票 + 官方 refresh/heartbeat），status 里的 mode 仅作
    // 展示兼容保留；历史配置项 keepalive.mode 已在 normalizeKeepalive 中移除。
    this.ticketMode = true;
    // 状态
    this.state = 'off'; // off/starting/online/healing/error
    this.lastTicketAt = null;
    this.lastError = '';
    // A 方案：上一轮因瞬时错误失败、通知被延后到下一轮确认。
    // 成功轮换票会清掉它；连续失败（含下一轮变成非瞬时错误）才真正推通知。
    this._transientPending = false;
    this.cycles = 0;
    this.healCount = 0;
    this.heartbeatCount = 0;
    this.serviceStatusSnap = null; // { ok, http_status, text, at }
    this.instanceStatus = null;
    this.stopped = true;
    this.healing = false;
    // 重启/重置/取消排队串行化：前端双击与定时计划撞车时只下发一次
    this._destructiveBusy = false;
    this.restartingUntil = 0; // 平台重启窗口内不误判掉线
    // healing 的成因（down=实例掉线在拉起 / restart=平台重启中 / rebuild=重置中）。
    // 只靠 state 一个字段分不清「真在自愈」和「重启后还没跑到下一轮」，
    // 面板曾因此把「等复查」显示成「自愈中」，看着像无限自愈。
    this.healReason = null;
    this.recheckAt = 0; // 下一次主动复查的时间戳（重启/重置后专用）
    this.recheckStep = RECHECK_STEP; // 复查重试间隔（可被测试压缩）
    this._recheckTimer = null;
    this._recheckLeft = 0;
    // 循环代次（generation）：每次 start/stop 自增，旧循环醒来发现代次不匹配即退出。
    // 修复：关→开、或「立即保活」时，旧循环还卡在 sleep(refreshSec) 里，
    // 新循环已经起来 → 两个循环并存 → 换票/心跳频率翻倍，既触发风控又浪费票据。
    this._gen = 0;
    this._inRound = false;
    // 分片等待的片长（测试可调小；见 _sleep）
    this.sleepChunkMs = 30000;
  }

  status() {
    return {
      enabled: this.enabled,
      mode: this.ticketMode ? 'ticket' : 'claim',
      state: this.state,
      healing_reason: this.state === 'healing' ? this.healReason : null,
      recheck_at: this.recheckAt || null,
      refresh_sec: this.refreshSec,
      instance_id: this.instanceId,
      instance_status: this.instanceStatus,
      instance_status_text: STATUS_TEXT[this.instanceStatus] || null,
      instance_info: this.instanceInfo, // 实例 API 返回的完整详情（名称/规格/到期等，有则展示）
      last_ticket_at: this.lastTicketAt,
      last_ticket_text: this.lastTicketAt ? humanAgo(this.lastTicketAt) : null,
      cycles: this.cycles,
      healed: this.healCount,
      heartbeats: this.heartbeatCount,
      service_status: this.serviceStatusSnap,
      last_error: this.lastError || null,
    };
  }

  // 面板「暂停/恢复」。旧实现只改内存 + 不落盘：重启容器后又自己开了，
  // 且没有凭据时也会显示「已启用」但实际没在跑。
  toggle() {
    const was = this.enabled;
    const cfgWas = this.config.keepalive ? this.config.keepalive.enabled : undefined;
    if (!this.enabled) {
      const jwt = this.jwt || (this.auth && this.auth.jwt);
      if (!jwt) return { ok: false, enabled: false, error: '还没有登录凭据，先在「🔑 账号登录」登录后再开保活' };
      this.enabled = true;
      if (this.config.keepalive) this.config.keepalive.enabled = true;
      this.start(jwt);
    } else {
      this.enabled = false;
      if (this.config.keepalive) this.config.keepalive.enabled = false;
      this.stop(true);
    }
    // 写盘失败必须把开关拨回去：旧实现丢弃返回值，界面显示已暂停、
    // 重启容器后又自己开起来，用户以为按钮坏了。
    if (this.persist && this.persist() === false) {
      this.enabled = was;
      if (this.config.keepalive && cfgWas !== undefined) this.config.keepalive.enabled = cfgWas;
      if (was && this.stopped) this.start(this.jwt); else if (!was && !this.stopped) this.stop(true);
      return { ok: false, enabled: this.enabled, error: '配置写入失败（磁盘满或只读），开关已还原' };
    }
    return { ok: true, enabled: this.enabled };
  }

  // 外部注入 JWT（auth 模块解密后/续期后调用）
  bindToken(jwt) {
    this.jwt = jwt;
  }

  _headers() {
    return {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Cookie: `operationToken=${this.jwt}`,
      'x-client-platform': 'web',
      Referer: 'https://agent.teleai.com.cn/teleagent',
    };
  }

  _req(method, pathname, body) {
    return new Promise((resolve, reject) => {
      if (!this.jwt) return reject(new Error('无会话凭据'));
      const u = new URL(MGR_BASE);
      const data = body ? JSON.stringify(body) : null;
      const req = https.request({
        hostname: u.hostname,
        port: 443,
        path: u.pathname.replace(/\/+$/, '') + pathname,
        method,
        headers: Object.assign(this._headers(), data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        timeout: 20000,
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          if (res.statusCode === 401) return reject(new Error('会话已失效(401)，等待客户端续期'));
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            const j = JSON.parse(b);
            if (j.error && j.error.code !== 0) return reject(new Error(j.error.message || `code=${j.error.code}`));
            resolve(j);
          } catch { reject(new Error('响应非 JSON')); }
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async listInstances() {
    const j = await this._req('GET', '/instance/list');
    // 平台偶发把错误对象放在 data 里（而不是数组）：旧实现透传后 list.find 抛
    // TypeError「...is not a function」，日志只显示保活失败，看不出是响应格式问题。
    return Array.isArray(j && j.data) ? j.data : [];
  }

  // 新账号（订阅刚开通）平台不会预先分配实例：网页版也是首次进入时才 POST instance/create。
  // 旧实现遇到空列表直接抛「账号名下没有实例」，于是整轮保活失败、state 停在 error，
  // 表现为「面板里没实例、积分也不动」——其实什么都没跑起来。
  async createInstance() {
    // 保活循环、手动重启、打开云电脑可能同时发现「没有实例」，
    // 不串行就会连发多条 create，平台侧可能建出两台。同账号只放行一个创建请求。
    if (this._creating) return this._creating;
    this._creating = this._createInstanceOnce().finally(() => { this._creating = null; });
    return this._creating;
  }

  async _createInstanceOnce() {
    this.log.info('KeepAlive', '账号名下没有实例，调用 instance/create 创建云电脑');
    const r = await this._req('POST', '/instance/create', {});
    let d = (r && r.data) || {};
    if (!d.id) {
      // 平台有时只回受理结果，实例要几秒后才出现在列表里
      const wait = this.createPollMs || 5000;
      for (let i = 0; i < 6 && !d.id; i++) {
        await sleep(wait);
        const list = await this.listInstances();
        if (list.length) d = list[0];
      }
    }
    if (!d.id) throw new Error('instance/create 未返回实例标识');
    this.log.info('KeepAlive', `云电脑实例已创建：${String(d.id).slice(0, 8)}…（status=${d.status}）`);
    this.notifier.event('create', '已自动创建云电脑实例',
      `实例：${d.id}\n状态：${STATUS_TEXT[d.status] || d.status}\n时间：${bjText()}`, 60);
    return d;
  }

  async resolveInstance(strict = false) {
    const list = await this.listInstances();
    let ins = this.instanceId ? list.find((x) => x.id === this.instanceId) : list[0];
    if (!ins && list.length) {
      // 记录中的实例不在列表里 = 平台侧已换了一台。普通保活可以接受最新那台，
      // 但重启/重置/取消排队绝不能悄悄打到另一台机器上。
      if (strict) throw new Error(`记录的实例 ${String(this.instanceId).slice(0, 8)} 已不在账号实例列表中，已拒绝操作`);
      this.log.warn('KeepAlive', '记录的实例已不存在，改用账号名下当前实例');
      ins = list[0];
    }
    if (!ins) ins = await this.createInstance();
    if (!ins || !ins.id) throw new Error('账号名下没有实例');
    this.instanceId = ins.id;
    this.instanceStatus = ins.status;
    this.instanceInfo = ins; // 缓存完整详情供面板展示
    return ins;
  }

  // 换票：活跃信号（ticket 模式核心）
  async connectTicket() {
    const c = await this._req('POST', '/instance/connect', { id: this.instanceId });
    if (!c.data || !c.data.connectURL) throw new Error('connect 未返回 connectURL');
    return c.data.connectURL;
  }

  // 云电脑网页入口（「打开云电脑」用）
  async freshConnectUrl() {
    if (!this.instanceId) await this.resolveInstance();
    return this.connectTicket();
  }

  async startInstance() {
    const r = await this._req('POST', '/instance/start', { id: this.instanceId });
    this.log.info('KeepAlive', `instance/start 已受理${r.data && r.data.status !== undefined ? '（status=' + r.data.status + '）' : ''}`);
    return r.data;
  }

  async waitReady(maxMs = 90000) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      try {
        const ins = await this.resolveInstance();
        if (ins && (ins.status === 100 || ins.status === 4)) return true;
      } catch { /* 单次失败忽略 */ }
      await sleep(6000);
    }
    return false;
  }

  // 自愈：发现关机/排队 → start 拉起
  async ensureRunning(ins) {
    const st = ins && ins.status;
    this.healReason = 'down';
    this.log.warn('KeepAlive', `实例状态 ${st}（${STATUS_TEXT[st] || '非运行'}），调用 start 拉起…`);
    // 掉线拉起属于保活过程：只记日志，不推通知。
    // 用户已明确要求「除非保活最终不成功」否则不要打扰；成功/自愈由日志留痕即可。
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      try {
        await this.startInstance();
      } catch (e) {
        this.log.warn('KeepAlive', `start 第 ${i + 1} 次失败：${e.message}`);
      }
      ok = await this.waitReady(90000);
      if (!ok) await sleep(5000);
    }
    if (!ok) throw new Error('实例拉起超时');
    this.healCount++;
    this.log.info('KeepAlive', '🎉 实例已回到运行中（自愈完成）');
    // 自愈成功同样只记日志，不再补发「已自动拉起」通知（避免掉线一次收两条消息）。
  }

  // 一轮 ticket 保活（串行化：循环与「立即保活」可能同时触发，
  // 重叠的 connect 会在服务端互相作废票据，这里只放行一个）
  async ticketRound() {
    if (this._inRound) {
      this.log.info('KeepAlive', '上一轮保活仍在进行，跳过本次触发');
      return null;
    }
    this._inRound = true;
    try {
      return await this._ticketRoundOnce();
    } finally {
      this._inRound = false;
    }
  }

  async _ticketRoundOnce() {
    let ins = await this.resolveInstance();
    if (ins.status !== 100 && ins.status !== 4) {
      this.state = 'healing';
      if (Date.now() < this.restartingUntil) {
        this.log.info('KeepAlive', `平台重启进行中（实例${STATUS_TEXT[ins.status] || ins.status}），等待恢复`);
        return null;
      }
      await this.ensureRunning(ins);
    }
    // 官方活跃信号（refresh/heartbeat），失败不阻断换票
    try { await this.sendHeartbeat(); } catch { /* 心跳失败忽略 */ }
    // 换票（带重试：拉起后服务端未备好票会报错）
    let url = null;
    for (let i = 0; i < 3; i++) {
      try {
        url = await this.connectTicket();
        break;
      } catch (e) {
        this.log.warn('KeepAlive', `换票第 ${i + 1} 次失败：${e.message.slice(0, 100)}`);
        await sleep(4000);
      }
    }
    if (!url) throw new Error('换票失败');
    this.lastTicketAt = Date.now();
    this.instanceStatus = 100;
    this.state = 'online';
    this.healReason = null;
    // 复查/常规轮次已证明实例在线：必须清掉重启窗口，
    // 否则窗口内再次真实掉线会被当成「平台重启中」跳过自愈，一直等到窗口自然过期。
    this.restartingUntil = 0;
    this.recheckAt = 0;
    this._recheckLeft = 0;
    this.cycles++;
    this.lastError = '';
    // 成功轮换票证明上一轮的 403/拉起超时只是抖动：撤掉延后通知，
    // 否则「403 → 成功 → 403」会被当成两次首次失败，反复骚扰用户。
    this._transientPending = false;
    return url;
  }

  // 一轮失败的统一处理（抽出来便于测试）。
  // 会话失效（401/过期）不能只记一句「本轮保活失败」：JWT 还有二十多天时
  // ensureFresh 根本不会触发重登，保活会一直 401 到用户手工处理。
  _onRoundError(e) {
    const msg = String((e && e.message) || e || '');
    const transient = TRANSIENT_ERROR.test(msg);
    // 只有「从非 error 首次跌到 error」才算保活不成功，值得推一条通知；
    // 持续失败（如账号被封禁）每 30 分钟都会走到这里，后续只记日志，避免刷屏。
    const firstFail = this.state !== 'error';
    // 上一轮是瞬时错误：本轮（约 3 分钟后的快速重试）仍失败才说明是真故障。
    const confirmFail = this._transientPending;
    this.state = 'error';
    this.lastError = msg;
    this.log.warn('KeepAlive', `本轮保活失败：${msg.slice(0, 120)}`);
    if (transient && !confirmFail) {
      // 首轮 403 / 拉起超时先只记日志：实测多为瞬时抖动，3 分钟内自愈。
      // 旧实现成功即复位 state，「403 → 成功 → 403」会被当成两次首次失败，一天推好几条。
      this._transientPending = true;
      this.log.warn('KeepAlive', '瞬时错误先记日志，下一轮仍失败才推通知（约 3 分钟后确认）');
    } else if (confirmFail || (firstFail && !transient)) {
      // 连续两轮失败（可跨错误类型），或首轮就是确定性失败（401/换票失败等）：推一条告警。
      this._transientPending = false;
      try {
        // 6 小时冷却兜底：恢复后再次失败也不会立刻重发，防止网络抖动造成消息风暴。
        const p = this.notifier.event('keepalive-fail', '云电脑保活失败',
          `实例：${this.instanceId || '未知'}\n原因：${msg.slice(0, 120)}\n时间：${bjText()}`, 360);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* 通知异常不能影响保活循环 */ }
    }
    if (/401|失效|过期/.test(msg) && this.auth && typeof this.auth.handleUnauthorized === 'function') {
      try {
        const p = this.auth.handleUnauthorized(msg.slice(0, 60));
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* 重登失败不该影响循环本身 */ }
    }
  }

  // 拉起失败 / 平台瞬时 403 后不能傻等一个完整保活间隔：历史上有两次「实例拉起超时」后
  // 整整 30 分钟才重试（16:27 超时 → 16:57 才再次 start）。平台资源一腾出来
  // 就能起来，所以失败后的下一轮缩到 ≤3 分钟；成功一轮 lastError 会被清空，
  // 自动回到常规间隔。
  // 平台 simple describe desktop 偶发 http-403 同样属瞬时错误：实测 10:31 失败到
  // 10:59 才恢复，期间一轮都没重试；纳入快速重试后最多 3 分钟即可自愈。
  // 只针对「拉起超时」与 http-403（含 10012），不对普通 401/网络抖动加密请求；
  // 与延后通知共用 TRANSIENT_ERROR，保证「下一轮确认」真的能在 3 分钟内发生。
  _loopDelaySec() {
    return TRANSIENT_ERROR.test(this.lastError || '')
      ? Math.min(this.refreshSec, 180)
      : this.refreshSec;
  }

  // 长等待不能只用一个 setTimeout：宿主/容器休眠、NTP 大跳时，setTimeout
  // 要么提前醒、要么拖过整轮（唤醒后还要把剩余时间等完）；而 stop() 之后
  // 旧循环也得等满 30 分钟才退出。这里分片等待（默认 30 秒），
  // 取「墙钟剩余」与「单调钟剩余」的较小值——墙钟被回拨时由单调钟兜底，
  // 系统休眠（单调钟不计时）时由墙钟兜底；每片都检查代次，停止能在 30 秒内生效。
  async _sleep(ms, gen) {
    const wall = Date.now() + ms;
    const mono = performance.now() + ms;
    const chunk = this.sleepChunkMs || 30000;
    while (!this.stopped && (gen == null || gen === this._gen)) {
      const left = Math.min(wall - Date.now(), mono - performance.now());
      if (left <= 0) return true;
      await sleep(Math.min(left, chunk));
    }
    return false;
  }

  async loop(gen) {
    while (!this.stopped && gen === this._gen) {
      if (!this.enabled) {
        this.state = 'off';
        await this._sleep(10000, gen);
        continue;
      }
      try {
        await this.ticketRound();
        if (this.cycles === 1 || this.cycles % 6 === 0) {
          this.log.info('KeepAlive', `保活中（第 ${this.cycles} 轮换票，实例${STATUS_TEXT[this.instanceStatus] || this.instanceStatus}）`);
        }
      } catch (e) {
        this._onRoundError(e);
      }
      // 间隔加 ±10% 抖动：多账号共用一个部署机时，固定间隔会让 N 条循环
      // 长期同相位重叠，变成每分钟集中打一轮平台接口
      const waitSec = this._loopDelaySec();
      await this._sleep(Math.round(waitSec * 1000 * (0.9 + Math.random() * 0.2)), gen);
    }
  }

  start(jwt) {
    this.jwt = jwt || this.jwt || this.auth.jwt;
    if (!this.enabled) { this.log.info('KeepAlive', '保活未启用（配置）'); return; }
    if (!this.jwt) { this.log.warn('KeepAlive', '无凭据，保活未启动'); return; }
    if (!this.stopped) {
      // 已在运行：不叠加第二个循环（旧实现此处直接 return，但 stop 后立即 start 时
      // stopped 已被重置为 false，旧循环仍在，于是并存）
      this.log.info('KeepAlive', '保活已在运行，忽略重复启动');
      return;
    }
    this.stopped = false;
    const gen = ++this._gen;
    this.state = 'starting';
    this.log.info('KeepAlive', `保活启动（模式 ticket，间隔 ${this.refreshSec}s）`);
    this.loop(gen).catch((e) => this.log.error('KeepAlive', `循环异常: ${e.message}`));
  }

  stop(keepDisabled) {
    this.stopped = true;
    this._gen++; // 作废仍在 sleep 中的旧循环
    this._cancelRecheck(); // 复查定时器同理，否则 stop 之后还会再打一轮
    this.healReason = null;
    this.recheckAt = 0;
    this._recheckLeft = 0;
    this.state = 'off';
    // 用户主动停保活后，下一轮不能再拿旧的「瞬时失败待确认」误推通知。
    this._transientPending = false;
    if (!keepDisabled) { this.lastTicketAt = null; }
    this.log.info('KeepAlive', '保活已停止');
  }

  async reconnect() {
    // 兼容旧 API：立即触发一轮。没有凭据时不能把开关拨上去冒充「已保活」
    const jwt = this.jwt || (this.auth && this.auth.jwt);
    if (!jwt) return { ok: false, error: '还没有登录凭据，先在「🔑 账号登录」登录', state: this.state };
    // 先清空上一轮的错误：循环正在跑时本轮会被跳过，不能拿旧 lastError 冒充本次失败。
    this.lastError = '';
    this.enabled = true;
    if (this.config.keepalive) this.config.keepalive.enabled = true;
    if (this.persist) this.persist();
    if (this.stopped) this.start(jwt); // 由 start() 保证只有一个循环
    try {
      await this.ticketRound();
    } catch (e) {
      // 手动保活遇到 401 也要立即触发自动重登，不能等循环下一轮（默认 30 分钟）
      this._onRoundError(e);
    }
    return { ok: !this.lastError, state: this.state, error: this.lastError || null };
  }

  // 重启/重置后的主动复查。
  // state 只在 ticketRound() 里被改写，而保活间隔默认 1800s —— 「平台重启已下发」
  // 之后最长要等 30 分钟，面板才会从 healing 变回 online，期间实例其实早已恢复。
  // 这类状态滞留会被当成「一直自愈中」。这里在重启窗口末尾自己探一次，
  // 通过就立刻恢复 online，不通过则按 60s 退避重试，次数封顶后交回常规轮次。
  _scheduleRecheck(firstDelayMs, max) {
    this._cancelRecheck();
    if (this.stopped || !this.enabled) return;
    const gen = this._gen;
    const step = this.recheckStep || RECHECK_STEP;
    this._recheckLeft = Number.isFinite(max) ? max : RECHECK_MAX;
    this.recheckAt = Date.now() + firstDelayMs;
    const tick = () => {
      this._recheckTimer = null;
      if (this.stopped || gen !== this._gen || !this.enabled) return;
      if (this._recheckLeft <= 0) {
        this.recheckAt = 0;
        this.log.warn('KeepAlive', '重启后复查已达上限，交回常规轮次');
        return;
      }
      this._recheckLeft--;
      this.ticketRound().then((url) => {
        if (url) {
          this.log.info('KeepAlive', '重启后复查通过，已恢复在线');
        } else {
          this._scheduleRecheck(step, this._recheckLeft);
        }
      }).catch((e) => {
        this.log.warn('KeepAlive', `重启后复查未通过：${String((e && e.message) || e).slice(0, 100)}`);
        this._scheduleRecheck(step, this._recheckLeft);
      });
    };
    this._recheckTimer = setTimeout(tick, firstDelayMs);
    if (this._recheckTimer.unref) this._recheckTimer.unref();
  }

  _cancelRecheck() {
    if (this._recheckTimer) { clearTimeout(this._recheckTimer); this._recheckTimer = null; }
  }

  // 破坏性操作串行化：前端双击、定时计划与手动按钮撞车时只下发一次。
  async _destructive(fn) {
    if (this._destructiveBusy) return { ok: false, error: '已有重启/重置操作进行中' };
    this._destructiveBusy = true;
    try { return await fn(); } finally { this._destructiveBusy = false; }
  }
  // silent: 定时计划自己会发一条「定时重启执行」，这里不再重复推「重启已下发」
  async platformRestart(opts) { return this._destructive(() => this._platformRestartImpl(opts)); }
  async platformRebuild() { return this._destructive(() => this._platformRebuildImpl()); }
  async platformCancel() { return this._destructive(() => this._platformCancelImpl()); }

  // ---------- 平台远程重启（任意部署模式可用） ----------  // 接口来自官方前端包（teleagent 网页版）：POST /teleagent-manager/v1/instance/restart
  //   body {"id":"<实例id>"}，与「设置 > 恢复与重置 > 重启云电脑」是同一个动作。
  // 不重装、不影响数据，服务随系统自动启动；remote 部署时不会碰部署机。
  async _platformRestartImpl(opts) {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    // 破坏性操作每次都核对实例仍在账号名下，避免把旧 id 打到已更换的实例上
    await this.resolveInstance(true);
    this.log.warn('KeepAlive', `调用平台重启接口（instance/restart，实例 ${this.instanceId}）…`);
    let r;
    try {
      r = await this._req('POST', '/instance/restart', { id: this.instanceId });
    } catch (e) {
      // 平台对「正在重启」的实例回 ECPC_1002（http-400）。这不是失败：
      // 说明重启已经在进行（定时计划与手动按钮撞车、或刚点过两次），
      // 旧实现会把它当错误抛出，面板上就多一条假的「重启失败」告警。
      if (/ECPC_1002|重启中|正在重启/.test(e.message)) {
        this.log.warn('KeepAlive', '平台侧显示已在重启中，按「重启已下发」处理');
        this._markRestarting();
        return { ok: true, already: true, via: 'instance/restart' };
      }
      throw e;
    }
    this._markRestarting();
    if (!(opts && opts.silent)) {
      this.notifier.event('restart', '云电脑平台重启已下发', `接口：instance/restart\n实例：${this.instanceId}\n时间：${bjText()}`, 60);
    }
    this.log.warn('KeepAlive', '平台重启已受理，服务将随系统自动启动');
    return { ok: true, via: 'instance/restart', data: (r && r.data) || null };
  }

  // 重启/重置后的统一状态：窗口内不误判掉线，并在窗口末尾主动复查
  _markRestarting(windowMs = RESTART_WINDOW, reason = 'restart') {
    this.restartingUntil = Date.now() + windowMs;
    this.state = 'healing';
    this.healReason = reason;
    // 复查点必须落在保护窗口内：原先排在 windowMs+20s，窗口已过期，
    // 冷启动慢（>3 分钟）的实例会被误判「掉线」再补一次 instance/start。
    this._scheduleRecheck(Math.max(20000, windowMs - 20000));
  }

  // ---------- 重置云电脑服务（instance/rebuild，高危，页面二次确认后调用） ----------
  // 与官方「设置 > 恢复与重置 > 重置云电脑服务」同一动作：重装服务、恢复运行环境，
  // 历史任务/工作空间/个人设置保留，仅清除系统盘安装的软件与数据，约 2 分钟。
  async _platformRebuildImpl() {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    await this.resolveInstance(true);
    this.log.warn('KeepAlive', `调用重置接口（instance/rebuild，实例 ${this.instanceId}）…`);
    const r = await this._req('POST', '/instance/rebuild', { id: this.instanceId });
    this._markRestarting(REBUILD_WINDOW, 'rebuild'); // 重置窗口约 5 分钟
    this.notifier.event('rebuild', '云电脑重置已下发', `接口：instance/rebuild\n实例：${this.instanceId}\n时间：${bjText()}\n注意：系统盘安装的软件与数据将被清除。`, 60);
    this.log.warn('KeepAlive', '重置已受理，约 2 分钟完成，历史任务/工作空间/设置保留');
    return { ok: true, via: 'instance/rebuild', data: (r && r.data) || null };
  }

  // ---------- 取消排队（instance/cancel，实例在排队时自救用） ----------
  async _platformCancelImpl() {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    await this.resolveInstance(true);
    this.log.warn('KeepAlive', `取消排队（instance/cancel，实例 ${this.instanceId}）`);
    const r = await this._req('POST', '/instance/cancel', { id: this.instanceId });
    this.log.warn('KeepAlive', '取消已受理');
    return { ok: true, via: 'instance/cancel', data: (r && r.data) || null };
  }

  // ---------- 平台心跳（instance/refresh / instance/heartbeat，官方活跃信号） ----------
  // 官方网页版停留页面时持续调用 refresh；heartbeat 为显式心跳上报。
  // ticket 模式保留 connect 换票（生成入口 URL 的唯一途径），
  // 每轮先发 refresh/heartbeat 增强活跃信号，失败不阻断换票。
  async sendHeartbeat() {
    if (!this.jwt || !this.instanceId) return { ok: false, skipped: true };
    const results = {};
    for (const ep of ['refresh', 'heartbeat']) {
      try {
        await this._req('POST', `/instance/${ep}`, { id: this.instanceId });
        results[ep] = 'ok';
      } catch (e) {
        results[ep] = e.message.slice(0, 60);
      }
    }
    // 两个端点都失败时旧实现仍返回 ok:true 并刷新心跳计数/时间，
    // 面板会把「心跳从未成功」显示成健康。只有至少一个端点真成功才算心跳。
    const good = Object.values(results).filter((v) => v === 'ok').length;
    if (good > 0) {
      this.heartbeatCount++;
      this.lastHeartbeatAt = Date.now();
    }
    return { ok: good > 0, results };
  }

  // ---------- 平台服务状态（service/status） ----------
  // 周期查询（由 server 定时调用）+ 状态注入面板
  async pollServiceStatus() {
    try {
      const r = await this._req('GET', '/service/status');
      this.serviceStatusSnap = { ok: true, at: Date.now(), data: (r && r.data) || r || null };
    } catch (e) {
      this.serviceStatusSnap = { ok: false, at: Date.now(), error: e.message.slice(0, 100) };
    }
    return this.serviceStatusSnap;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function humanAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  return `${Math.floor(s / 3600)} 小时前`;
}

module.exports = KeepAlive;
