// /api/notify 集成测试：多渠道保存校验、必填项检查、密钥不回显、空串保持原值
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-notify-api-'));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function stopChild(child) {
  return new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res();
    const t = setTimeout(res, 3000);
    child.once('exit', () => { clearTimeout(t); res(); });
    child.kill();
  });
}

test('通知配置接口：新渠道保存/校验/脱敏', async () => {
  const dir = tmp();
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      TA_DATA_DIR: dir, TA_OFFLINE: '1', PORT: String(port),
      TA_HOST: '127.0.0.1', TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'Test-pass-123',
    }),
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/api/panel/setup');
        if (r.status < 500) break;
      } catch {}
      await sleep(100);
    }
    const login = await fetch(base + '/api/panel/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password: 'Test-pass-123' }),
    });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const post = (body) => fetch(base + '/api/notify', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    // Bark 保存成功，回显状态但不包含密钥明文
    let r = await post({ mode: 'bark', enabled: true, barkKey: 'DEVKEY-SECRET', barkUrl: 'https://api.day.app' });
    assert.strictEqual(r.status, 200);
    let j = await r.json();
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.notify.mode, 'bark');
    assert.strictEqual(j.notify.has_bark_key, true);
    assert.strictEqual(JSON.stringify(j.notify).includes('DEVKEY-SECRET'), false, '密钥不能回显');

    // 非法地址 / 非法钉钉域名 / 非法 Telegram Token 都要 400
    r = await post({ mode: 'bark', enabled: true, barkUrl: 'javascript:alert(1)' });
    assert.strictEqual(r.status, 400);
    assert.match((await r.json()).error, /Bark 服务器地址/);

    r = await post({ mode: 'dingtalk', enabled: true, dingtalkWebhook: 'https://evil.example/robot/send?access_token=x' });
    assert.strictEqual(r.status, 400);
    assert.match((await r.json()).error, /钉钉 Webhook/);

    r = await post({ mode: 'telegram', enabled: true, telegramToken: 'bad token', telegramChatId: '1' });
    assert.strictEqual(r.status, 400);

    // Gotify 缺 Token：开通知时提示缺项
    r = await post({ mode: 'gotify', enabled: true, gotifyUrl: 'https://gotify.example.com' });
    assert.strictEqual(r.status, 400);
    assert.match((await r.json()).error, /Gotify App Token/);

    // 补上 Token 保存成功；再次保存空串 Token 视为保持原值
    r = await post({ mode: 'gotify', enabled: true, gotifyUrl: 'https://gotify.example.com', gotifyToken: 'APPTOK-SECRET' });
    assert.strictEqual(r.status, 200);
    j = await r.json();
    assert.strictEqual(j.notify.has_gotify_token, true);
    assert.strictEqual(JSON.stringify(j.notify).includes('APPTOK-SECRET'), false);

    r = await post({ mode: 'gotify', cooldownMin: 45, gotifyToken: '' });
    assert.strictEqual(r.status, 200);
    j = await r.json();
    assert.strictEqual(j.notify.has_gotify_token, true, '空串保存不能抹掉已有 Token');
    assert.strictEqual(j.notify.cooldownMin, 45);

    // Telegram 保存成功且不泄露 Token
    r = await post({ mode: 'telegram', enabled: true, telegramToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi', telegramChatId: '@mychan' });
    assert.strictEqual(r.status, 200);
    j = await r.json();
    assert.strictEqual(j.notify.mode, 'telegram');
    assert.strictEqual(j.notify.has_telegram_token, true);
    assert.strictEqual(j.notify.telegramChatId, '@mychan');
    assert.strictEqual(JSON.stringify(j.notify).includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'), false);

    // GET 回读一致
    const g = await fetch(base + '/api/notify', { headers: { cookie } });
    const gj = await g.json();
    assert.strictEqual(gj.notify.mode, 'telegram');
    assert.strictEqual(gj.notify.has_telegram_token, true);
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
