// 官方 AI 页面免登录直开代理：路径映射、账号隔离、Cookie 注入与响应改写
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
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

test('mapTarget：把子路径映射到官方域，并保留查询串', () => {
  assert.equal(P.mapTarget('/teleagent', '?x=1'), 'https://agent.teleai.com.cn/teleagent?x=1');
  assert.equal(P.mapTarget('/teleagent-manager/v1/instance/list', ''),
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
    const up = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write('GET /go/aaa/superCowork/sapi/asr HTTP/1.1\r\nHost: 127.0.0.1:' + port
          + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      let buf = '';
      s.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('\r\n\r\n')) { s.destroy(); resolve(buf.split('\r\n')[0]); } });
      s.on('error', () => resolve('ERR'));
    });
    assert.equal(up, 'HTTP/1.1 401 Unauthorized', 'upgrade 必须经面板鉴权，且不是默认 400');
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

test('rewriteJsonText / rewriteLocation：只改写官方 API 基址，业务外链与协议相对地址不动', () => {
  const json = JSON.stringify({
    api: 'https://agent.teleai.com.cn/superCowork/sapi',
    origin: 'https://agent.teleai.com.cn',
    page: 'https://agent.teleai.com.cn/teleagent?x=1',
    share: 'https://agent.teleai.com.cn/activity/share/123',
    cdn: 'https://cdn-ta.teleai.com.cn/a.js',
  });
  const out = JSON.parse(P.rewriteJsonText('/go/aaa', json));
  assert.equal(out.api, '/go/aaa/superCowork/sapi');
  assert.equal(out.origin, '/go/aaa');
  assert.equal(out.page, '/go/aaa/teleagent?x=1');
  assert.equal(out.share, 'https://agent.teleai.com.cn/activity/share/123', '业务外链不能误改');
  assert.equal(out.cdn, 'https://cdn-ta.teleai.com.cn/a.js');
  assert.equal(P.rewriteLocation('/go/aaa', '//cdn-ta.teleai.com.cn/a.js'), '//cdn-ta.teleai.com.cn/a.js');
  assert.equal(P.rewriteLocation('/go/aaa', 'https://agent.teleai.com.cn/teleagent'), '/go/aaa/teleagent');
});

test('hookScript 生成脚本：URL 对象、绝对官方域、面板前缀与 WebSocket 改写', () => {
  const vm = require('vm');
  const hook = P.hookScript('/go/aaa', 'JWT_A');
  const calls = [];
  const ctx = {
    URL, JSON, Request: function Request(u) { this.url = u; },
    location: { href: 'http://192.168.10.101:8590/go/aaa/teleagent', origin: 'http://192.168.10.101:8590', host: '192.168.10.101:8590', protocol: 'http:' },
    document: { cookie: '' },
    window: {
      fetch(i) { calls.push(typeof i === 'string' ? i : i.url); return Promise.resolve(); },
      WebSocket: function WS(u) { calls.push('WS:' + u); },
    },
    XMLHttpRequest: { prototype: { open() {} } },
  };
  vm.runInNewContext(hook.slice(8, -9), ctx);
  assert.ok(ctx.document.cookie.includes('operationToken=JWT_A'));
  assert.ok(ctx.document.cookie.includes('path=/go/aaa'));
  ctx.window.fetch('https://agent.teleai.com.cn/superCowork/sapi/x');
  ctx.window.fetch(new URL('https://agent.teleai.com.cn/superCowork/sapi/y'));
  ctx.window.fetch('/teleagent-manager/v1/instance/list');
  ctx.window.fetch('/api/status');
  ctx.window.WebSocket('wss://agent.teleai.com.cn/superCowork/sapi/asr');
  assert.deepEqual(calls, [
    '/go/aaa/superCowork/sapi/x',
    '/go/aaa/superCowork/sapi/y',
    '/go/aaa/teleagent-manager/v1/instance/list',
    '/api/status',
    'WS:ws://192.168.10.101:8590/go/aaa/superCowork/sapi/asr',
  ]);
});

test('handleUpgrade：按账号注入 token，双向透传帧，鉴权/未知账号/缺 jwt 正确拒绝', async () => {
  const crypto = require('crypto');
  const http = require('http');
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-ws-'));
  fs.mkdirSync(path.join(dir, 'aaa'));
  fs.writeFileSync(path.join(dir, 'aaa', 'jwt.txt'), 'JWT_A\n');
  const upSeen = [];
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket, head) => {
    upSeen.push({ url: req.url, cookie: req.headers.cookie, origin: req.headers.origin });
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const frame = (buf) => {
      if (buf.length < 6) return;
      const len = buf[1] & 0x7f;
      const mask = buf.subarray(2, 6);
      const data = Buffer.from(buf.subarray(6, 6 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      socket.write(Buffer.concat([Buffer.from([0x81, data.length]), data]));
    };
    if (head && head.length) frame(head);
    socket.on('data', frame);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = P.create({ accounts: mkAccounts(dir), log: null, upstream: 'http://127.0.0.1:' + upstream.address().port });
  const proxySrv = http.createServer();
  const auth = 'Basic ' + Buffer.from('admin:pass').toString('base64');
  proxySrv.on('upgrade', (req, socket, head) => {
    proxy.handleUpgrade(req, socket, head, (r) => r.headers.authorization === auth);
  });
  await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
  const port = proxySrv.address().port;
  const rawHandshake = (urlPath, headers) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('GET ' + urlPath + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n'
        + Object.entries(headers || {}).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n');
    });
    let buf = '';
    s.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('\r\n\r\n')) { resolve(buf.split('\r\n')[0]); s.destroy(); } });
    s.on('error', () => resolve('ERR'));
  });
  try {
    assert.equal(await rawHandshake('/go/aaa/superCowork/sapi/asr', {}), 'HTTP/1.1 401 Unauthorized');
    assert.equal(await rawHandshake('/go/nope/superCowork/sapi/asr', { Authorization: auth }), 'HTTP/1.1 404 Not Found');
    // Node 内置 WebSocket 客户端不支持自定义握手头，用原始 socket 验证鉴权与帧透传
    const echo = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write('GET /go/aaa/superCowork/sapi/asr?x=1 HTTP/1.1\r\nHost: 127.0.0.1:' + port
          + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: ' + auth + '\r\n\r\n');
      });
      let buf = Buffer.alloc(0), upgraded = false;
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!upgraded) {
          const i = buf.indexOf('\r\n\r\n');
          if (i < 0) return;
          if (!buf.toString('utf8', 0, i).startsWith('HTTP/1.1 101')) { s.destroy(); reject(new Error('upgrade failed')); return; }
          upgraded = true;
          buf = buf.subarray(i + 4);
          const payload = Buffer.from('PING'), mask = Buffer.from([1, 2, 3, 4]);
          const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask,
            Buffer.from(payload.map((b, k) => b ^ mask[k % 4]))]);
          s.write(frame);
        }
        if (buf.length >= 2 && (buf[1] & 0x7f) <= buf.length - 2) {
          resolve(buf.subarray(2, 2 + (buf[1] & 0x7f)).toString('utf8'));
          s.destroy();
        }
      });
      s.on('error', reject);
      setTimeout(() => reject(new Error('ws timeout')), 5000);
    });
    assert.equal(echo, 'PING', '上游回显应经代理透明传回');
    assert.equal(upSeen.length, 1);
    assert.equal(upSeen[0].url, '/superCowork/sapi/asr?x=1');
    assert.equal(upSeen[0].cookie, 'operationToken=JWT_A');
  } finally {
    proxySrv.close(); upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handle：非文本响应流式转发且客户端断开时取消上游流', async () => {
  const { EventEmitter } = require('events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-bin-'));
  fs.mkdirSync(path.join(dir, 'aaa'));
  fs.writeFileSync(path.join(dir, 'aaa', 'jwt.txt'), 'JWT_A');
  const proxy = P.create({ accounts: mkAccounts(dir), log: null });
  let cancelled = false;
  const origFetch = global.fetch;
  global.fetch = async () => new Response(
    new ReadableStream({
      start(c) { c.enqueue(new Uint8Array([1, 2, 3])); },
      cancel() { cancelled = true; },
    }),
    { status: 200, headers: { 'content-type': 'application/octet-stream' } },
  );
  try {
    const r = new EventEmitter();
    r.status = 0; r.headers = {}; r.headersSent = false;
    r.writeHead = (st, h) => { r.status = st; r.headers = Object.assign({}, h); r.headersSent = true; };
    r.write = (b) => { r.body = (r.body || '') + b; return true; };
    r.end = (b) => { if (b) r.body = (r.body || '') + b; r.ended = true; r.emit('close'); };
    r.destroy = () => { r.destroyed = true; };
    await proxy.handle({ method: 'GET', headers: {} }, r, new URL('/go/aaa/logo.png', 'http://x'));
    await new Promise((res) => setTimeout(res, 30)); // 等待异步 pipe 落地
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.equal(r.body, '\x01\x02\x03');
    r.emit('close'); // 模拟客户端提前断开
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(cancelled, true, '客户端断开应取消上游流');
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handle：真实 Node IncomingMessage 的 POST 请求体按流转发到上游', async () => {
  const http = require('http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taweb-post-'));
  fs.mkdirSync(path.join(dir, 'aaa'));
  fs.writeFileSync(path.join(dir, 'aaa', 'jwt.txt'), 'JWT_A\n');
  const upSeen = [];
  let upOrigin = '';
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      upSeen.push({
        method: req.method, url: req.url, cookie: req.headers.cookie,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, api: upOrigin + '/superCowork/sapi' }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upOrigin = 'http://127.0.0.1:' + upstream.address().port;
  const proxy = P.create({ accounts: mkAccounts(dir), log: null, upstream: upOrigin });
  const proxySrv = http.createServer((req, res) => {
    proxy.handle(req, res, new URL(req.url, 'http://x')).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('proxy error');
    });
  });
  await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
  try {
    const payload = JSON.stringify({ prompt: '中文请求体 ✓', n: 42 });
    const r = await fetch('http://127.0.0.1:' + proxySrv.address().port + '/go/aaa/superCowork/sapi/chat?x=1', {
      method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', connection: 'close' }, body: payload,
    });
    assert.equal(r.status, 200, 'POST 不应因 IncomingMessage 缺 arrayBuffer 而 502');
    assert.deepEqual(await r.json(), { ok: true, api: '/go/aaa/superCowork/sapi' });
    assert.equal(upSeen.length, 1);
    assert.equal(upSeen[0].method, 'POST');
    assert.equal(upSeen[0].url, '/superCowork/sapi/chat?x=1');
    assert.equal(upSeen[0].cookie, 'operationToken=JWT_A');
    assert.equal(upSeen[0].body, payload, '原始请求体必须完整转发');
  } finally {
    proxySrv.closeAllConnections?.(); upstream.closeAllConnections?.();
    proxySrv.close(); upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
