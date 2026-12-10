'use strict';
// 平台域名 IPv4 解析修复：容器 IPv6 上游不可达时，Node 默认 verbatim 解析
// 会因 AAAA 失败而整体抛 EAI_AGAIN，即使 A 记录可查、直连 IP 正常。
const test = require('node:test');
const assert = require('node:assert');
const dns = require('dns');
const { installIPv4ForPlatform, PLATFORM_HOST } = require('../lib/dnsfix');

test('平台域名正则匹配 teleai.com.cn 系与企业微信通知域名', () => {
  assert.ok(PLATFORM_HOST.test('agent.teleai.com.cn'));
  assert.ok(PLATFORM_HOST.test('www.teleai.com.cn'));
  assert.ok(PLATFORM_HOST.test('teleai.com.cn'));
  assert.ok(PLATFORM_HOST.test('qyapi.weixin.qq.com'));
  assert.ok(PLATFORM_HOST.test('weixin.qq.com'));
  assert.ok(!PLATFORM_HOST.test('teleai.com.cn.evil.com'));
  assert.ok(!PLATFORM_HOST.test('notteleai.com.cn'));
  assert.ok(!PLATFORM_HOST.test('qyapi.weixin.qq.com.evil.com'));
  assert.ok(!PLATFORM_HOST.test('notweixin.qq.com'));
  assert.ok(!PLATFORM_HOST.test('api.themoviedb.org'));
  assert.ok(!PLATFORM_HOST.test('qyapi.weixin.qq.cn'));
});

test('企业微信通知域名解析也被强制 family=4', () => {
  const orig = dns.lookup;
  const calls = [];
  const fake = (host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    calls.push({ host, family: opts && opts.family });
    if (cb) cb(null, '1.2.3.4', 4);
  };
  try {
    dns.lookup = fake;
    assert.strictEqual(installIPv4ForPlatform(), true);
    dns.lookup('qyapi.weixin.qq.com', {}, () => {});
    dns.lookup('www.teleai.com.cn', {}, () => {});
    dns.lookup('api.themoviedb.org', {}, () => {});
    assert.deepStrictEqual(calls, [
      { host: 'qyapi.weixin.qq.com', family: 4 },
      { host: 'www.teleai.com.cn', family: 4 },
      { host: 'api.themoviedb.org', family: undefined },
    ]);
  } finally {
    dns.lookup = orig;
  }
});

test('安装后平台域名解析被强制 family=4，其他域名保持原样', () => {
  const orig = dns.lookup;
  const calls = [];
  const fake = (host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    calls.push({ host, family: opts && opts.family });
    if (cb) cb(null, '1.2.3.4', 4);
  };
  try {
    dns.lookup = fake;
    // 绕过幂等标记，重新装到 fake 上
    assert.strictEqual(installIPv4ForPlatform(), true);
    dns.lookup('agent.teleai.com.cn', {}, () => {});
    dns.lookup('api.themoviedb.org', {}, () => {});
    assert.deepStrictEqual(calls, [
      { host: 'agent.teleai.com.cn', family: 4 },
      { host: 'api.themoviedb.org', family: undefined },
    ]);
  } finally {
    dns.lookup = orig;
  }
});

test('兼容 lookup(host, callback) 两参数调用形式', () => {
  const orig = dns.lookup;
  let captured;
  try {
    dns.lookup = (host, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      captured = opts;
      cb(null, '1.2.3.4', 4);
    };
    assert.strictEqual(installIPv4ForPlatform(), true);
    dns.lookup('agent.teleai.com.cn', () => {});
    assert.strictEqual(captured.family, 4);
  } finally {
    dns.lookup = orig;
  }
});

test('重复安装幂等，不会叠加包装层', () => {
  const orig = dns.lookup;
  try {
    dns.lookup = function fake() {};
    assert.strictEqual(installIPv4ForPlatform(), true);
    const wrapped = dns.lookup;
    assert.strictEqual(installIPv4ForPlatform(), false);
    assert.strictEqual(dns.lookup, wrapped);
  } finally {
    dns.lookup = orig;
  }
});
