'use strict';
// 官方 AI 页面「点开即登录」代理：/go/<acctId>/<path> → https://agent.teleai.com.cn/<path>
//
// 背景：官方页 agent.teleai.com.cn/teleagent 是 SPA，静态资源在 cdn-ta.teleai.com.cn（无需 cookie），
// 所有业务 API 认 operationToken Cookie（非 HttpOnly，页面自己用 document.cookie 读）。
// 面板已按账号保存 jwt.txt，因此按账号路径做同域反代即可：
//   - 每个账号独立 URL /go/<id>/teleagent，Cookie 限定 Path=/go/<id>，并行打开不串号；
//   - 代理统一向官方上游注入该账号的 operationToken，浏览器原生渲染，无截图流延迟；
//   - 同一浏览器只登一次面板（ta_panel Cookie），之后点「打开 AI 页面」直接就是登录态。
//
// 为什么不用 iframe 直接嵌官方页：浏览器禁止跨域写 operationToken Cookie；
// 官方页 HTML 壳也只引用 CDN 上的 JS/CSS，反代成本极低（仅 HTML 与 JS 需文本改写）。
const http = require('http');
const https = require('https');
const { Readable } = require('stream');

const UPSTREAM = 'https://agent.teleai.com.cn';
const PATH_RE = /^\/go\/([a-zA-Z0-9_-]+)(\/.*)?$/;
const PANEL_PREFIXES = ['/api/', '/go/', '/login', '/setup', '/favicon', '/static/'];
const WS_STATUS = { 400: 'Bad Request', 401: 'Unauthorized', 404: 'Not Found', 502: 'Bad Gateway', 503: 'Service Unavailable' };
const DROP_REQ_HEADERS = new Set([
  'host', 'cookie', 'origin', 'referer', 'connection', 'content-length',
  'accept-encoding', 'upgrade', 'proxy-authorization', 'x-forwarded-host',
  'x-forwarded-for', 'x-forwarded-proto', 'forwarded',
]);
const DROP_RES_HEADERS = new Set([
  'set-cookie', 'content-encoding', 'content-length', 'transfer-encoding',
  'connection', 'x-frame-options', 'content-security-policy',
  'strict-transport-security', 'access-control-allow-origin', 'alt-svc',
]);

// 注入到官方 HTML 的引导脚本：写本账号路径的 cookie，并把同源相对请求改写到 /go/<id> 下。
// 改写 fetch / XHR / WebSocket：既收拢同源相对路径，也把运行时配置里的绝对官方域
// 收进代理；面板自身 /api/* 保持不变。
function hookScript(base, jwt, upOrigin = UPSTREAM) {
  return '<script>(function(){var B=' + JSON.stringify(base) + ',J=' + JSON.stringify(jwt) + ';'
    + 'try{document.cookie="operationToken="+J+";path="+B+";SameSite=Lax";}catch(e){}'
    + 'var K=' + JSON.stringify(PANEL_PREFIXES) + ';'
    + 'function rw(u){try{var a=new URL(u,location.href);'
    + 'if(a.origin===' + JSON.stringify(upOrigin) + ')return B+a.pathname+a.search+a.hash;'
    + 'if(a.origin!==location.origin)return u;'
    + 'var p=a.pathname;for(var i=0;i<K.length;i++)if(p.indexOf(K[i])===0)return u;'
    + 'return B+p+a.search+a.hash;}catch(e){return u;}}'
    + 'var of=window.fetch;window.fetch=function(i,o){'
    + 'if(typeof i==="string")i=rw(i);'
    + 'else if(i&&typeof i==="object"){var u=i instanceof URL?i.href:i.url;if(u)i=new Request(rw(u),i);}'
    + 'return of.call(this,i,o);};'
    + 'var oo=XMLHttpRequest.prototype.open;'
    + 'XMLHttpRequest.prototype.open=function(m,u){'
    + 'return oo.call(this,m,rw(u),[].slice.call(arguments,2));};'
    + 'var OW=window.WebSocket;function WS(u,p){var s=String(u);'
    + 'if(/^wss?:\\/\\/agent\\.teleai\\.com\\.cn/i.test(s)){'
    + 's=s.replace(/^wss?:\\/\\/agent\\.teleai\\.com\\.cn/i,(location.protocol==="https:"?"wss://":"ws://")+location.host);'
    + 's=s.replace(/^(\\w+:\\/\\/[^/]+)(\\/)/,"$1"+B+"$2");'
    + '}else if(/^wss?:\\/\\//i.test(s)){try{if(new URL(s).host===location.host)s=rw(s);}catch(e){}}'
    + 'return new OW(s,p);}WS.prototype=OW.prototype;window.WebSocket=WS;'
    + '})();</script>';
}

function injectHtml(base, jwt, html, upOrigin) {
  let out = String(html || '');
  const hook = hookScript(base, jwt, upOrigin);
  if (/<\/head>/i.test(out)) out = out.replace(/<\/head>/i, hook + '</head>');
  else if (/<body[^>]*>/i.test(out)) out = out.replace(/<body[^>]*>/i, '$&' + hook);
  else out = hook + out;
  // 页面壳里的根相对静态资源（如 /teleagent-static/favicon.png）改到本账号前缀下；
  // 绝对 CDN 地址保持原样，浏览器直连 CDN 即可，无需代理。
  return out.replace(/\b(href|src)="\/([^"]+)"/g, (all, attr, p) => (
    PANEL_PREFIXES.some((k) => ('/' + p).indexOf(k) === 0) ? all : attr + '="' + base + '/' + p + '"'
  ));
}

function rewriteScript(base, js, upOrigin = UPSTREAM) {
  return String(js || '').split(upOrigin).join(base);
}

// JSON/纯文本只改写「已知官方 API 基址」与「作为独立值出现的纯官方 origin」，
// 不动业务数据里的分享/活动外链（避免把用户任务链接误改成面板内链）。
function rewriteJsonText(base, text, upOrigin = UPSTREAM) {
  const apiPaths = ['/superCowork/sapi', '/teleagent-manager', '/teleagent-static', '/teleagent'];
  let out = String(text || '');
  for (const p of apiPaths) out = out.split(upOrigin + p).join(base + p);
  let i = 0;
  while ((i = out.indexOf(upOrigin, i)) !== -1) {
    const end = i + upOrigin.length;
    const next = out.charAt(end);
    if (!next || next === '"' || next === "'" || next === ',' || next === '}' || next === ']' || next.trim() === '') {
      out = out.slice(0, i) + base + out.slice(end);
      i += base.length;
    } else i = end;
  }
  return out;
}

function rewriteLocation(base, loc, upOrigin = UPSTREAM) {
  const s = String(loc || '');
  if (s.startsWith(upOrigin)) return base + s.slice(upOrigin.length);
  // 协议相对地址（//cdn...）原样放行，不能拼到 /go/<id> 下
  if (s.startsWith('//')) return s;
  if (s.startsWith('/') && !PANEL_PREFIXES.some((k) => s.indexOf(k) === 0)) return base + s;
  return s;
}

function mapTarget(sub, search, upOrigin = UPSTREAM) {
  return upOrigin + (sub.startsWith('/') ? sub : '/' + sub) + (search || '');
}

// Node 原生 http.IncomingMessage 没有 Web Fetch API 的 arrayBuffer()，
// 必须按流收集请求体；body 直接作为 Buffer 交给 fetch（Uint8Array 兼容）。
function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function denySocket(socket, code, msg) {
  const body = Buffer.from(String(msg || ''), 'utf8');
  const status = WS_STATUS[code] || 'Error';
  socket.end('HTTP/1.1 ' + code + ' ' + status + '\r\nContent-Type: text/plain; charset=utf-8'
    + '\r\nContent-Length: ' + body.length + '\r\nConnection: close\r\n\r\n' + body);
}

function writeUpgradeResponse(socket, upRes) {
  const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
  for (const k of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
    const v = upRes.headers[k];
    if (v) lines.push(k.replace(/(^|-)([a-z])/g, (_, a, c) => a + c.toUpperCase()) + ': ' + v);
  }
  socket.write(lines.join('\r\n') + '\r\n\r\n');
}

function create({ accounts, log, upstream = UPSTREAM }) {
  const upOrigin = String(upstream || UPSTREAM).replace(/\/\+$/, '');
  const upUrl = new URL(upOrigin);
  const upstreamHttp = upUrl.protocol === 'https:' ? https : http;
  // 只允许面板中真实存在的账号；jwt 从该账号 data/accounts/<id>/jwt.txt 读取，绝不落日志。
  function jwtOf(id) {
    if (!accounts || !accounts.meta(id)) return '';
    try {
      return require('fs').readFileSync(require('path').join(accounts.dirOf(id), 'jwt.txt'), 'utf8').trim();
    } catch { return ''; }
  }

  function deny(res, code, msg) {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(msg);
  }

  async function handle(req, res, url) {
    const m = PATH_RE.exec(url.pathname);
    if (!m) return false;
    const id = m[1];
    const sub = m[2] || '/';
    if (!accounts || !accounts.meta(id)) { deny(res, 404, '账号不存在'); return true; }
    const jwt = jwtOf(id);
    if (!jwt) {
      deny(res, 503, '该账号暂无有效登录态，请先在面板执行一次登录或保活');
      return true;
    }
    const base = '/go/' + id;
    const target = mapTarget(sub, url.search, upOrigin);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP_REQ_HEADERS.has(k.toLowerCase())) headers[k] = v;
    }
    headers.cookie = 'operationToken=' + jwt;
    headers.origin = upOrigin;
    headers.referer = upOrigin + '/teleagent';

    let up;
    try {
      up = await fetch(target, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await readNodeBody(req),
        redirect: 'manual',
      });
    } catch (e) {
      if (log && log.warn) log.warn('TaWebProxy', '\n上游请求失败：' + e.message);
      deny(res, 502, '官方页面暂不可达，请稍后重试');
      return true;
    }

    const oh = {};
    for (const [k, v] of up.headers) {
      if (!DROP_RES_HEADERS.has(k.toLowerCase())) oh[k] = v;
    }
    if (oh.location) oh.location = rewriteLocation(base, oh.location, upOrigin);
    const ct = String(up.headers.get('content-type') || '').toLowerCase();
    const isHtml = ct.includes('text/html');
    const isJs = ct.includes('javascript');
    // 官方前端的部分 API 基址来自运行时下发的 JSON 配置（不再是 bundle 里的默认常量），
    // 因此 JSON 文本也要把绝对官方域 API 基址改写到本账号代理前缀，避免绕过代理直连而 403。
    const isText = isHtml || isJs || ct.includes('json') || ct.includes('text/plain');
    if (isHtml) oh['cache-control'] = 'no-store';

    try {
      if (isText) {
        const text = Buffer.from(await up.arrayBuffer()).toString('utf8');
        const out = isHtml ? injectHtml(base, jwt, text, upOrigin)
          : isJs ? rewriteScript(base, text, upOrigin) : rewriteJsonText(base, text, upOrigin);
        res.writeHead(up.status, oh);
        res.end(req.method === 'HEAD' ? undefined : out);
      } else {
        res.writeHead(up.status, oh);
        if (req.method === 'HEAD' || !up.body) res.end();
        else {
          const nodeStream = Readable.fromWeb(up.body);
          // 客户端提前断开时主动取消上游流，避免长响应 / SSE 泄漏上游连接
          res.on('close', () => {
            nodeStream.destroy();
            try { up.body.cancel().catch(() => {}); } catch {}
          });
          nodeStream.pipe(res);
        }
      }
    } catch (e) {
      if (log && log.warn) log.warn('TaWebProxy', '\n响应转发失败：' + e.message);
      if (!res.headersSent) deny(res, 502, '官方页面响应异常');
      else res.destroy();
    }
    return true;
  }

  // WebSocket 升级：与 handle 共用账号隔离与 operationToken 注入，复用面板鉴权。
  // 官方前端的语音输入 ASR wss://agent.teleai.com.cn/superCowork/sapi/asr 与 relay WS
  // 会经 hookScript 改写到本代理，这里做透明双向转发。
  function handleUpgrade(req, socket, head, allowed) {
    socket.on('error', () => { try { socket.destroy(); } catch {} });
    const url = new URL(req.url || '/', 'http://localhost');
    const m = PATH_RE.exec(url.pathname);
    if (!m) return false;
    if (typeof allowed === 'function' && !allowed(req)) { denySocket(socket, 401, 'unauthorized'); return true; }
    const id = m[1];
    const sub = m[2] || '/';
    if (!accounts || !accounts.meta(id)) { denySocket(socket, 404, '账号不存在'); return true; }
    const jwt = jwtOf(id);
    if (!jwt) { denySocket(socket, 503, '该账号暂无有效登录态'); return true; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { denySocket(socket, 400, 'missing Sec-WebSocket-Key'); return true; }

    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': req.headers['sec-websocket-version'] || '13',
      Cookie: 'operationToken=' + jwt,
      Origin: upOrigin,
      Referer: upOrigin + '/teleagent',
    };
    for (const k of ['sec-websocket-protocol', 'sec-websocket-extensions', 'user-agent']) {
      if (req.headers[k]) headers[k] = req.headers[k];
    }
    const upReq = upstreamHttp.request({
      protocol: upUrl.protocol,
      hostname: upUrl.hostname,
      port: upUrl.port || (upUrl.protocol === 'https:' ? 443 : 80),
      method: 'GET',
      path: (sub.startsWith('/') ? sub : '/' + sub) + (url.search || ''),
      headers,
    });
    upReq.on('error', (e) => {
      if (log && log.warn) log.warn('TaWebProxy', '\n上游 WebSocket 失败：' + e.message);
      if (!socket.destroyed) denySocket(socket, 502, '官方 WebSocket 暂不可达');
    });
    upReq.on('response', (upRes) => {
      upRes.resume();
      if (!socket.destroyed) denySocket(socket, upRes.statusCode >= 400 ? upRes.statusCode : 502, '上游拒绝 WebSocket 升级');
    });
    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      if (socket.destroyed) { upSocket.destroy(); return; }
      writeUpgradeResponse(socket, upRes);
      // 客户端可能在握手包里已携带首帧数据，必须补写给上游
      if (head && head.length) upSocket.write(head);
      if (upHead && upHead.length) socket.write(upHead);
      socket.pipe(upSocket);
      upSocket.pipe(socket);
      const close = () => { try { upSocket.destroy(); } catch {} };
      const closeUp = () => { try { socket.destroy(); } catch {} };
      socket.on('close', close);
      upSocket.on('close', closeUp);
      upSocket.on('error', close);
    });
    upReq.end();
    return true;
  }

  return { handle, handleUpgrade, jwtOf, upOrigin };
}

module.exports = {
  create, UPSTREAM, PATH_RE, PANEL_PREFIXES, DROP_REQ_HEADERS, DROP_RES_HEADERS,
  hookScript, injectHtml, rewriteScript, rewriteJsonText, rewriteLocation, mapTarget,
  denySocket, writeUpgradeResponse,
};
