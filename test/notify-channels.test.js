// 多渠道推送测试：Bark / Server酱 / PushPlus / ntfy / Gotify / 钉钉 / 飞书 / Telegram
// 重点覆盖：请求地址与载荷、签名参数、成功/失败判定、域名白名单、缺配置跳过、配置归一化校验。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const Notifier = require('../lib/notify');
const S = require('../lib/settings');

const silentLog = { info() {}, warn() {}, error() {} };
const NOW = 1700000000000;

// 返回 {status, ok, text} 的 fetch 替身（Notifier._call 优先读 text）
function fakeCall(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    const r = handler(String(url), init || {}, calls) || {};
    const status = r.status == null ? 200 : r.status;
    const text = r.text != null ? r.text : JSON.stringify(r.json == null ? {} : r.json);
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  fn.calls = calls;
  return fn;
}

function mk(notify, fetchImpl) {
  return new Notifier(
    { notify: Object.assign({ enabled: true }, notify) },
    silentLog,
    { fetchImpl, now: () => NOW }
  );
}

// ---------- Bark ----------

test('Bark：默认官方地址 POST /push，带 device_key / title / body', async () => {
  const f = fakeCall(() => ({ json: { code: 200, message: 'success' } }));
  const n = mk({ mode: 'bark', barkKey: 'DEVKEY' }, f);
  const r = await n.send('掉线告警', '实例已离线');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(f.calls[0].url, 'https://api.day.app/push');
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.device_key, 'DEVKEY');
  assert.match(body.title, /^【TeleAgent面板】掉线告警$/);
  assert.strictEqual(body.body, '实例已离线');
});

test('Bark：自建地址去尾斜杠，失败带出 message', async () => {
  const f = fakeCall(() => ({ status: 400, json: { code: 400, message: 'device not exist' } }));
  const n = mk({ mode: 'bark', barkUrl: 'http://192.168.1.9:8080/', barkKey: 'K' }, f);
  const r = await n.send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(f.calls[0].url, 'http://192.168.1.9:8080/push');
  assert.match(r.error, /device not exist/);
});

test('Bark：缺少 Key 直接跳过，不发请求', async () => {
  const f = fakeCall(() => ({ json: { code: 200 } }));
  const r = await mk({ mode: 'bark' }, f).send('T', 'C');
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(f.calls.length, 0);
});

// ---------- Server酱 ----------

test('Server酱：POST sctapi.ftqq.com/{key}.send，表单带 title/desp 且标题 ≤32 字符', async () => {
  const f = fakeCall(() => ({ json: { code: 0, message: 'success' } }));
  const n = mk({ mode: 'serverchan', serverchanKey: 'SCT123456Tabc' }, f);
  const r = await n.send('一个特别长的通知标题用来验证三十二个字符的截断逻辑是否生效', '正文内容');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, 'https://sctapi.ftqq.com/SCT123456Tabc.send');
  assert.match(f.calls[0].init.headers['Content-Type'], /x-www-form-urlencoded/);
  const form = new URLSearchParams(f.calls[0].init.body);
  assert.ok(Array.from(form.get('title')).length <= 32, 'title 不能超过 32 字符');
  assert.strictEqual(form.get('desp'), '正文内容');
});

test('Server酱：code 非 0 判失败并带出 message', async () => {
  const f = fakeCall(() => ({ json: { code: 40001, message: 'bad sendkey' } }));
  const r = await mk({ mode: 'serverchan', serverchanKey: 'SCTbad' }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /bad sendkey/);
});

// ---------- PushPlus ----------

test('PushPlus：POST /send，JSON 带 token/title/content/template=txt', async () => {
  const f = fakeCall(() => ({ json: { code: 200, msg: '请求成功' } }));
  const n = mk({ mode: 'pushplus', pushplusToken: 'PPTOKEN' }, f);
  const r = await n.send('积分到期', '明天过期');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, 'https://www.pushplus.plus/send');
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.token, 'PPTOKEN');
  assert.match(body.title, /TeleAgent面板/);
  assert.strictEqual(body.content, '明天过期');
  assert.strictEqual(body.template, 'txt');
});

test('PushPlus：code 非 200 判失败（如 token 无效）', async () => {
  const f = fakeCall(() => ({ json: { code: 903, msg: '无效的用户token' } }));
  const r = await mk({ mode: 'pushplus', pushplusToken: 'BAD' }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /无效的用户token/);
});

// ---------- ntfy ----------

test('ntfy：默认 ntfy.sh JSON 发布，带 topic/title/message；有 token 时带 Bearer', async () => {
  const f = fakeCall(() => ({ json: { id: 'abc' } }));
  const n = mk({ mode: 'ntfy', ntfyTopic: 'teleagent', ntfyToken: 'tk_secret' }, f);
  const r = await n.send('重启完成', '实例已恢复');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, 'https://ntfy.sh');
  assert.strictEqual(f.calls[0].init.headers.Authorization, 'Bearer tk_secret');
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.topic, 'teleagent');
  assert.match(body.title, /^【TeleAgent面板】重启完成$/);
  assert.strictEqual(body.message, '实例已恢复');
});

test('ntfy：自建地址可用；非 2xx 判失败并带出错误', async () => {
  const f = fakeCall(() => ({ status: 403, json: { error: 'forbidden' } }));
  const r = await mk({ mode: 'ntfy', ntfyUrl: 'https://ntfy.example.com/', ntfyTopic: 't' }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(f.calls[0].url, 'https://ntfy.example.com');
  assert.match(r.error, /forbidden/);
});

test('ntfy：缺 Topic 直接跳过', async () => {
  const f = fakeCall(() => ({ json: { id: 'x' } }));
  const r = await mk({ mode: 'ntfy', ntfyUrl: 'https://ntfy.sh' }, f).send('T', 'C');
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(f.calls.length, 0);
});

// ---------- Gotify ----------

test('Gotify：POST {base}/message?token=…，JSON 带 title/message/priority', async () => {
  const f = fakeCall(() => ({ json: { id: 1 } }));
  const n = mk({ mode: 'gotify', gotifyUrl: 'http://10.0.0.5:8080/', gotifyToken: 'APPTOK' }, f);
  const r = await n.send('保活异常', '第 3 轮失败');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, 'http://10.0.0.5:8080/message?token=APPTOK');
  const body = JSON.parse(f.calls[0].init.body);
  assert.match(body.title, /保活异常/);
  assert.strictEqual(body.message, '第 3 轮失败');
  assert.strictEqual(typeof body.priority, 'number');
});

test('Gotify：缺服务器地址或 Token 跳过；HTTP 401 判失败', async () => {
  const f = fakeCall(() => ({ status: 401, json: { error: 'Unauthorized' } }));
  assert.strictEqual((await mk({ mode: 'gotify', gotifyUrl: 'http://x', gotifyToken: '' }, f).send('T', 'C')).skipped, true);
  assert.strictEqual((await mk({ mode: 'gotify', gotifyUrl: '', gotifyToken: 'T' }, f).send('T', 'C')).skipped, true);
  const r = await mk({ mode: 'gotify', gotifyUrl: 'http://x', gotifyToken: 'T' }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Unauthorized/);
});

// ---------- 钉钉 ----------

test('钉钉：POST webhook，text 消息带统一前缀；加签时 URL 带 timestamp 与 HMAC 签名', async () => {
  const f = fakeCall(() => ({ json: { errcode: 0, errmsg: 'ok' } }));
  const hook = 'https://oapi.dingtalk.com/robot/send?access_token=abc';
  const n = mk({ mode: 'dingtalk', dingtalkWebhook: hook, dingtalkSecret: 'SECtest' }, f);
  const r = await n.send('掉线', '实例离线');
  assert.strictEqual(r.ok, true);
  const u = new URL(f.calls[0].url);
  assert.strictEqual(u.origin + u.pathname, 'https://oapi.dingtalk.com/robot/send');
  assert.strictEqual(u.searchParams.get('access_token'), 'abc');
  assert.strictEqual(u.searchParams.get('timestamp'), String(NOW));
  const expect = crypto.createHmac('sha256', 'SECtest').update(`${NOW}\nSECtest`).digest('base64');
  assert.strictEqual(u.searchParams.get('sign'), expect);
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.msgtype, 'text');
  assert.match(body.text.content, /^【TeleAgent面板】掉线\n实例离线$/);
});

test('钉钉：未配加签时不带 sign；errcode 非 0 判失败', async () => {
  const f = fakeCall(() => ({ json: { errcode: 310000, errmsg: 'keywords not in content' } }));
  const hook = 'https://oapi.dingtalk.com/robot/send?access_token=abc';
  const r = await mk({ mode: 'dingtalk', dingtalkWebhook: hook }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(new URL(f.calls[0].url).searchParams.has('sign'), false);
  assert.match(r.error, /keywords not in content/);
});

test('钉钉：非官方域名 webhook 被发送层拒绝（不依赖配置归一化）', async () => {
  const f = fakeCall(() => ({ json: { errcode: 0 } }));
  const r = await mk({ mode: 'dingtalk', dingtalkWebhook: 'https://evil.example/robot/send?access_token=x' }, f).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /oapi\.dingtalk\.com/);
  assert.strictEqual(f.calls.length, 0);
});

// ---------- 飞书 ----------

test('飞书：POST webhook，签名时 body 带 timestamp/sign；code=0 判成功', async () => {
  const f = fakeCall(() => ({ json: { code: 0, msg: 'success' } }));
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/xyz';
  const n = mk({ mode: 'feishu', feishuWebhook: hook, feishuSecret: 'FSSEC' }, f);
  const r = await n.send('重启', '已完成');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, hook);
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.msg_type, 'text');
  assert.match(body.content.text, /^【TeleAgent面板】重启\n已完成$/);
  const ts = Math.floor(NOW / 1000);
  assert.strictEqual(body.timestamp, String(ts));
  const expect = crypto.createHmac('sha256', `${ts}\nFSSEC`).update('').digest('base64');
  assert.strictEqual(body.sign, expect);
});

test('飞书：兼容旧版 StatusCode=0；code 非 0 判失败；拒绝非官方域名', async () => {
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/xyz';
  const okOld = fakeCall(() => ({ json: { StatusCode: 0, StatusMessage: 'success' } }));
  assert.strictEqual((await mk({ mode: 'feishu', feishuWebhook: hook }, okOld).send('T', 'C')).ok, true);
  const fail = fakeCall(() => ({ json: { code: 19021, msg: 'sign match fail' } }));
  const r = await mk({ mode: 'feishu', feishuWebhook: hook, feishuSecret: 'bad' }, fail).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /sign match fail/);
  const evil = fakeCall(() => ({ json: { code: 0 } }));
  const r2 = await mk({ mode: 'feishu', feishuWebhook: 'https://evil.example/open-apis/bot/v2/hook/x' }, evil).send('T', 'C');
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(evil.calls.length, 0);
});

// ---------- Telegram ----------

test('Telegram：POST api.telegram.org/bot{token}/sendMessage，带 chat_id 与禁用预览', async () => {
  const f = fakeCall(() => ({ json: { ok: true, result: {} } }));
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const n = mk({ mode: 'telegram', telegramToken: token, telegramChatId: '-100123456' }, f);
  const r = await n.send('积分到期', '100 分即将过期');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(f.calls[0].url, `https://api.telegram.org/bot${token}/sendMessage`);
  const body = JSON.parse(f.calls[0].init.body);
  assert.strictEqual(body.chat_id, '-100123456');
  assert.match(body.text, /^【TeleAgent面板】积分到期\n100 分即将过期$/);
  assert.strictEqual(body.disable_web_page_preview, true);
});

test('Telegram：ok=false 带出 description；超长文本按 4096 字符截断', async () => {
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const fail = fakeCall(() => ({ status: 401, json: { ok: false, description: 'Unauthorized' } }));
  const r = await mk({ mode: 'telegram', telegramToken: token, telegramChatId: '1' }, fail).send('T', 'C');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Unauthorized/);

  const big = fakeCall(() => ({ json: { ok: true } }));
  await mk({ mode: 'telegram', telegramToken: token, telegramChatId: '@mychan' }, big).send('T', '中'.repeat(5000));
  const body = JSON.parse(big.calls[0].init.body);
  assert.ok(Array.from(body.text).length <= 4096);
  assert.strictEqual(body.chat_id, '@mychan');
});

test('Telegram：Token/Chat ID 缺失则跳过；非法 Token 在发送层拦截', async () => {
  const f = fakeCall(() => ({ json: { ok: true } }));
  assert.strictEqual((await mk({ mode: 'telegram', telegramToken: '', telegramChatId: '1' }, f).send('T', 'C')).skipped, true);
  assert.strictEqual((await mk({ mode: 'telegram', telegramToken: '123456:ok', telegramChatId: '' }, f).send('T', 'C')).skipped, true);
  const bad = await mk({ mode: 'telegram', telegramToken: 'bad/token', telegramChatId: '1' }, f).send('T', 'C');
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /Token 格式不对/);
  assert.strictEqual(f.calls.length, 0);
});

// ---------- 配置归一化 ----------

test('normalizeNotify：新渠道字段按格式清洗，非法值清空、未知 mode 回落 webhook', () => {
  assert.strictEqual(S.normalizeNotify({ mode: 'nope' }).mode, 'webhook');
  assert.strictEqual(S.normalizeNotify({ mode: 'bark' }).mode, 'bark');
  // 自建地址允许 http，拒绝非 http(s) 与带账号密码
  assert.strictEqual(S.normalizeNotify({ barkUrl: 'http://192.168.1.5:8080/' }).barkUrl, 'http://192.168.1.5:8080');
  assert.strictEqual(S.normalizeNotify({ barkUrl: 'javascript:alert(1)' }).barkUrl, '');
  assert.strictEqual(S.normalizeNotify({ gotifyUrl: 'http://u:p@host' }).gotifyUrl, '');
  // 钉钉 / 飞书只认官方域名 https
  assert.strictEqual(S.normalizeNotify({ dingtalkWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x' }).dingtalkWebhook,
    'https://oapi.dingtalk.com/robot/send?access_token=x');
  assert.strictEqual(S.normalizeNotify({ dingtalkWebhook: 'http://oapi.dingtalk.com/robot/send?access_token=x' }).dingtalkWebhook, '');
  assert.strictEqual(S.normalizeNotify({ dingtalkWebhook: 'https://evil.com/robot/send?x=1' }).dingtalkWebhook, '');
  assert.strictEqual(S.normalizeNotify({ feishuWebhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/x' }).feishuWebhook,
    'https://open.feishu.cn/open-apis/bot/v2/hook/x');
  assert.strictEqual(S.normalizeNotify({ feishuWebhook: 'https://evil.com/open-apis/bot/v2/hook/x' }).feishuWebhook, '');
  // ntfy topic / Telegram token 与 chat id
  assert.strictEqual(S.normalizeNotify({ ntfyTopic: 'bad topic!' }).ntfyTopic, '');
  assert.strictEqual(S.normalizeNotify({ ntfyTopic: 'ok_topic-1' }).ntfyTopic, 'ok_topic-1');
  const tg = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  assert.strictEqual(S.normalizeNotify({ telegramToken: tg }).telegramToken, tg);
  assert.strictEqual(S.normalizeNotify({ telegramToken: 'bad token' }).telegramToken, '');
  assert.strictEqual(S.normalizeNotify({ telegramChatId: '@mychan' }).telegramChatId, '@mychan');
  assert.strictEqual(S.normalizeNotify({ telegramChatId: '-100123' }).telegramChatId, '-100123');
  assert.strictEqual(S.normalizeNotify({ telegramChatId: 'abc def' }).telegramChatId, '');
  // 密钥含空白字符一律判非法（防止粘贴时带换行/空格）
  assert.strictEqual(S.normalizeNotify({ barkKey: 'key with space' }).barkKey, '');
  assert.strictEqual(S.normalizeNotify({ barkKey: 'DEVKEY' }).barkKey, 'DEVKEY');
});

test('normalizeNotify：老配置（只有 mode=webhook / app）行为不变', () => {
  const old = S.normalizeNotify({ enabled: true, mode: 'webhook', wecomWebhook: 'https://qyapi.weixin.qq.com/h?k=1' });
  assert.strictEqual(old.mode, 'webhook');
  assert.strictEqual(old.wecomWebhook, 'https://qyapi.weixin.qq.com/h?k=1');
  assert.strictEqual(old.barkKey, '');
  const app = S.normalizeNotify({ enabled: true, mode: 'app', corpId: 'ww123456', corpSecret: 'secret123', agentId: 1000002 });
  assert.strictEqual(app.mode, 'app');
  assert.strictEqual(app.agentId, 1000002);
});
