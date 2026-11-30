// 登录回跳的 Set-Cookie 合并（2026-11-24 现场回归）
//
// 现场轨迹（值长度@domain+path）：
//   operationToken:627@agent.teleai.com.cn/    ← 真 token，host-only
//   operationToken:0@.teleai.com.cn/(del)      ← 清父域那份
//   operationToken:0@.teleai.com.cn/(del)
// 三条的 name 与 path 完全一样，只有 Domain 不同。浏览器的 cookie 身份是
// (name, domain, path) 三元组，删父域不会影响 host-only 那份。
// 旧实现用扁平对象「后写覆盖先写」，把真 token 冲成空串，于是报「未拿到」。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Login = require('../lib/login');

const { parseSetCookie, mergeSetCookies, jarHeader, jarValue, issuedValue } = Login;

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEyMywiZXhwIjo5OTk5OTk5OTk5fQ.c2lnbmF0dXJl';
const HOST = 'agent.teleai.com.cn';

// 现场原样三条
const LIVE = [
  `operationToken=${TOKEN}; Path=/; HttpOnly; Secure`,
  'operationToken=; Domain=.teleai.com.cn; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  'operationToken=; Domain=.teleai.com.cn; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
];

test('现场三条：host-only 真 token 不得被父域删除指令连累', () => {
  const jar = mergeSetCookies([], LIVE, HOST);
  assert.equal(jarValue(jar, 'operationToken'), TOKEN, '真 token 必须留下');
  assert.equal(jar.length, 1, '父域的两条删除指令不应留下条目');
});

test('反过来（真 token 带父域、删除是 host-only）也留得住', () => {
  const jar = mergeSetCookies([], [
    `operationToken=${TOKEN}; Domain=.teleai.com.cn; Path=/`,
    'operationToken=; Path=/; Max-Age=0',
  ], HOST);
  assert.equal(jarValue(jar, 'operationToken'), TOKEN);
});

test('三元组完全相同才是删除', () => {
  const jar = mergeSetCookies([], [
    `operationToken=${TOKEN}; Path=/; HttpOnly`,
    'operationToken=; Path=/; Max-Age=0',
  ], HOST);
  assert.equal(jarValue(jar, 'operationToken'), '', '同域同 Path 的空值是合法删除');
});

test('两条都非空时取 Path 更贴近接口的那份', () => {
  const jar = mergeSetCookies([], [
    'operationToken=short; Path=/',
    `operationToken=${TOKEN}; Path=/teleagent-manager`,
  ], HOST);
  assert.equal(jarValue(jar, 'operationToken'), TOKEN);

  const jar2 = mergeSetCookies([], [
    `operationToken=${TOKEN}; Path=/teleagent-manager`,
    'operationToken=other; Path=/',
  ], HOST);
  assert.equal(jarValue(jar2, 'operationToken'), TOKEN, '顺序反过来也不能被覆盖');
});

test('值里的 = 与引号不影响解析', () => {
  const c = parseSetCookie('operationToken="abc=def"; Path=/; HttpOnly');
  assert.equal(c.name, 'operationToken');
  assert.equal(c.value, 'abc=def');
  assert.equal(parseSetCookie('operationToken=a=b=c', HOST).value, 'a=b=c', 'base64 padding 不能被截断');
});

test('Cookie 头按浏览器规则挑，同名只发一条', () => {
  const jar = mergeSetCookies([], LIVE, HOST);
  assert.equal(jarHeader(jar, 'https://agent.teleai.com.cn/teleagent'), `operationToken=${TOKEN}`);
  assert.equal(jarHeader(jar, 'https://www.teleai.com.cn/'), '', '父域请求不该带 host-only cookie');
});

test('普通 cookie（acw_tc）照常保留并一起发', () => {
  const jar = mergeSetCookies([], ['acw_tc=abc123; Path=/', 'acw_sc__v2=zzz; Path=/'], HOST);
  assert.equal(jarHeader(jar, 'https://agent.teleai.com.cn/x'), 'acw_tc=abc123; acw_sc__v2=zzz');
});

test('兜底：被删除的值仍可作为候选（避免自己删干净反而登不上）', () => {
  // 假设将来平台把三条改成完全同域同 Path（真 token + 立刻删除），jar 会为空，
  // 但本响应里确实下发过 627 字节的值，登录仍应能继续
  const list = [
    `operationToken=${TOKEN}; Path=/`,
    'operationToken=; Path=/; Max-Age=0',
  ];
  const jar = mergeSetCookies([], list, HOST);
  assert.equal(jarValue(jar, 'operationToken'), '', '按浏览器规则确实被删了');
  assert.equal(issuedValue(list, 'operationToken', HOST), TOKEN, '兜底候选必须还在');
});
