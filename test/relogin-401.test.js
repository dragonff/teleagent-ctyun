'use strict';
// 两个「假故障」的回归测试：
//  1. 平台对「正在重启中」的实例回 ECPC_1002 —— 这不是失败，旧实现却抛错并推一条「重启失败」；
//  2. JWT 没到期却被平台作废（401）—— 旧实现只记日志，不会用已保存密码重登。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KeepAlive = require('../lib/keepalive');
const Auth = require('../lib/auth');

const silentLog = { info() {}, warn() {}, error() {} };

function makeKa(authExtra = {}) {
  const auth = Object.assign({ jwt: 'test-jwt' }, authExtra);
  const ka = new KeepAlive(auth, { keepalive: { enabled: true, mode: 'ticket', refreshSec: 1800 } }, silentLog, null);
  ka.jwt = 'test-jwt';
  ka.instanceId = 'ins-1';
  ka.stopped = false;
  ka.resolveInstance = async () => ({ status: 100, id: 'ins-1' });
  return ka;
}

test('实例已在重启中（ECPC_1002）按「已下发」处理，不再报错', async () => {
  const ka = makeKa();
  ka._req = async () => {
    throw new Error('api-server error 1: reboot desktop: ctyunsdk: api error, code http-400: '
      + '{"statusCode":900,"error":"ECPC_1002","message":"AI云电脑当前状态是重启中，只有在线运行/离线运行/异常的AI云电脑允许进行重启操作!"}');
  };
  const r = await ka.platformRestart();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.already, true);
  assert.strictEqual(ka.state, 'healing');
  assert.strictEqual(ka.healReason, 'restart');
  assert.ok(ka.restartingUntil > Date.now(), '要进入重启窗口，否则下一轮会把「重启中」误判成掉线');
  ka.stop(true);
});

test('其它平台错误仍然抛出（不能把真失败吞掉）', async () => {
  const ka = makeKa();
  ka._req = async () => { throw new Error('api-server error: 无权限'); };
  await assert.rejects(() => ka.platformRestart(), /无权限/);
  assert.strictEqual(ka.state, 'off', '真失败不该把状态改成 healing');
});

test('保活遇 401 会请求 Auth 重登（旧实现只是把 jwt 赋成同一个值）', async () => {
  let called = 0;
  const ka = makeKa({ handleUnauthorized: async () => { called++; return { ok: true }; } });
  ka._onRoundError(new Error('HTTP 401 Unauthorized'));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(called, 1);
  assert.strictEqual(ka.state, 'error');
  assert.match(ka.lastError, /401/);
});

test('非会话类错误不会触发重登', async () => {
  let called = 0;
  const ka = makeKa({ handleUnauthorized: async () => { called++; } });
  ka._onRoundError(new Error('换票失败'));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(called, 0);
});

// ---------- Auth.handleUnauthorized ----------
function makeAuth({ account = 'samunta', passwordEnc = 'v1:x:y:z' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-auth-'));
  const config = { _file: path.join(dir, 'config.json'), auth: { account, passwordEnc, autoRelogin: true, reloginDays: 7 } };
  let logins = 0;
  const login = {
    jwtPath: () => path.join(dir, 'jwt.txt'),
    decryptPassword: () => 'plain-pw',
    encryptPassword: () => 'v1:x:y:z',
    loginByPassword: async () => { logins++; return { operationToken: 'new-jwt' }; },
  };
  const auth = new Auth(config, silentLog, login);
  return { auth, dir, logins: () => logins };
}

test('会话失效：用已保存密码重登，并把新 JWT 交给上层', async () => {
  const { auth, logins } = makeAuth();
  let got = null;
  auth.onToken((j) => { got = j; });
  const r = await auth.handleUnauthorized('保活 401');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(logins(), 1);
  assert.strictEqual(auth.jwt, 'new-jwt');
  assert.strictEqual(got, 'new-jwt');
});

test('没有保存密码时不尝试登录，只报一次警告', async () => {
  const { auth, logins } = makeAuth({ account: '', passwordEnc: '' });
  const r = await auth.handleUnauthorized('积分接口 401');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(logins(), 0);
});

test('冷却期内重复 401 不重复登录（多接口同时失效只登一次）', async () => {
  const { auth, logins } = makeAuth();
  await auth.handleUnauthorized('保活 401');
  const r2 = await auth.handleUnauthorized('积分接口 401');
  assert.strictEqual(logins(), 1, '15 分钟冷却内不应再登录');
  assert.strictEqual(r2.skipped, true);
});
