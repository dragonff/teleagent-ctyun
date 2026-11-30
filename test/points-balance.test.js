// 回归：平台把 current_points_balance 当字符串返回（实测 "8283.35"），
// 只认 number 的实现会让所有账号的「当前积分」变成 "--"。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Api = require('../lib/api');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function mkApi(response) {
  const api = new Api(null, { points: {} }, silentLog);
  api._req = async () => ({ data: response });
  api.refreshStats = async () => null;
  return api;
}

test('字符串余额按数值解析（平台真实返回形态）', async () => {
  const api = mkApi({ current_points_balance: '8283.35', plan_display_name: '免费版' });
  const r = await api.refreshPoints();
  assert.equal(r.balance, 8283.35);
  assert.equal(api.snap.plan, '免费版');
  assert.equal(r.error, null);
});

test('数字余额、字符串 0 都能正确显示', async () => {
  const num = mkApi({ current_points_balance: 6300 });
  assert.equal((await num.refreshPoints()).balance, 6300);
  const zero = mkApi({ current_points_balance: '0' });
  assert.equal((await zero.refreshPoints()).balance, 0);
});

test('缺字段 / 空串 / 非数字保留上次成功值', async () => {
  const api = mkApi({ current_points_balance: '8283.35' });
  await api.refreshPoints();
  for (const bad of [{}, { current_points_balance: '' }, { current_points_balance: 'abc' }]) {
    api._req = async () => ({ data: bad });
    const r = await api.refreshPoints();
    assert.equal(r.balance, 8283.35, `不应被 ${JSON.stringify(bad)} 抹掉`);
    assert.equal(r.error, null, '余额字段异常不算请求失败');
  }
});

test('服务端代码不再用 typeof number 拒绝字符串余额', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const code = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api.js'), 'utf8');
  assert.ok(!/typeof d\.current_points_balance === 'number'/.test(code), '旧的严格 number 判断回来了');
});
