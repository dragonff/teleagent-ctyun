// 登录模块：TeleAgent（天翼星辰）账号密码登录 → 换取 operationToken（JWT）
// 移植自社区逆向 teleagent-keepalive v1.3.0（2026-11 抓包复原）：
//   1. GET  /upms/public/auth/getRsaPublicKey   取 RSA 公钥 + keyId
//   2. POST /upms/public/captcha/get            blockPuzzle 滑块图（本地解码识别缺口，自动通过）
//   3. POST /upms/public/auth/accountNameLogin  密码装在 AES-128-GCM 密文里（密钥经 RSA-OAEP 封装）
//   4. GET  登录返回的 redirectUri（带 code）  → Set-Cookie: operationToken
// 密码本地加密存储：AES-256-GCM（密钥 = data/.secret，随机生成，data/ 不入库）
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { writeAtomic } = require('./store');

const API = 'https://www.teleai.com.cn/teleai-api';
const SUPER_CLIENT_ID = 'Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi';
const SUPER_REDIRECT = 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=https://agent.teleai.com.cn/teleagent';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/137.0.0.0';
const REFERER = 'https://www.teleai.com.cn/master-auth';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (b) => Buffer.from(b).toString('base64');
// 手机号/邮箱都是个人信息，日志里只留可辨识的首尾（面板日志会被截图、粘贴到 issue）
// 规则：头 1 位 + *** + 尾 2 位（`samunta` → `s***ta`）。
// 尾部必须留 2 位：只有 1 位时 samunta / samuntb / samuntc / samuntd 会全部塌成 `s***a`，
// 多账号在面板与日志里根本分不清谁是谁。
// 手机号仍按运营商惯例保留前 3 后 4（`138****5678`），号段本身有辨识价值。
const maskAccount = (a) => {
  const s = String(a || '');
  if (/^\d{11}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
  if (s.includes('@')) return s.replace(/^(.).*(@.*)$/, '$1***$2');
  return s.length >= 4 ? s.slice(0, 1) + '***' + s.slice(-2) : s;
};

// 跳转链诊断用：host+path 足够定位，去掉 query（里面有 code / state，会进日志文件）
const brief = (u) => {
  try { const x = new URL(u); return x.host + x.pathname; } catch { return String(u || '').slice(0, 80); }
};
// ---------- Set-Cookie 解析 ----------
// 2026-11-24 现场：登录回跳 302 一次下发了 **三条同名 operationToken**，
// 轨迹（值长度@domain+path）是：
//   operationToken:627@agent.teleai.com.cn/    ← 真 token（host-only）
//   operationToken:0@.teleai.com.cn/(del)      ← 清父域那份
//   operationToken:0@.teleai.com.cn/(del)
// 三条的 Path 都是 `/`，只有 Domain 不同 —— 浏览器的 cookie 身份是
// **(name, domain, path)** 三元组，删父域不影响 host-only 那份。
// 旧实现是扁平对象「后写覆盖先写」，把真 token 冲成了空串，于是报「未拿到」。
const normalizeDomain = (d) => String(d || '').trim().toLowerCase().replace(/^\./, '');

const parseSetCookie = (raw, host = '') => {
  const parts = String(raw || '').split(';');
  const nv = (parts.shift() || '').trim();
  const i = nv.indexOf('=');
  if (i <= 0) return null;
  const name = nv.slice(0, i).trim();
  let value = nv.slice(i + 1).trim();
  if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  let path = '/';
  let domain = normalizeDomain(host); // 无 Domain 属性 = host-only，记成请求宿主
  let dead = value === '';
  for (const p of parts) {
    const eq = p.indexOf('=');
    const key = (eq < 0 ? p : p.slice(0, eq)).trim().toLowerCase();
    const val = eq < 0 ? '' : p.slice(eq + 1).trim();
    if (key === 'path' && val) path = val;
    else if (key === 'domain' && val) domain = normalizeDomain(val);
    else if (key === 'max-age' && Number(val) <= 0) dead = true;
    else if (key === 'expires') {
      const t = Date.parse(val);
      if (t && t <= Date.now()) dead = true;
    }
  }
  return { name, value, domain, path, dead };
};

// jar: 数组，按 (name, domain, path) 三元组唯一 —— 与浏览器一致。
//   删除只命中三元组完全相同的条目；不同域的同名 cookie 各活各的。
// host：当前响应对应的请求宿主，用来给 host-only cookie 补 domain。
const mergeSetCookies = (jar, list, host = '') => {
  for (const raw of list || []) {
    const c = parseSetCookie(raw, host);
    if (!c) continue;
    const idx = jar.findIndex((e) => e.name === c.name && e.domain === c.domain && e.path === c.path);
    if (idx >= 0) {
      if (c.dead) jar.splice(idx, 1);
      else jar[idx] = c;
    } else if (!c.dead) {
      jar.push(c);
    }
  }
  return jar;
};

// 该 cookie 是否能发给这个 URL（浏览器规则：域后缀匹配 + Path 前缀匹配）
const cookieMatches = (c, host, pathname) => {
  const h = normalizeDomain(host);
  const hostOk = !c.domain || h === c.domain || h.endsWith('.' + c.domain);
  const pathOk = !c.path || pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/');
  return hostOk && pathOk;
};

// 拼 Cookie 头：同名只发一条（Path 更长优先），避免 name=token; name= 这种畸形组合
const jarHeader = (jar, url = '') => {
  let host = '';
  let pathname = '/';
  try { const u = new URL(url); host = u.hostname; pathname = u.pathname; } catch { /* 无 url 时全发 */ }
  const best = new Map();
  for (const c of jar) {
    if (!c.value) continue;
    if (url && !cookieMatches(c, host, pathname)) continue;
    const prev = best.get(c.name);
    if (!prev || c.path.length > prev.path.length) best.set(c.name, c);
  }
  return [...best.values()].map((c) => `${c.name}=${c.value}`).join('; ');
};

// 取某个 cookie 的值：多条时优先 Path 更长、其次域更具体的
const jarValue = (jar, name) => {
  const cands = jar.filter((c) => c.name === name && c.value);
  if (!cands.length) return '';
  cands.sort((a, b) => (b.path.length - a.path.length) || (b.domain.length - a.domain.length));
  return cands[0].value;
};

// 兜底候选：某条 cookie 即使在同一响应里紧接着被删除指令清掉，它下发的值本身仍然有效
// （平台前端拿到 302 就直接用这个 token 开桌面）。所以「本响应里出现过的非空值」
// 要单独留一份，万一合并后 jar 里没有，就用它，别因为自己按浏览器规则删干净而登不上。
const issuedValue = (list, name, host = '') => {
  let best = '';
  for (const raw of list || []) {
    const c = parseSetCookie(raw, host);
    if (!c || c.name !== name || !c.value) continue;
    if (c.value.length > best.length) best = c.value;
  }
  return best;
};

// 轨迹里记「名字:值长度@domain+path(del)」：长度证明是空值还是真 token，且不写凭据
const cookieTrace = (list, host = '') => (list || []).map((c) => {
  const p = parseSetCookie(c, host);
  return p ? `${p.name}:${p.value.length}@${p.domain}${p.path}${p.dead ? '(del)' : ''}` : '?';
}).join(',') || '-';


class Login {
  // dataDir：本账号的数据目录（jwt.txt 落这里）
  // secretDir：密码加密密钥所在目录。多账号共用一份全局密钥，
  //   否则备份时漏掉某个账号子目录，该账号的密码就永远解不开（只能重新登录）。
  constructor(dataDir, log, opts = {}) {
    this.dataDir = dataDir;
    this.log = log;
    this.secretDir = opts.secretDir || dataDir;
  }

  jwtPath() { return path.join(this.dataDir, 'jwt.txt'); }

  // ---------- HTTP ----------
  async req(url, { method = 'POST', body, headers = {}, redirect } = {}) {
    const h = { 'User-Agent': UA, Origin: 'https://www.teleai.com.cn', Referer: REFERER, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    try {
      return await fetch(url, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: redirect || 'follow',
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new Error(`请求超时（20s）：${new URL(url).host}，部署机到该域名网络不通或过慢`);
      }
      if (e.cause && e.cause.code) throw new Error(`网络错误 ${e.cause.code}: ${new URL(url).host}`);
      throw e;
    }
  }

  async postJson(p, body) {
    const res = await this.req(API + p, { body });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`${p} 响应非 JSON（HTTP ${res.status}）`);
    }
  }

  // ---------- 极简 PNG 解码（8bit 非隔行 RGB/RGBA，够用于滑块图） ----------
  decodePng(buf) {
    if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
    let off = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0;
    const idat = [];
    while (off < buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.slice(off + 8, off + 8 + len);
      if (type === 'IHDR') {
        width = data.readUInt32BE(0); height = data.readUInt32BE(4);
        bitDepth = data[8]; colorType = data[9];
        if (data[12] !== 0) throw new Error('不支持隔行 PNG');
      } else if (type === 'IDAT') idat.push(data);
      else if (type === 'IEND') break;
      off += 12 + len;
    }
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error('不支持的 PNG 格式');
    const ch = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * ch;
    const out = Buffer.alloc(height * stride);
    let pos = 0;
    for (let y = 0; y < height; y++) {
      const filter = raw[pos++];
      const line = raw.slice(pos, pos + stride); pos += stride;
      const cur = out.slice(y * stride, (y + 1) * stride);
      const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : Buffer.alloc(stride);
      for (let x = 0; x < stride; x++) {
        const a = x >= ch ? cur[x - ch] : 0;
        const b = prev[x];
        const c = x >= ch ? prev[x - ch] : 0;
        let v = line[x];
        if (filter === 1) v += a;
        else if (filter === 2) v += b;
        else if (filter === 3) v += (a + b) >> 1;
        else if (filter === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        cur[x] = v & 0xff;
      }
    }
    return { width, height, ch, data: out };
  }

  // 找原图里所有白色描边连通块（缺口是白色描边，但**不是唯一**的白块：
  // 同一张图里还会画出拼图块本身作为干扰，且干扰块往往像素更多）。
  whiteBlobs(img) {
    const { width, height, ch, data } = img;
    const isWhite = (x, y) => {
      const i = (y * width + x) * ch;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      return Math.min(r, g, b) > 225 && Math.max(r, g, b) - Math.min(r, g, b) < 18;
    };
    const seen = new Uint8Array(width * height);
    const out = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (seen[y * width + x] || !isWhite(x, y)) continue;
        const stack = [[x, y]];
        seen[y * width + x] = 1;
        let n = 0, minX = x, maxX = x, minY = y, maxY = y;
        while (stack.length) {
          const [cx, cy] = stack.pop();
          n++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = cx + dx, ny = cy + dy;
              if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
              if (seen[ny * width + nx]) continue;
              if (!isWhite(nx, ny)) continue;
              seen[ny * width + nx] = 1;
              stack.push([nx, ny]);
            }
          }
        }
        out.push({ n, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
      }
    }
    return out.sort((a, b) => b.n - a.n);
  }

  // 缺口定位（主算法）：拿 jigsaw 拼图块去原图里做像素匹配（SAD）。
  // 为什么不能只看「最大白块」：2026-11-24 拉真实图实测，原图里有 **两个** 白色描边形状 ——
  // 真缺口和一块画在别处的干扰块，而干扰块像素更多（232px vs 191px）。
  // 旧实现按像素数取最大，5 张样本错了 3 张（x 给出 215/238/257，真值 121/131/198），
  // 于是同一张图必错、只能靠换图碰运气（当天 17 次里 8 次失败）。
  // 现在：白块只当候选（尺寸 + 纵向位置必须与 jigsaw 的 bbox 对上），再用 jigsaw 像素
  // 打分取最像的那个。实测 5/5 通过平台 check 接口。
  solveOffsetByTemplate(origPng, jigsawPng) {
    const orig = this.decodePng(origPng);
    const jig = this.decodePng(jigsawPng);
    if (!jig.ch || jig.ch !== 4) return null; // 没有 alpha 通道就没法区分拼图块
    const pts = [];
    let bx = Infinity, by = Infinity, bxx = -1, byy = -1;
    for (let y = 0; y < jig.height; y++) {
      for (let x = 0; x < jig.width; x++) {
        const i = (y * jig.width + x) * jig.ch;
        if (jig.data[i + 3] < 128) continue;
        pts.push([x, y, jig.data[i], jig.data[i + 1], jig.data[i + 2]]);
        if (x < bx) bx = x;
        if (x > bxx) bxx = x;
        if (y < by) by = y;
        if (y > byy) byy = y;
      }
    }
    if (pts.length < 200) return null;
    const jw = bxx - bx + 1;
    const jh = byy - by + 1;
    // 平均绝对差：只算不透明像素，越小越像
    const sadAt = (dx, dy) => {
      let sum = 0;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        const ox = dx + p[0], oy = dy + p[1];
        if (ox < 0 || oy < 0 || ox >= orig.width || oy >= orig.height) return Infinity;
        const oi = (oy * orig.width + ox) * orig.ch;
        sum += Math.abs(orig.data[oi] - p[2])
          + Math.abs(orig.data[oi + 1] - p[3])
          + Math.abs(orig.data[oi + 2] - p[4]);
      }
      return sum / pts.length;
    };
    // 候选：白色描边块的宽高、纵坐标都要与 jigsaw 的 bbox 接近（真缺口一定符合）
    const cands = this.whiteBlobs(orig).filter((b) => b.n > 100
      && Math.abs(b.w - jw) <= 4 && Math.abs(b.h - jh) <= 4 && Math.abs(b.y - by) <= 5);
    let best = null;
    for (const b of cands) {
      const dx0 = b.x - bx;
      const dy0 = b.y - by;
      // 白边外缘与内容外缘差 1~2 px，在候选位置附近小范围精调
      for (let dy = dy0 - 2; dy <= dy0 + 2; dy++) {
        for (let dx = dx0 - 2; dx <= dx0 + 2; dx++) {
          const s = sadAt(dx, dy);
          if (!best || s < best.sad) best = { x: dx + bx, sad: s };
        }
      }
    }
    if (best && best.sad < 260) return Math.max(0, best.x);
    return null;
  }

  // 兜底：只看白块（没有 jigsaw 图时用）。取像素最多的块，减去 2px 白边。
  solveOffset(origPng) {
    const img = this.decodePng(origPng);
    const blobs = this.whiteBlobs(img).filter((b) => b.n > 60);
    if (!blobs.length) throw new Error('滑块图未识别到缺口');
    return Math.max(0, blobs[0].x - 2);
  }

  aesEcbBase64(key, plain) {
    const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
    return b64(Buffer.concat([c.update(plain, 'utf8'), c.final()]));
  }

  // ---------- 滑块（最多 6 轮；间隔 2s 避免触发风控） ----------
  async solveCaptcha() {
    for (let i = 0; i < 6; i++) {
      if (i > 0) await sleep(2000);
      const r = await this.postJson('/upms/public/captcha/get', { captchaType: 'blockPuzzle' });
      const d = r && r.repData;
      if (!d || !d.originalImageBase64) throw new Error('验证码图获取失败');
      const origBuf = Buffer.from(d.originalImageBase64, 'base64');
      let x = null;
      // 优先用 jigsaw 拼图块做像素匹配（原图里常有干扰块，只按白块大小会认错）
      if (d.jigsawImageBase64) {
        try {
          x = this.solveOffsetByTemplate(origBuf, Buffer.from(d.jigsawImageBase64, 'base64'));
        } catch { /* 模板法异常就走兜底 */ }
      }
      if (x == null) {
        try {
          x = this.solveOffset(origBuf);
        } catch (e) {
          this.log.warn('Login', `滑块图识别失败（第 ${i + 1} 次）：${e.message}，换一张`);
          continue;
        }
      }
      const pointJson = JSON.stringify({ x, y: 5 });
      const check = await this.postJson('/upms/public/captcha/check', {
        captchaType: 'blockPuzzle',
        pointJson: this.aesEcbBase64(d.secretKey, pointJson),
        token: d.token,
      });
      if (check && check.repCode === '0000') {
        this.log.info('Login', `滑块已自动通过（x=${x}，第 ${i + 1} 次）`);
        return { captchaVerification: this.aesEcbBase64(d.secretKey, `${d.token}---${pointJson}`) };
      }
      this.log.warn('Login', `滑块校验未通过（x=${x}），换一张重试（第 ${i + 1} 次）`);
    }
    throw new Error('滑块连续 6 次未通过');
  }

  // ---------- 账号密码登录 → operationToken ----------
  // 参数组合（实测逆向）：redirectUri 指向 agent 域 superCowork，登录成功后回跳该地址时
  // 服务端 Set-Cookie: operationToken（agent JWT）；回跳官网只会种 operToken（官网会话，非目标）
  async loginByPassword(account, password) {
    if (!account || !password) throw new Error('账号或密码为空');
    account = String(account).trim().toLowerCase();  // AAD 绑定：服务端按小写账号解密

    const keyRes = await this.req(`${API}/upms/public/auth/getRsaPublicKey`, { method: 'GET' }).then((r) => r.json());
    if (!keyRes || keyRes.code !== '10980001') throw new Error(`获取公钥失败: ${keyRes && keyRes.message}`);
    const { publicKey, keyId } = keyRes.data;

    const captcha = await this.solveCaptcha();

    const aesKey = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const timestamp = Date.now();
    const requestId = crypto.randomUUID();
    const aad = `loginName=${account}&keyId=${keyId}&timestamp=${timestamp}&requestId=${requestId}&clientId=${SUPER_CLIENT_ID}`;

    const gcm = crypto.createCipheriv('aes-128-gcm', aesKey, iv);
    gcm.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([gcm.update(password, 'utf8'), gcm.final()]);
    const tag = gcm.getAuthTag();

    const pub = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    const encryptedKeyIv = crypto.publicEncrypt(
      { key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.concat([aesKey, iv]),
    );

    const body = {
      loginName: account,
      keyId,
      timestamp,
      requestId,
      redirectUri: SUPER_REDIRECT,
      clientId: SUPER_CLIENT_ID,
      encryptedKeyIv: b64(encryptedKeyIv),
      ciphertext: b64(ct),
      tag: b64(tag),
      invitationCode: '',
      captchaCheckResult: captcha,
      publicKey,
    };

    // 登录请求改用原生 fetch：需要捕获响应 Set-Cookie（凭据 operToken 种在 cookie 里）
    const loginRes = await this.req(`${API}/upms/public/auth/accountNameLogin`, {
      method: 'POST',
      body,
      headers: { Origin: 'https://www.teleai.com.cn', Referer: REFERER },
    });
    const login = await loginRes.json().catch(() => null);
    if (!login || login.code !== '10980001') {
      const msg = (login && login.message) || '登录失败';
      const code = login && login.code;
      const err = new Error(code ? `${msg}（code=${code}）` : msg);
      err.code = code;
      throw err;
    }
    const data = login.data || {};
    this.log.info('Login', `密码校验通过，账号 ${maskAccount(account)}`);

    // 正确链路（参考代码验证）：请求里声明了 redirectUri=superCowork，登录成功后
    // 服务端返回 data.redirectUri = superCowork 入口 + ?code=xxx（一次性票据）
    // GET 回跳它 → agent 域验 code → Set-Cookie: operationToken（云电脑 JWT）
    // 注意：登录响应本身也会 Set-Cookie: operToken（官网会话），不要用那个
    const redirect = data.redirectUri || SUPER_REDIRECT;
    if (!redirect.includes('agent.teleai.com.cn')) {
      throw new Error('服务端返回的回跳地址不是 agent 域（' + redirect.slice(0, 60) + '），superCowork 通道可能已变更');
    }
    const cbRes = await this.req(redirect, { method: 'GET', redirect: 'manual' });
    const cookies = typeof cbRes.headers.getSetCookie === 'function' ? cbRes.headers.getSetCookie() : [];
    const cbHost = (() => { try { return new URL(redirect).hostname; } catch { return 'agent.teleai.com.cn'; } })();
    const jar = mergeSetCookies([], cookies, cbHost);
    // 2026-11-24 现场：密码与滑块都过了，卡在「回跳没给 operationToken」。平台侧没有
    // 文档，只能把每一跳的 host / 状态 / 下发的 cookie 记下来 —— 否则日志只有一句
    // 「跳转链未拿到」，无法判断是改版还是风控。
    const hopTrace = [`回跳 ${cbRes.status} ${brief(redirect)} cookie:[${cookieTrace(cookies, cbHost)}]`];
    // 先看合并后的 jar；被同响应里的删除指令连带清掉时，退回用刚下发的那个值
    let token = jarValue(jar, 'operationToken');
    if (!token) {
      const issued = issuedValue(cookies, 'operationToken', cbHost);
      if (issued) {
        this.log.warn('Login', `operationToken 被同响应的删除指令清掉，改用本次下发的值（${issued.length} 字节）`);
        token = issued;
      }
    }
    if (!token) {
      // 回跳可能 302 到 agent 域下一站，跟随跳转链直到拿到
      const loc = cbRes.headers.get('location');
      if (cbRes.status >= 300 && cbRes.status < 400 && loc) {
        const tk = await this.followRedirectForToken(loc, hopTrace);
        return { operationToken: tk, expiresAt: data.expiresAt || 0, refreshToken: data.refreshToken || '' };
      }
      throw new Error(`回跳未拿到 operationToken（状态 ${cbRes.status}，无跳转头）｜${hopTrace.join(' | ')}`);
    }
    this.log.info('Login', '已换取 operationToken（agent 域回跳）');
    await this.verifyToken(token);
    return { operationToken: token, expiresAt: data.expiresAt || 0, refreshToken: data.refreshToken || '' };
  }

  // 轻量校验：拿到的 token 是否真能用。只记录，不改登录结果 ——
  // 目的是「登录成功但保活全 401」这种情况能在当天日志里立刻暴露，而不是等下一轮。
  // 用 /instance/list 而不是 /userCenter：前者是保活每轮都要调的接口，
  // 它通了就代表 token 真能用（userCenter 在 manager 基址下是 404）。
  async verifyToken(token) {
    try {
      const r = await fetch('https://agent.teleai.com.cn/teleagent-manager/v1/instance/list', {
        method: 'GET',
        headers: { 'User-Agent': UA, Cookie: 'operationToken=' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 200) {
        this.log.info('Login', 'operationToken 校验通过（instance/list 200）');
        return true;
      }
      const body = await r.text().catch(() => '');
      this.log.warn('Login', `operationToken 校验异常：HTTP ${r.status} ${String(body).slice(0, 120)}`);
      return false;
    } catch (e) {
      this.log.warn('Login', `operationToken 校验请求失败：${e.message}`);
      return null;
    }
  }

  // 跟随跳转链 → operationToken（登录回跳未直接 Set-Cookie 时的兜底；cookie 跨跳累积）
  // trace：把每跳的 host / 状态 / 下发 cookie 名累积起来，失败时随错误一起抛给面板日志
  async followRedirectForToken(startUrl, trace = []) {
    let current = startUrl;
    try { current = new URL(startUrl, SUPER_REDIRECT).toString(); } catch { /* 保持原样 */ }
    const jar = [];
    for (let hop = 0; hop < 10 && current; hop++) {
      let res;
      let hopHost = '';
      try { hopHost = new URL(current).hostname; } catch { /* 保持空 */ }
      try {
        res = await fetch(current, {
          method: 'GET',
          headers: {
            'User-Agent': UA,
            Cookie: jarHeader(jar, current),
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        throw new Error(`跳转链请求失败（${new URL(current).host}）: ${e.message}`);
      }
      const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      mergeSetCookies(jar, cookies, hopHost);
      const loc = res.headers.get('location');
      let next = '';
      if (loc) { try { next = brief(new URL(loc, current).toString()); } catch { next = loc.slice(0, 80); } }
      trace.push(`#${hop + 1} ${brief(current)} ${res.status}${next ? ' -> ' + next : ''} cookie:[${cookieTrace(cookies, hopHost)}]`);
      const hopToken = jarValue(jar, 'operationToken') || issuedValue(cookies, 'operationToken', hopHost);
      if (hopToken) {
        this.log.info('Login', `跳转链已获得 operationToken（${hop + 1} 跳）`);
        return hopToken;
      }
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString();
        continue;
      }
      const html = await res.text();
      // 兜底：个别版本把 token 直接写进回跳页脚本，不再走 Set-Cookie
      const tk = html.match(/operationToken["'\s:=]+([A-Za-z0-9._~-]{20,})/);
      if (tk) {
        this.log.info('Login', '跳转链页面内提取到 operationToken');
        return tk[1];
      }
      const m = html.match(/window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/)
        || html.match(/location\.replace\(\s*['"]([^'"]+)['"]\s*\)/);
      if (m) { current = new URL(m[1], current).toString(); continue; }
      // 停在 200 的页面上：把页面里的提示语抓下来（风控/权限/改版都会带一句）
      const hint = (html.match(/"(?:code|message|msg)"\s*:\s*"([^"]{1,80})"/g) || []).slice(0, 3).join('; ');
      if (hint) trace.push(`页面提示 ${hint}`);
      break;
    }
    this.log.warn('Login', `跳转链轨迹：${trace.join(' | ')}`);
    throw new Error(`跳转链未拿到 operationToken｜${trace.join(' | ')}`.slice(0, 800));
  }

  // ---------- 本地密码加密存储（AES-256-GCM，密钥在 data/.secret） ----------
  // 旧实现只要文件存在就直接当密钥用：文件被截断/写空（容器异常退出、磁盘满）后
  // Buffer 长度不足 32 → createCipheriv 抛 ERR_CRYPTO_INVALID_KEYLEN，
  // 表现为「能登录但重登总失败」，且日志里看不出根因。
  loadSecret() {
    const f = path.join(this.secretDir, '.secret');
    try {
      const key = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
      if (key.length === 32) return key;
      this.log.warn('Login', `data/.secret 内容非法（${key.length} 字节，应为 32），已备份为 .secret.bad-* 并重建`);
      try { fs.renameSync(f, `${f}.bad-${Date.now()}`); } catch {}
    } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn('Login', `读取 data/.secret 失败（${e.message}），将重建`);
    }
    const k = crypto.randomBytes(32);
    // 原子写：临时文件先 chmod 600 再 rename，避免创建瞬间被同机其他用户读到
    // （飞牛 NAS 的目录 default ACL 会让 writeFileSync 的 mode 参数失效）
    writeAtomic(f, k.toString('hex'), { mode: 0o600 });
    try { fs.chmodSync(f, 0o600); } catch {}
    return k;
  }

  encryptPassword(plain) {
    if (!plain) return '';
    const key = this.loadSecret();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', b64(iv), b64(ct), b64(c.getAuthTag())].join(':');
  }

  decryptPassword(blob) {
    if (!blob) return '';
    const [ver, ivB, ctB, tagB] = String(blob).split(':');
    if (ver !== 'v1' || !ivB || !ctB || !tagB) throw new Error('保存的密码格式无法识别，请重新登录');
    const key = this.loadSecret();
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64'));
      d.setAuthTag(Buffer.from(tagB, 'base64'));
      return Buffer.concat([d.update(Buffer.from(ctB, 'base64')), d.final()]).toString('utf8');
    } catch {
      // 密钥换过（data/.secret 被重建）或密文损坏：给出可执行的提示而不是裸的 crypto 报错
      throw new Error('保存的密码无法解密（data/.secret 已变更），请重新登录一次');
    }
  }

}

module.exports = Login;
// 掩码规则只保留这一份：auth 面板、登录日志、通知正文都复用它，
// 否则同一个账号在日志里与面板上显示成两种掩码，排查时对不上号
module.exports.maskAccount = maskAccount;
// Set-Cookie 合并逻辑单独导出，便于用例锁定「同名 cookie 带删除语义」的行为
module.exports.parseSetCookie = parseSetCookie;
module.exports.mergeSetCookies = mergeSetCookies;
module.exports.jarHeader = jarHeader;
module.exports.jarValue = jarValue;
module.exports.issuedValue = issuedValue;
module.exports.cookieTrace = cookieTrace;
