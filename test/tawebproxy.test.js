// 官方 AI 页面免登录直开代理：路径映射、账号隔离、Cookie 注入与响应改写
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../lib/tawebproxy');

const mkRes = () => {
  const out = { status: 0, headers: {}, body: null, destroyed: false, ended: false };
  out.writeHead = (s, h) => { out.status = s; out.headers = Object.assign({}, h); };
  out.end = (b) => { out.body = b; out.ended = true; };
  out.destroy = () => { out.destroyed = true; };
  return out;
};

const mkAccounts = (dir) => ({
  meta: (id) => (id === 'aaa' || id === 'bbb' ? { id } : null),
  dirOf: (id) => path.join(dir, id),
});

test('mapTarget：把 /go/<id>/... 映射到官方域，并保留查询串', () => {
  assert.equal(P.mapTarget('/go/aaa/teleagent', '?x=1', '/teleagent'), 'https://agent.teleai.com.cn/teleagent?x=1');
  assert.equal(P.mapTarget('/go/aaa/teleagent', '', '/teleagent-manager/v1/instance/list'),
    'https://agent.teleai.com.cn/teleagent-manager/v1/instance/list');
});

test('injectHtml：注入账号路径 Cookie 与请求改写钩子，静态根路径加前缀，CDN 绝对地址不动', () => {
  const html = '<html><head><link rel="icon" href="/teleagent-static/favicon.png">'
    + '<script src="https://cdn-ta.teleai.com.cn/assets/app.js"></script></head><body></body></html>';
  const out = P.injectHtml('/go/aaa', 'JWT_A', html);
  assert.ok(out.includes('operationToken="+J'));
  assert.ok(out.includes('J="JWT_A"'));
  assert.ok(out.includes('B="/go/aaa"'));
  assert.ok(out.includes('";path="+B'));
  assert.ok(out.includes('href="/go/aaa/teleagent-static/favicon.png"'));
  assert.ok(out.includes('src="https://cdn-ta.teleai.com.cn/assets/app.js"'), 'CDN 资源不应被改写');
  assert.ok(out.indexOf('<script>') < out.indexOf('</head>'));
});

test('rewriteScript：官方绝对 API 基址改为本账号代理前缀', () => {
  assert.equal(P.rewriteScript('/go/bbb', 'co="https://agent.teleai.com.cn/superCowork/sapi"'),
    'co="/go/bbb/superCowork/sapi"');
  assert.equal(P.rewriteScript('/go/bbb', 'window.WebSocket("wss://other.example.com")'),
    'window.WebSocket("wss://other.example.com")');
});

test('rewriteLocation：官方重定向改写，面板保留路径不动', () => {
  assert.equal(P.rewriteLocation('/go/aaa', 'https://agent.teleai.com.cn/teleagent'), '/go/aaa/teleagent');
  assert.equal(P.rewriteLocation('/go/aaa', '/login'), '/login');
  assert.equal(P.rewriteLocation('/go/aaa', 'https://cdn-ta.teleai.com.cn/a.js'), 'https://cdn-ta.teleai.com.cn/a.js');
});

test('handle：非 /go/ 路径不接管；未知账号 404；缺失 jwt 503', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-'));
  const proxy = P.create({ accounts: mkAccounts(dir), log: null });
  const r0 = mkRes();
  assert.equal(await proxy.handle({ method: 'GET', headers: {} }, r0, new URL('/api/status', 'http://x')), false);
  const r1 = mkRes();
  assert.equal(await proxy.handle({ method: 'GET', headers: {} }, r1, new URL('/go/nope/teleagent', 'http://x')), true);
  assert.equal(r1.status, 404);
  const r2 = mkRes();
  assert.equal(await proxy.handle({ method: 'GET', headers: {} }, r2, new URL('/go/aaa/teleagent', 'http://x')), true);
  assert.equal(r2.status, 503);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('handle：按账号注入各自 jwt，隔离 Cookie 路径，HTML/JS 改写且过滤敏感响应头', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-'));
  fs.mkdirSync(path.join(dir, 'aaa')); fs.mkdirSync(path.join(dir, 'bbb'));
  fs.writeFileSync(path.join(dir, 'aaa', 'jwt.txt'), 'JWT_A\n');
  fs.writeFileSync(path.join(dir, 'bbb', 'jwt.txt'), 'JWT_B\n');
  const proxy = P.create({ accounts: mkAccounts(dir), log: null });
  const origFetch = global.fetch;
  const seen = [];
  global.fetch = async (target, opt) => {
    seen.push({ target, opt });
    if (target.endsWith('.js')) {
      return new Response('var api="https://agent.teleai.com.cn/superCowork/sapi";', {
        status: 200, headers: { 'content-type': 'application/javascript' },
      });
    }
    return new Response('<html><head></head><body>ok</body></html>', {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'acw_tc=SHOULD_NOT_PASS',
        'content-length': '39',
        'x-frame-options': 'DENY',
        'cache-control': 'public, max-age=600',
      },
    });
  };
  try {
    for (const [id, jwt] of [['aaa', 'JWT_A'], ['bbb', 'JWT_B']]) {
      const r = mkRes();
      const hit = await proxy.handle(
        { method: 'GET', headers: { cookie: 'operationToken=OTHER; ta_panel=panel', host: '192.168.10.101:8590' } },
        r, new URL('/go/' + id + '/teleagent', 'http://x'),
      );
      assert.equal(hit, true);
      assert.equal(r.status, 200);
      assert.ok(r.body.includes('J=' + JSON.stringify(jwt)), '注入对应账号 jwt');
      assert.ok(r.body.includes('B=' + JSON.stringify('/go/' + id)), 'Cookie 路径按账号隔离');
      assert.equal(r.headers['set-cookie'], undefined, '上游 set-cookie 不能透传');
      assert.equal(r.headers['x-frame-options'], undefined);
      assert.equal(r.headers['cache-control'], 'no-store', '含 jwt 的 HTML 禁止缓存');
      const last = seen[seen.length - 1];
      assert.equal(last.target, 'https://agent.teleai.com.cn/teleagent');
      assert.equal(last.opt.headers.cookie, 'operationToken=' + jwt);
      assert.equal(last.opt.headers.origin, 'https://agent.teleai.com.cn');
    }
    const rjs = mkRes();
    await proxy.handle({ method: 'GET', headers: {} }, rjs, new URL('/go/aaa/app.js', 'http://x'));
    assert.equal(rjs.body, 'var api="/go/aaa/superCowork/sapi";');
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server 集成：/go/ 路由不阻断面板其它接口', async () => {
  const net = require('net');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-srv-'));
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      TA_DATA_DIR: dir, TA_OFFLINE: '1', PORT: String(port),
      TA_HOST: '127.0.0.1', TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'Test-pass-123',
    }),
    stdio: 'ignore',
  });
  const base = 'http://127.0.0.1:' + port;
  try {
    let r = null;
    for (let i = 0; i < 60; i++) {
      try { r = await fetch(base + '/api/panel/setup'); if (r.status < 500) break; } catch {}
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(r.status, 200, '面板接口必须正常响应');
    const auth = 'Basic ' + Buffer.from('admin:Test-pass-123').toString('base64');
    const g = await fetch(base + '/go/nope/teleagent', { headers: { Authorization: auth } });
    assert.equal(g.status, 404, '未知账号应返回 404');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((res) => { const t = setTimeout(res, 3000); child.once('exit', () => { clearTimeout(t); res(); }); child.kill(); });
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hook 与 JSON 响应：运行时下发的绝对官方域也必须收进本账号代理', async () => {
  const hook = P.hookScript('/go/aaa', 'JWT_A');
  assert.ok(hook.includes('a.origin==="https://agent.teleai.com.cn"'), 'hook 需拦截绝对官方域');
  assert.ok(hook.includes('return B+a.pathname+a.search+a.hash'), '绝对官方域需改写为本账号前缀');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-'));
  fs.mkdirSync(path.join(dir, 'aaa'));
  fs.writeFileSync(path.join(dir, 'aaa', 'jwt.txt'), 'JWT_A\n');
  const proxy = P.create({ accounts: mkAccounts(dir), log: null });
  const origFetch = global.fetch;
  global.fetch = async () => new Response(
    JSON.stringify({ serverUrl: 'https://agent.teleai.com.cn/superCowork/sapi' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  try {
    const r = mkRes();
    await proxy.handle({ method: 'GET', headers: {} }, r, new URL('/go/aaa/config.json', 'http://x'));
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).serverUrl, '/go/aaa/superCowork/sapi');
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
