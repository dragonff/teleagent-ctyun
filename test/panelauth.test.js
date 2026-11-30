'use strict';
// 面板鉴权回归测试：模板占位密码、Cookie 名边界、Basic 通道失败节流
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const PanelAuth = require('../lib/panelauth');

function makeAuth(pass, user = 'admin') {
  const logs = [];
  const log = { info: (s, m) => logs.push(['info', m]), warn: (s, m) => logs.push(['warn', m]), error: (s, m) => logs.push(['error', m]) };
  const oldPass = process.env.TA_PANEL_PASSWORD;
  const oldUser = process.env.TA_PANEL_USER;
  process.env.TA_PANEL_PASSWORD = pass;
  process.env.TA_PANEL_USER = user;
  const pa = new PanelAuth({}, log);
  if (oldPass === undefined) delete process.env.TA_PANEL_PASSWORD; else process.env.TA_PANEL_PASSWORD = oldPass;
  if (oldUser === undefined) delete process.env.TA_PANEL_USER; else process.env.TA_PANEL_USER = oldUser;
  return { pa, logs };
}

test('正常密码：启用并可通过验证', () => {
  const { pa } = makeAuth('S3cret-pass');
  assert.strictEqual(pa.enabled, true);
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, true);
  assert.strictEqual(pa.verifyLogin('admin', 'wrong').ok, false);
});

test('模板占位密码被视为未设置（旧版会当成有效密码）', () => {
  const { pa, logs } = makeAuth('CHANGE-ME-strong-password');
  assert.strictEqual(pa.enabled, false, '模板密码不应启用认证');
  assert.strictEqual(pa.ignoredTemplatePassword, true);
  assert.ok(logs.some(([lv]) => lv === 'error'), '应打一条 error 日志提示');
});

test('Cookie 解析必须锚定到 cookie 名边界', () => {
  const { pa } = makeAuth('S3cret-pass');
  const exp = Date.now() + 60000;
  const sig = crypto.createHmac('sha256', pa._cookieKey).update(String(exp)).digest('hex');
  const okReq = { headers: { cookie: `foo=1; ta_panel=${exp}.${sig}; bar=2` } };
  assert.strictEqual(pa._verifyCookie(okReq), true, '正常 cookie 应通过');
  const badReq = { headers: { cookie: `xta_panel=${exp}.${sig}` } };
  assert.strictEqual(pa._verifyCookie(badReq), false, 'xta_panel= 不应被当成 ta_panel');
  const expiredReq = { headers: { cookie: `ta_panel=${Date.now() - 1000}.${sig}` } };
  assert.strictEqual(pa._verifyCookie(expiredReq), false, '过期 cookie 应拒绝');
});

test('Basic 与表单共用失败节流（旧版 Basic 可无限试）', () => {
  const { pa } = makeAuth('S3cret-pass');
  const basic = (pair) => `Basic ${Buffer.from(pair).toString('base64')}`;
  for (let i = 0; i < 8; i++) {
    assert.strictEqual(pa._verify({ headers: { authorization: basic('admin:wrong') } }), false);
  }
  assert.ok(pa._blockedFor() > 0, '连续失败 8 次后应进入锁定窗口');
  // 锁定期间即使密码正确也拒绝
  assert.strictEqual(pa._verify({ headers: { authorization: basic('admin:S3cret-pass') } }), false);
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, false);
});

// ---------- 面板内改账号密码 ----------
const silentLog = { info() {}, warn() {}, error() {} };
const withEnv = (env, fn) => {
  const keys = Object.keys(env);
  const old = {};
  for (const k of keys) { old[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return fn(); } finally { for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};

test('config.json 里的凭据优先于 env（面板内改完才能生效）', () => {
  const hash = crypto.createHash('sha256').update('boss:N3w-pass-2026').digest('hex');
  const pa = withEnv({ TA_PANEL_PASSWORD: 'S3cret-pass', TA_PANEL_USER: 'admin' },
    () => new PanelAuth({ panel: { user: 'boss', pass_hash: hash } }, silentLog));
  assert.strictEqual(pa.enabled, true);
  assert.strictEqual(pa.user, 'boss', '用户名应取自 config.json');
  assert.strictEqual(pa.verifyLogin('boss', 'N3w-pass-2026').ok, true);
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, false, 'env 里的旧密码不应再生效');
});

test('TA_PANEL_RESET=1 时忽略 config.json，改用 env（忘记密码的逃生口）', () => {
  const hash = crypto.createHash('sha256').update('boss:N3w-pass-2026').digest('hex');
  const pa = withEnv({ TA_PANEL_PASSWORD: 'S3cret-pass', TA_PANEL_USER: 'admin', TA_PANEL_RESET: '1' },
    () => new PanelAuth({ panel: { user: 'boss', pass_hash: hash } }, silentLog));
  assert.strictEqual(pa.user, 'admin');
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, true);
});

test('updateCredentials：改完新密码可登录、旧密码失效、旧会话 Cookie 失效', () => {
  const { pa } = makeAuth('S3cret-pass');
  const exp = Date.now() + 60000;
  const oldSig = crypto.createHmac('sha256', pa._cookieKey).update(String(exp)).digest('hex');
  const cookieReq = { headers: { cookie: `ta_panel=${exp}.${oldSig}` } };
  assert.strictEqual(pa._verifyCookie(cookieReq), true, '改之前旧会话有效');

  pa.updateCredentials('boss', 'N3w-pass-2026');
  assert.strictEqual(pa.user, 'boss');
  assert.strictEqual(pa.verifyLogin('boss', 'N3w-pass-2026').ok, true);
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, false);
  assert.strictEqual(pa._verifyCookie(cookieReq), false, '换密码后旧 Cookie 必须失效');

  // 重签后的 Cookie 应有效（模拟 server.js 立刻给当前会话发新票）
  const newSig = crypto.createHmac('sha256', pa._cookieKey).update(String(exp)).digest('hex');
  assert.strictEqual(pa._verifyCookie({ headers: { cookie: `ta_panel=${exp}.${newSig}` } }), true);
});

test('updateCredentials：拒绝过短密码、模板密码与非法用户名', () => {
  const { pa } = makeAuth('S3cret-pass');
  assert.throws(() => pa.updateCredentials('admin', 'short'), /至少 8 位/);
  assert.throws(() => pa.updateCredentials('admin', 'CHANGE-ME-strong-password'), /模板占位值/);
  assert.throws(() => pa.updateCredentials('', 'N3w-pass-2026'), /不能为空/);
  assert.throws(() => pa.updateCredentials('a:b', 'N3w-pass-2026'), /冒号/);
  assert.strictEqual(pa.verifyLogin('admin', 'S3cret-pass').ok, true, '校验失败不应改动原凭据');
});

// ---------- 未初始化（setup）模式 ----------
function newEmpty() {
  return withEnv({ TA_PANEL_PASSWORD: undefined, TA_PANEL_USER: undefined, TA_PANEL_PASSWORD_HASH: undefined, TA_PANEL_RESET: undefined },
    () => new PanelAuth({}, silentLog));
}

function mockRes() {
  const r = { code: 0, headers: {}, body: '' };
  r.writeHead = (code, headers) => { r.code = code; r.headers = headers || {}; };
  r.end = (b) => { if (b !== undefined) r.body = String(b); };
  return r;
}

test('完全不给凭据时进入「未初始化」状态，而不是空密码放行', () => {
  const pa = newEmpty();
  assert.strictEqual(pa.enabled, false);
  assert.strictEqual(pa.setupRequired, true);
  const r = pa.verifyLogin('', '');
  assert.strictEqual(r.ok, false, '空密码不能直通（旧版 verifyLogin 在未启用时返回 ok:true）');
  assert.strictEqual(r.setup, true);
});

test('未初始化：只放行 /setup 与其提交接口，其余页面 302 / 接口 401', () => {
  const pa = newEmpty();
  const page = mockRes();
  assert.strictEqual(pa.check({ method: 'GET', url: '/', headers: { accept: 'text/html' } }, page), false);
  assert.strictEqual(page.code, 302);
  assert.strictEqual(page.headers.location, '/setup');

  const api = mockRes();
  assert.strictEqual(pa.check({ method: 'POST', url: '/api/desktop/open', headers: {} }, api), false);
  assert.strictEqual(api.code, 401);
  assert.match(api.body, /setup_required/);

  assert.strictEqual(pa.check({ method: 'GET', url: '/setup', headers: {} }, mockRes()), true);
  assert.strictEqual(pa.check({ method: 'GET', url: '/setup.html?x=1', headers: {} }, mockRes()), true);
  assert.strictEqual(pa.check({ method: 'POST', url: '/api/panel/setup', headers: {} }, mockRes()), true);
  assert.strictEqual(pa.check({ method: 'POST', url: '/api/panel/login', headers: {} }, mockRes()), false);
});

test('首次初始化后 setupRequired 关闭，同一会话立即生效', () => {
  const pa = newEmpty();
  pa.updateCredentials('boss', 'N3w-pass-2026');
  assert.strictEqual(pa.enabled, true);
  assert.strictEqual(pa.setupRequired, false);
  assert.strictEqual(pa.verifyLogin('boss', 'N3w-pass-2026').ok, true);

  const r = mockRes();
  assert.strictEqual(pa.check({ method: 'GET', url: '/setup', headers: { accept: 'text/html' } }, r), false, '初始化后 /setup 不再放行');
  assert.strictEqual(r.code, 302);
  assert.strictEqual(r.headers.location, '/login');
});

test('未初始化时 Cookie/Basic 都不能绕过（没有 hash 可比）', () => {
  const pa = newEmpty();
  const exp = Date.now() + 60000;
  const sig = crypto.createHmac('sha256', pa._cookieKey).update(String(exp)).digest('hex');
  assert.strictEqual(pa._verifyCookie({ headers: { cookie: `ta_panel=${exp}.${sig}` } }), false,
    '未初始化时密钥是固定值，任何人都能伪造签名 ⇒ 必须直接判否');
  assert.strictEqual(pa._verify({ headers: { authorization: `Basic ${Buffer.from('admin:any').toString('base64')}` } }), false);

  const r = mockRes();
  pa.check({ method: 'GET', url: '/', headers: { accept: 'text/html', cookie: `ta_panel=${exp}.${sig}` } }, r);
  assert.strictEqual(r.code, 302, '未初始化时任何请求都挡回 /setup');
  assert.strictEqual(r.headers.location, '/setup');
});

test('isPrivateAddr：只认本机/内网', () => {
  const ok = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.1.5', '10.0.0.2', '172.17.0.1', '172.31.255.254', '169.254.1.1', 'fd00::1', 'fe80::1'];
  const bad = ['8.8.8.8', '1.1.1.1', '::ffff:203.0.113.9', '172.32.0.1', '172.15.0.1', '11.0.0.1', ''];
  for (const ip of ok) assert.strictEqual(PanelAuth.isPrivateAddr(ip), true, `${ip} 应判为内网`);
  for (const ip of bad) assert.strictEqual(PanelAuth.isPrivateAddr(ip), false, `${ip} 应判为公网`);
});

// ---------- 口令哈希强度 ----------
test('新设密码用带盐 scrypt 存储，且同一密码两次的哈希不同', () => {
  const { pa } = makeAuth('S3cret-pass');
  const h1 = pa.updateCredentials('boss', 'N3w-pass-2026');
  assert.match(h1, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/, '应存 scrypt$盐$哈希');
  assert.strictEqual(pa.legacyHash, false);
  assert.strictEqual(pa.verifyLogin('boss', 'N3w-pass-2026').ok, true);
  const h2 = pa.updateCredentials('boss', 'N3w-pass-2026');
  assert.notStrictEqual(h1, h2, '每次都要换新盐（否则相同密码哈希相同，可批量比对）');
  assert.strictEqual(pa.verifyLogin('boss', 'N3w-pass-2026').ok, true);
});

test('旧版无盐 sha256 记录仍能登录（升级不锁人），改密码后自动升级为 scrypt', () => {
  const legacy = crypto.createHash('sha256').update('boss:Old-pass-2026').digest('hex');
  const pa = withEnv({ TA_PANEL_PASSWORD: undefined, TA_PANEL_USER: undefined, TA_PANEL_PASSWORD_HASH: undefined, TA_PANEL_RESET: undefined },
    () => new PanelAuth({ panel: { user: 'boss', pass_hash: legacy } }, silentLog));
  assert.strictEqual(pa.enabled, true);
  assert.strictEqual(pa.legacyHash, true, '应标记为旧版哈希');
  assert.strictEqual(pa.verifyLogin('boss', 'Old-pass-2026').ok, true, '旧哈希必须还能登录');
  assert.strictEqual(pa.verifyLogin('boss', 'wrong').ok, false);

  const upgraded = pa.updateCredentials('boss', 'N3w-pass-2026');
  assert.match(upgraded, /^scrypt\$/);
  assert.strictEqual(pa.legacyHash, false);
  assert.strictEqual(pa.verifyLogin('boss', 'Old-pass-2026').ok, false, '改完旧密码失效');
});

test('isStoredHash：只认 64 位 hex 与 scrypt 格式', () => {
  assert.strictEqual(PanelAuth.isStoredHash(crypto.createHash('sha256').update('a:b').digest('hex')), true);
  assert.strictEqual(PanelAuth.isStoredHash('scrypt$' + 'a'.repeat(32) + '$' + 'b'.repeat(64)), true);
  assert.strictEqual(PanelAuth.isStoredHash(''), false);
  assert.strictEqual(PanelAuth.isStoredHash('admin:123'), false);
  assert.strictEqual(PanelAuth.isStoredHash('scrypt$short$' + 'b'.repeat(64)), false);
});

// ---------- 首次初始化：反代场景必须要有 TA_SETUP_TOKEN ----------
const noEnvToken = { TA_SETUP_TOKEN: undefined };

test('反代请求没有 TA_SETUP_TOKEN → 初始化必须被拒（否则可经 nginx/隧道抢占管理员）', () => {
  const pick = (r) => { const s = PanelAuth.setupTokenState(r); return { required: s.required, blocked: s.blocked }; };
  withEnv(noEnvToken, () => {
    // 经反代：socket 地址只是 127.0.0.1，带转发头就必须拒绝
    assert.deepStrictEqual(pick({ headers: { 'x-forwarded-for': '203.0.113.9' } }), { required: true, blocked: true });
    assert.deepStrictEqual(pick({ headers: { 'x-real-ip': '203.0.113.9' } }), { required: true, blocked: true });
    assert.deepStrictEqual(pick({ headers: { 'cf-connecting-ip': '203.0.113.9' } }), { required: true, blocked: true });
    // 直连内网：保持原有的「内网来源即可」
    assert.deepStrictEqual(pick({ headers: {} }), { required: false, blocked: false });
  });
});

test('设了 TA_SETUP_TOKEN → 直连与反代都必须填口令（且不再 blocked）', () => {
  const pick = (r) => { const s = PanelAuth.setupTokenState(r); return { required: s.required, blocked: s.blocked }; };
  withEnv({ TA_SETUP_TOKEN: 'setup-secret-1' }, () => {
    assert.deepStrictEqual(pick({ headers: {} }), { required: true, blocked: false });
    assert.deepStrictEqual(pick({ headers: { 'x-forwarded-for': '203.0.113.9' } }), { required: true, blocked: false });
  });
  withEnv({ TA_SETUP_TOKEN: '' }, () => {
    assert.strictEqual(PanelAuth.setupTokenState({ headers: {} }).required, false, '空字符串等于没设');
  });
});

test('snapshot/restore 可在写盘失败后整份回滚凭据与 Cookie 密钥', () => {
  const pa = new PanelAuth({}, silentLog);
  const before = pa.snapshot();
  pa.updateCredentials('newboss', 'new-password-123');
  assert.strictEqual(pa.user, 'newboss');
  assert.notStrictEqual(pa.hash, before.hash);
  const cookieKey = pa._cookieKey;
  pa.restore(before);
  assert.strictEqual(pa.user, before.user);
  assert.strictEqual(pa.hash, before.hash);
  assert.strictEqual(pa.setupRequired, before.setupRequired);
  assert.strictEqual(pa._cookieKey, before._cookieKey);
  assert.notStrictEqual(pa._cookieKey, cookieKey);
});
