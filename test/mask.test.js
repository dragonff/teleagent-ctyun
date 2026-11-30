// 账号掩码：面板「管理账号」、登录日志、通知正文共用一套规则。
//
// 现场问题：尾部只留 1 位明文时，samunta / samuntb / samuntc / samuntd 会全部
// 显示成 s***a 之类，肉眼无法区分是哪个账号；用户要求的规则是「头一尾二」。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Login = require('../lib/login');
const Auth = require('../lib/auth');

const noop = { info() {}, warn() {}, error() {} };

test('用户名掩码：头 1 位 + *** + 尾 2 位', () => {
  const m = Login.maskAccount;
  assert.equal(m('samunta'), 's***ta');
  assert.equal(m('samuntb'), 's***tb', '后缀不同的账号必须能区分开');
  assert.equal(m('samuntc'), 's***tc');
  assert.equal(m('samuntd'), 's***td');
  assert.equal(m('abcde'), 'a***de');
  assert.equal(m('abcd'), 'a***cd');
});

test('手机号按运营商惯例：前 3 后 4', () => {
  assert.equal(Login.maskAccount('13812345678'), '138****5678');
});

test('邮箱只留首字母与域名', () => {
  assert.equal(Login.maskAccount('sumant@example.com'), 's***@example.com');
});

test('过短或空值不加工，避免出现比原文更长的掩码', () => {
  assert.equal(Login.maskAccount(''), '');
  assert.equal(Login.maskAccount(null), '');
  assert.equal(Login.maskAccount('abc'), 'abc');
});

test('Auth 与 Login 的掩码结果一致（同一份规则）', () => {
  const auth = new Auth({}, noop, null);
  for (const acc of ['samunta', '13812345678', 'sumant@example.com', '', 'abc']) {
    assert.equal(auth.maskAccount(acc), Login.maskAccount(acc), '账号 ' + acc);
  }
});
