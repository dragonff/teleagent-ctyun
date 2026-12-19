// 通知模块：多渠道推送 + 事件冷却去重
//
// 企业微信（旧两套 mode，保持兼容）：
//   1) mode = 'webhook'：群机器人 webhook（https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…）
//   2) mode = 'app'：企业微信**自建应用**（corpId + 应用 Secret + AgentId）
//      app 模式两步走：GET /cgi-bin/gettoken → POST /cgi-bin/message/send，access_token 必须缓存复用，
//      过期/失效（40014/42001/41001）刷新后重试一次。
//
// 其他渠道（单选，由 notify.mode 决定）：
//   bark       Bark（iOS）：POST {barkUrl|https://api.day.app}/push
//   serverchan Server酱 Turbo：POST https://sctapi.ftqq.com/{SendKey}.send
//   pushplus   PushPlus：POST https://www.pushplus.plus/send
//   ntfy       ntfy（官方或自建）：POST {ntfyUrl|https://ntfy.sh}/ JSON 发布
//   gotify     Gotify（自建）：POST {gotifyUrl}/message?token=…
//   dingtalk   钉钉群机器人（可选加签 Secret）
//   feishu     飞书群机器人（可选签名校验 Secret）
//   telegram   Telegram Bot：POST https://api.telegram.org/bot{token}/sendMessage
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { clampInt, normalizeNotifyEvents } = require('./settings');
const { writeAtomic } = require('./store');

// 与 settings.NOTIFY_MODES 保持一致；Notifier 直接读 config 时兜底校验
const NOTIFY_MODES = ['app', 'webhook', 'bark', 'serverchan', 'pushplus', 'ntfy', 'gotify', 'dingtalk', 'feishu', 'telegram'];
const DINGTALK_HOOK_RE = /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?/i;
const FEISHU_HOOK_RE = /^https:\/\/(open\.feishu\.cn|open\.larksuite\.com)\/open-apis\/bot\/v2\/hook\//i;
const TELEGRAM_TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;

const QYAPI = 'https://qyapi.weixin.qq.com';
// 提前 5 分钟判过期：避免「取到 token → 恰好在这 5 分钟内过期 → 发送失败」的竞态
const TOKEN_SAFETY_MS = 5 * 60 * 1000;
// 这两个是「token 不可用」，刷新后有救；其余错误码刷新也没用
const TOKEN_INVALID = new Set([40014, 41001, 42001]);
// 发送失败后的最短重试间隔：失败不能写进去重表（否则一次网络抖动就让整个冷却期静默丢消息），
// 但也不能让调用方每次轮询都重发。失败记录只放内存，重启后立即允许重试。
const FAIL_RETRY_MS = 5 * 60 * 1000;
// 应用消息 text 内容上限 2048 字节，超了整条消息被拒（45002），所以自己先截断
const MAX_BYTES = 2000;

// 按 UTF-8 字节数截断（中文 3 字节，不能按字符数算），截断后补省略号
// 从去重 key 反推积分事件种类。runtime 包装后形如 `<账号id>:claim`、
// `<账号id>:claim-fail`、`<账号id>:expire:2026-12-01`；未包装的裸 key 也要兼容（单测/旧路径）。
// 锚定分隔符与结尾，避免 `<账号id>:restart-plan-fail` 被误判成领取失败。
function pointEventKind(key) {
  const k = String(key == null ? '' : key);
  if (/(^|:)expire:/.test(k)) return 'expire';
  if (/(^|:)claim-fail$/.test(k)) return 'claimFail';
  if (/(^|:)claim$/.test(k)) return 'claim';
  return '';
}

function clampBytes(s, max) {
  const str = String(s == null ? '' : s);
  if (Buffer.byteLength(str, 'utf8') <= max) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > max - 3) break;
    out += ch;
    used += n;
  }
  return out + '…';
}

// 按字符数截断（Telegram 是 4096 字符上限，中文按字符算）
function clampChars(s, max) {
  const arr = Array.from(String(s == null ? '' : s));
  return arr.length <= max ? arr.join('') : arr.slice(0, max - 1).join('') + '…';
}

// 渠道专用的 http(s) 基地址校验：只接受 http/https 且不带账号密码；
// 自建 Bark / ntfy / Gotify 允许内网 http 地址（这是自建场景的刚需）。
function checkBaseUrl(raw, label) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`${label} 不是合法 URL`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${label} 必须是 http(s):// 地址`);
  if (u.username || u.password) throw new Error(`${label} 不能包含账号密码`);
  return String(raw).replace(/\/+$/, '');
}

class Notifier {
  constructor(config, log, opts = {}) {
    this.config = config; // { notify: { enabled, mode, wecomWebhook, corpId, corpSecret, agentId, toUser, cooldownMin } }
    this.log = log;
    // 注入点：单测要能替换 fetch 与时钟（Node 内置 fetch 无法在测试里直接断言调用序列）
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.now = opts.now || (() => Date.now());
    // 去重记录必须落盘：只放内存时，每次容器重启/升级都会把「积分即将过期」
    // 按账号全部重推一遍（2026-11-24 实测一次重启推了 11 条）
    this.statePath = opts.statePath || '';
    this.lastSent = this._loadState();
    this.token = { value: '', expireAt: 0 };
    this._tokenFlight = null; // gettoken 并发去重：多账号同时首推时只换一次 token
    this._failed = {};    // 发送失败的短冷却（只内存，不落盘）
    this._inflight = new Set(); // 同一 key 的并发调用只发一次
  }

  // 去重状态：{ key: 上次发送的时间戳 }。文件损坏/不存在都当空表，不影响推送
  _loadState() {
    if (!this.statePath) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const out = {};
      for (const [k, v] of Object.entries(raw || {})) {
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  // 只保留 7 天内的记录，避免文件无限增长；写入失败不抛出（通知比记录重要）
  _saveState() {
    if (!this.statePath) return;
    try {
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      const out = {};
      for (const [k, v] of Object.entries(this.lastSent)) if (v >= cutoff) out[k] = v;
      this.lastSent = out;
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      writeAtomic(this.statePath, JSON.stringify(out));
    } catch (e) {
      this.log.warn('Notify', `去重状态写入失败: ${e.message}`);
    }
  }

  cfg() {
    const n = this.config.notify || {};
    const t = (v) => String(v == null ? '' : v).trim();
    const mode = NOTIFY_MODES.includes(n.mode) ? n.mode : (n.mode === 'app' ? 'app' : 'webhook');
    return {
      enabled: n.enabled !== false,
      mode,
      wecomWebhook: t(n.wecomWebhook),
      corpId: t(n.corpId),
      corpSecret: t(n.corpSecret),
      agentId: parseInt(n.agentId, 10) || 0,
      toUser: t(n.toUser) || '@all',
      barkUrl: t(n.barkUrl),
      barkKey: t(n.barkKey),
      serverchanKey: t(n.serverchanKey),
      pushplusToken: t(n.pushplusToken),
      ntfyUrl: t(n.ntfyUrl),
      ntfyTopic: t(n.ntfyTopic),
      ntfyToken: t(n.ntfyToken),
      gotifyUrl: t(n.gotifyUrl),
      gotifyToken: t(n.gotifyToken),
      dingtalkWebhook: t(n.dingtalkWebhook),
      dingtalkSecret: t(n.dingtalkSecret),
      feishuWebhook: t(n.feishuWebhook),
      feishuSecret: t(n.feishuSecret),
      telegramToken: t(n.telegramToken),
      telegramChatId: t(n.telegramChatId),
      // 冷却值必须是有限数字：旧实现直接相乘，配成非数字时得到 NaN，
      // 比较恒为 false ⇒ 冷却完全失效，掉线时会连着刷屏
      cooldownMin: clampInt(n.cooldownMin, 30, 1, 1440),
      events: normalizeNotifyEvents(n.events),
    };
  }

  // 当前渠道是否配置完整（不完整时直接跳过，不要每 5 分钟刷一条失败日志）
  ready(c = this.cfg()) {
    if (!c.enabled) return false;
    switch (c.mode) {
      case 'app': return !!(c.corpId && c.corpSecret && c.agentId > 0);
      case 'webhook': return !!c.wecomWebhook;
      case 'bark': return !!c.barkKey;
      case 'serverchan': return !!c.serverchanKey;
      case 'pushplus': return !!c.pushplusToken;
      case 'ntfy': return !!c.ntfyTopic;
      case 'gotify': return !!(c.gotifyUrl && c.gotifyToken);
      case 'dingtalk': return !!c.dingtalkWebhook;
      case 'feishu': return !!c.feishuWebhook;
      case 'telegram': return !!(c.telegramToken && c.telegramChatId);
      default: return false;
    }
  }

  async _json(url, init) {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(10000) });
    let j = await res.json().catch(() => ({}));
    // 网关 502/503 返回 HTML 时，旧实现拿空对象当响应 → 日志记 errcode=undefined，
    // 排查时完全看不出是 HTTP 层挂了。把非 2xx 且没有业务码的情况显式标出来。
    if (res.status && (res.status < 200 || res.status >= 300) && j && j.errcode == null) {
      j = { errcode: res.status, errmsg: `HTTP ${res.status}` };
    }
    return j;
  }

  // 群机器人（text content 上限 4096 字节，按 UTF-8 提前截断，超长整条会被拒）
  async _sendWebhook(c, content) {
    // 面板一旦被攻破（XSS/弱口令），任意 URL 的 webhook 就成了对外发包通道。
    // 企业微信机器人只有官方域名，限制到它是零成本的加固。
    let u;
    try { u = new URL(c.wecomWebhook); } catch { throw new Error('Webhook 地址不是合法 URL'); }
    if (u.protocol !== 'https:' || u.hostname !== 'qyapi.weixin.qq.com') {
      throw new Error(`Webhook 必须是 https://qyapi.weixin.qq.com/...（当前 ${u.host}），已拒绝发送`);
    }
    const j = await this._json(c.wecomWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: clampBytes(content, 4000) } }),
    });
    if (j.errcode === 0) return { ok: true };
    this.log.warn('Notify', `推送失败 errcode=${j.errcode} ${j.errmsg || ''}`);
    return { ok: false, error: j.errmsg || `errcode=${j.errcode}` };
  }

  // 取应用 access_token（带缓存；force=true 时强制刷新）
  async _accessToken(c, force) {
    const t = this.now();
    if (!force && this.token.value && t < this.token.expireAt) return this.token.value;
    // 已有换票请求在飞时复用同一个 Promise，避免多账号并发首推把 gettoken 打出频率限制。
    if (this._tokenFlight) return this._tokenFlight;
    this._tokenFlight = (async () => {
      const url = `${QYAPI}/cgi-bin/gettoken?corpid=${encodeURIComponent(c.corpId)}&corpsecret=${encodeURIComponent(c.corpSecret)}`;
      const j = await this._json(url, { method: 'GET' });
      if (j.errcode !== 0 || !j.access_token) {
        // 40001/40013 = corpId 或 Secret 错；60020 = 服务器 IP 不在可信 IP 列表。
        // 企业微信的 errmsg 里带 hint 与 from ip，排查「可信 IP」问题时很有用，原样往上抛
        throw new Error(`获取 access_token 失败 errcode=${j.errcode} ${j.errmsg || ''}`.trim());
      }
      const ttl = clampInt(j.expires_in, 7200, 60, 7200) * 1000;
      this.token = { value: String(j.access_token), expireAt: this.now() + ttl - TOKEN_SAFETY_MS };
      return this.token.value;
    })();
    try { return await this._tokenFlight; } finally { this._tokenFlight = null; }
  }

  async _postApp(c, token, content) {
    const url = `${QYAPI}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`;
    return await this._json(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: c.toUser,
        msgtype: 'text',
        agentid: c.agentId,
        text: { content: clampBytes(content, MAX_BYTES) },
        safe: 0,
      }),
    });
  }

  // 自建应用——发消息
  async _sendApp(c, content) {
    let token = await this._accessToken(c, false);
    let j = await this._postApp(c, token, content);
    if (TOKEN_INVALID.has(j.errcode)) {
      // token 被顶掉/提前失效：刷新后只重试一次，避免打成死循环
      token = await this._accessToken(c, true);
      j = await this._postApp(c, token, content);
    }
    if (j.errcode === 0) {
      // invaliduser 非空说明 toUser 里有成员不在应用可见范围——消息发出去了但漏人，必须提示
      if (j.invaliduser) this.log.warn('Notify', `以下成员不在应用可见范围，未收到消息：${j.invaliduser}`);
      return j.invaliduser ? { ok: true, warning: `部分成员无效：${j.invaliduser}` } : { ok: true };
    }
    this.log.warn('Notify', `应用消息发送失败 errcode=${j.errcode} ${j.errmsg || ''}`);
    return { ok: false, error: j.errmsg || `errcode=${j.errcode}` };
  }

  // 通用请求：兼容 JSON / 纯文本响应（ntfy、Gotify、Bark 自建等响应形态不一）
  async _call(url, init) {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(10000) });
    const status = typeof res.status === 'number' ? res.status : 0;
    const ok = res.ok === true || (status >= 200 && status < 300);
    let json = null;
    if (typeof res.text === 'function') {
      const raw = await res.text().catch(() => '');
      if (raw) { try { json = JSON.parse(raw); } catch { json = null; } }
    } else if (typeof res.json === 'function') {
      json = await res.json().catch(() => null);
    }
    return { status, ok, json };
  }

  _fail(msg) {
    const m = String(msg || '未知错误').slice(0, 300);
    this.log.warn('Notify', `推送失败: ${m}`);
    return { ok: false, error: m };
  }

  // ---------- Bark（iOS） ----------
  async _sendBark(c, title, content) {
    const base = checkBaseUrl(c.barkUrl || 'https://api.day.app', 'Bark 服务器地址');
    const r = await this._call(`${base}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_key: c.barkKey, title, body: content }),
    });
    // Bark 成功返回 {code:200,message:"success"}；部分自建旧版可能不带 code
    const code = r.json && r.json.code != null ? Number(r.json.code) : null;
    if (code === 200 || (r.ok && (code === null || code === 0))) return { ok: true };
    const err = (r.json && (r.json.message || r.json.error)) || `HTTP ${r.status || '?'}`;
    return this._fail(`Bark: ${err}`);
  }

  // ---------- Server酱 Turbo ----------
  async _sendServerChan(c, title, content) {
    const url = `https://sctapi.ftqq.com/${encodeURIComponent(c.serverchanKey)}.send`;
    // Server酱 title 限 32 字符、desp 限 32KB，超限整条被拒
    const body = new URLSearchParams({
      title: clampChars(title, 32),
      desp: clampBytes(content, 30000),
    });
    const r = await this._call(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const code = r.json && r.json.code != null ? Number(r.json.code) : null;
    if (code === 0) return { ok: true };
    const err = (r.json && (r.json.message || r.json.msg)) || `HTTP ${r.status || '?'} code=${code}`;
    return this._fail(`Server酱: ${err}`);
  }

  // ---------- PushPlus ----------
  async _sendPushPlus(c, title, content) {
    const r = await this._call('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: c.pushplusToken,
        title: clampChars(title, 100),
        content: clampBytes(content, 10000),
        template: 'txt',
      }),
    });
    const code = r.json && r.json.code != null ? Number(r.json.code) : null;
    if (code === 200) return { ok: true };
    const err = (r.json && r.json.msg) || `HTTP ${r.status || '?'} code=${code}`;
    return this._fail(`PushPlus: ${err}`);
  }

  // ---------- ntfy ----------
  async _sendNtfy(c, title, content) {
    const base = checkBaseUrl(c.ntfyUrl || 'https://ntfy.sh', 'ntfy 服务器地址');
    const headers = { 'Content-Type': 'application/json' };
    if (c.ntfyToken) headers.Authorization = `Bearer ${c.ntfyToken}`;
    // 用 JSON 发布（title 放请求头时中文会触发 HTTP 头编码问题，JSON 体没有这个限制）
    const r = await this._call(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: c.ntfyTopic, title, message: content }),
    });
    if (r.ok) return { ok: true };
    const err = (r.json && (r.json.error || r.json.message)) || `HTTP ${r.status || '?'}`;
    return this._fail(`ntfy: ${err}`);
  }

  // ---------- Gotify ----------
  async _sendGotify(c, title, content) {
    const base = checkBaseUrl(c.gotifyUrl, 'Gotify 服务器地址');
    const r = await this._call(`${base}/message?token=${encodeURIComponent(c.gotifyToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, message: content, priority: 5 }),
    });
    if (r.ok && !(r.json && r.json.error)) return { ok: true };
    const err = (r.json && (r.json.error || r.json.errorDescription)) || `HTTP ${r.status || '?'}`;
    return this._fail(`Gotify: ${err}`);
  }

  // ---------- 钉钉群机器人 ----------
  async _sendDingtalk(c, title, content) {
    // 白名单与配置归一化一致：只向钉钉官方机器人域名发请求
    if (!DINGTALK_HOOK_RE.test(c.dingtalkWebhook)) throw new Error('钉钉 Webhook 必须 https://oapi.dingtalk.com/robot/send?... 开头');
    let url = c.dingtalkWebhook;
    if (c.dingtalkSecret) {
      const ts = this.now();
      const sign = crypto.createHmac('sha256', c.dingtalkSecret).update(`${ts}\n${c.dingtalkSecret}`).digest('base64');
      url += `${url.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
    }
    const r = await this._call(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: clampBytes(`${title}\n${content}`, 18000) } }),
    });
    const code = r.json && r.json.errcode != null ? Number(r.json.errcode) : null;
    if (code === 0) return { ok: true };
    const err = (r.json && r.json.errmsg) || `HTTP ${r.status || '?'} errcode=${code}`;
    return this._fail(`钉钉: ${err}`);
  }

  // ---------- 飞书群机器人 ----------
  async _sendFeishu(c, title, content) {
    if (!FEISHU_HOOK_RE.test(c.feishuWebhook)) throw new Error('飞书 Webhook 必须 https://open.feishu.cn/open-apis/bot/v2/hook/... 开头');
    const payload = { msg_type: 'text', content: { text: clampBytes(`${title}\n${content}`, 15000) } };
    if (c.feishuSecret) {
      // 飞书加签：以 `timestamp\nsecret` 为密钥对空串做 HMAC-SHA256，再 base64
      const ts = Math.floor(this.now() / 1000);
      const sign = crypto.createHmac('sha256', `${ts}\n${c.feishuSecret}`).update('').digest('base64');
      payload.timestamp = String(ts);
      payload.sign = sign;
    }
    const r = await this._call(c.feishuWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const code = r.json && r.json.code != null ? Number(r.json.code)
      : (r.json && r.json.StatusCode != null ? Number(r.json.StatusCode) : null);
    if (code === 0) return { ok: true };
    const err = (r.json && (r.json.msg || r.json.StatusMessage)) || `HTTP ${r.status || '?'} code=${code}`;
    return this._fail(`飞书: ${err}`);
  }

  // ---------- Telegram Bot ----------
  async _sendTelegram(c, title, content) {
    if (!TELEGRAM_TOKEN_RE.test(c.telegramToken)) throw new Error('Telegram Bot Token 格式不对');
    const url = `https://api.telegram.org/bot${c.telegramToken}/sendMessage`;
    const r = await this._call(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: c.telegramChatId,
        text: clampChars(`${title}\n${content}`, 4000), // Telegram 上限 4096 字符
        disable_web_page_preview: true,
      }),
    });
    if (r.json && r.json.ok === true) return { ok: true };
    const err = (r.json && r.json.description) || `HTTP ${r.status || '?'}`;
    return this._fail(`Telegram: ${err}`);
  }

  async send(title, content) {
    const c = this.cfg();
    if (!this.ready(c)) return { ok: false, skipped: true };
    const titleLine = `【TeleAgent面板】${title}`;
    const text = `${titleLine}\n${content}`;
    try {
      switch (c.mode) {
        case 'app': return await this._sendApp(c, text);
        case 'webhook': return await this._sendWebhook(c, text);
        case 'bark': return await this._sendBark(c, titleLine, String(content));
        case 'serverchan': return await this._sendServerChan(c, titleLine, String(content));
        case 'pushplus': return await this._sendPushPlus(c, titleLine, String(content));
        case 'ntfy': return await this._sendNtfy(c, titleLine, String(content));
        case 'gotify': return await this._sendGotify(c, titleLine, String(content));
        case 'dingtalk': return await this._sendDingtalk(c, titleLine, String(content));
        case 'feishu': return await this._sendFeishu(c, titleLine, String(content));
        case 'telegram': return await this._sendTelegram(c, titleLine, String(content));
        default: return { ok: false, skipped: true };
      }
    } catch (e) {
      // 企业微信的 errmsg 可能很长（含 hint / from ip），截断后再进日志与面板提示
      const msg = String(e.message || e).slice(0, 300);
      this.log.warn('Notify', `推送异常: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  async event(key, title, content, cooldownMin) {
    const c = this.cfg();
    // 积分三类事件各有独立开关：关掉的直接跳过，不发请求、不写去重。
    // 只影响推送，领取/预警计算照常执行；手动「发测试消息」走 send() 不受影响。
    const kind = pointEventKind(key);
    if (kind && c.events[kind] === false) return { ok: false, skipped: true, disabled: true };
    // 冷却口径：配置里的「同一事件最短间隔」是下限，事件自身可以要求更长
    // （过期提醒 20 小时、重启/领取 60 分钟），取二者较大值。
    // 旧实现是 `cooldownMin ?? c.cooldownMin`：调用点只要传了值就完全绕开配置，
    // 面板上改冷却时间实际只影响掉线/拉起两条，其余永远按硬编码走。
    // 显式传 0 表示「不冷却」——只给「已拉起」这类必须立刻到达的状态恢复用。
    const own = cooldownMin == null ? null : Number(cooldownMin);
    const cdMin = own === 0 ? 0 : Math.max(c.cooldownMin, Number.isFinite(own) ? own : 0);
    const cd = cdMin * 60000;
    const now = this.now();
    // 成功按长冷却去重；失败只按 5 分钟短冷却防抖，且失败记录不落盘（重启后立刻重试）。
    // 旧实现在发送前就把 lastSent 落盘：一次网络抖动就让「重启失败/领取异常/掉线」
    // 等关键告警在整个冷却期内静默丢失（20 小时的过期提醒尤其致命）。
    const lastOk = this.lastSent[key];
    if (lastOk && now - lastOk < cd) return { ok: false, throttled: true };
    const lastFail = this._failed[key];
    // 去掉 !lastOk：曾成功过的事件在长冷却到期后连续失败时，同样要 5 分钟防抖，
    // 否则每次事件都会重打接口（成功时 _failed 已删除，不会误伤正常推送）。
    if (lastFail && now - lastFail < FAIL_RETRY_MS) return { ok: false, throttled: true };
    // 同一 key 的并发调用只放行一个（多账号/多定时器可能同时触发同一事件）
    if (this._inflight.has(key)) return { ok: false, throttled: true };
    this._inflight.add(key);
    try {
      const r = await this.send(title, content);
      if (r.ok) {
        delete this._failed[key];
        this.lastSent[key] = this.now();
        this._saveState();
        this.log.info('Notify', `已推送：${title}`);
      } else if (!r.skipped) {
        this._failed[key] = this.now();
      }
      return r;
    } finally {
      this._inflight.delete(key);
    }
  }

  reset(key) {
    if (key) {
      delete this.lastSent[key];
      delete this._failed[key];
    } else {
      this.lastSent = {};
      this._failed = {};
    }
    this._saveState();
  }

  // 按前缀清去重：换通知渠道时只让「过期提醒」可重推，
  // 其他事件（领取/重启/掉线/领取失败）的去重记录必须保留，
  // 否则保存一次通知设置就会把全部账号的提醒刷一遍。
  resetByPrefix(fragment) {
    const f = String(fragment || '');
    if (!f) return 0;
    let n = 0;
    for (const k of Object.keys(this.lastSent)) {
      // 用 includes 而非 startsWith：runtime 包装后的 key 是 `<账号id>:expire:<日期>`，
      // 「expire:」在中间，startsWith 永远匹配不到。
      if (k.includes(f)) { delete this.lastSent[k]; n++; }
    }
    for (const k of Object.keys(this._failed)) if (k.includes(f)) delete this._failed[k];
    if (n) this._saveState();
    return n;
  }

  // 改了 corpId/Secret 就必须丢掉旧 token，否则会用上一个应用/企业的 token 发到错的地方
  resetToken() {
    this.token = { value: '', expireAt: 0 };
  }
}

module.exports = Notifier;
module.exports.clampBytes = clampBytes;
module.exports.pointEventKind = pointEventKind;
