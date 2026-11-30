// 账号注册表：清单增删改、名称清洗、目录隔离、旧配置兼容
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Accounts = require('../lib/accounts');
const Log = require('../lib/log');

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-acct-'));
  return dir;
}
function mk() {
  const dir = tmp();
  return { dir, acc: new Accounts({ dataDir: dir, log: new Log(dir) }) };
}

test('新建账号：生成合法 id、建好独立目录、写入清单', () => {
  const { dir, acc } = mk();
  const a = acc.create('家里的云电脑');
  assert.match(a.id, /^[a-z0-9]{8}$/);
  assert.equal(a.name, '家里的云电脑');
  assert.equal(a.enabled, true);
  assert.ok(fs.existsSync(path.join(dir, 'accounts', a.id)));

  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.accounts.length, 1);
  assert.equal(raw.accounts[0].id, a.id);
  // 全局配置里不该再出现平台账号密码字段
  assert.equal(raw.auth, undefined);
  assert.equal(raw.keepalive, undefined);
});

test('名称清洗：控制字符、超长、空白都收敛到合法值', () => {
  const { acc } = mk();
  const a = acc.create('  a\u0001b\u007f  ');
  assert.equal(a.name, 'ab');
  const long = acc.create('x'.repeat(80));
  assert.equal(long.name.length, 24);
  const empty = acc.create('   ');
  assert.equal(empty.name, '账号 3');
});

test('改名 / 停用 / 启用：清单与返回值同步', () => {
  const { acc } = mk();
  const a = acc.create('A');
  assert.equal(acc.rename(a.id, '新名字').name, '新名字');
  assert.equal(acc.meta(a.id).name, '新名字');
  assert.equal(acc.setEnabled(a.id, false).enabled, false);
  assert.equal(acc.meta(a.id).enabled, false);
  assert.equal(acc.setEnabled(a.id, true).enabled, true);
});

test('不存在的账号：改名/停用/删除统一 404 语义', () => {
  const { acc } = mk();
  for (const fn of [
    () => acc.rename('abcdef12', 'x'),
    () => acc.setEnabled('abcdef12', false),
    () => acc.remove('abcdef12'),
  ]) {
    assert.throws(fn, (e) => e.status === 404);
  }
});

test('删除：清单移除且账号目录（含 jwt/密码）被清空', () => {
  const { dir, acc } = mk();
  const a = acc.create('待删');
  const adir = path.join(dir, 'accounts', a.id);
  fs.writeFileSync(path.join(adir, 'jwt.txt'), 'secret-jwt');
  fs.writeFileSync(path.join(adir, 'config.json'), '{}');

  acc.remove(a.id);
  assert.equal(acc.count(), 0);
  assert.equal(fs.existsSync(adir), false);
  // 不该在 accounts/ 下留垃圾目录
  const left = fs.readdirSync(path.join(dir, 'accounts'));
  assert.deepEqual(left, []);
});

test('数量上限：超过 MAX_ACCOUNTS 直接拒绝', () => {
  const { acc } = mk();
  for (let i = 0; i < Accounts.MAX_ACCOUNTS; i++) acc.create(`账号${i}`);
  assert.throws(() => acc.create('再来一个'), (e) => /最多/.test(e.message) && e.status === 400);
});

test('重启后清单保持（落盘可读回）', () => {
  const { dir, acc } = mk();
  const a = acc.create('持久化');
  acc.setEnabled(a.id, false);
  const again = new Accounts({ dataDir: dir, log: new Log(dir) });
  assert.equal(again.count(), 1);
  assert.equal(again.meta(a.id).name, '持久化');
  assert.equal(again.meta(a.id).enabled, false);
});

test('旧版单账号配置：保留面板密码与通知，不生成账号', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    panel: { user: 'dragon', pass_hash: 'scrypt$' + 'a'.repeat(32) + '$' + 'b'.repeat(64) },
    notify: { enabled: true, mode: 'app', corpId: 'ww1234567890', corpSecret: 's'.repeat(43), agentId: 1000002, toUser: '@all' },
    auth: { account: '13800138000', passwordEnc: 'v1:aa:bb:cc' },
    keepalive: { enabled: true, refreshSec: 300 },
  }));
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  assert.equal(acc.count(), 0);
  assert.equal(acc.global.panel.user, 'dragon');
  assert.equal(acc.global.notify.mode, 'app');
  assert.equal(acc.global.notify.corpId, 'ww1234567890');
});

test('清单里的非法 id 被过滤（防止手改配置指向任意目录）', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    accounts: [
      { id: 'good1234', name: 'ok' },
      { id: '../../etc', name: 'bad' },
      { id: 'x', name: 'tooshort' },
      { id: 'good1234', name: 'dup' },
    ],
  }));
  const acc = new Accounts({ dataDir: dir, log: new Log(dir) });
  assert.equal(acc.count(), 1);
  assert.equal(acc.list()[0].id, 'good1234');
});

test('id 由随机数生成，连续创建不重复', () => {
  const { acc } = mk();
  const ids = new Set();
  for (let i = 0; i < 8; i++) ids.add(acc.create(`a${i}`).id);
  assert.equal(ids.size, 8);
});

test('清单写盘失败时内存整份回滚，不留幽灵账号', () => {
  const { dir, acc } = mk();
  const before = JSON.stringify(acc.global);
  const origSave = acc.save;
  acc.save = () => { throw new Error('disk full'); };
  assert.throws(() => acc.create('ghost'), /disk full/);
  assert.equal(JSON.stringify(acc.global), before, '内存清单必须回滚到写入前');
  // 刚建的空目录也要清掉
  const dirs = fs.readdirSync(dir).filter((f) => /^[a-f0-9]{8}$/.test(f));
  assert.equal(dirs.length, 0, '不得残留空账号目录');
  acc.save = origSave;
  const ok = acc.create('ok-now'); // 写盘恢复后实例仍可正常用
  assert.equal(acc.has(ok.id), true);
});

// 账号排序：清单顺序决定顶部芯片与管理列表顺序。必须是「全集的一个排列」，
// 否则前端局部刷新后会出现账号消失 / 顺序错乱；写盘失败要整份回滚。
test('排序：按给定 id 全排列重排，落盘可读回，账号数据不受影响', () => {
  const { dir, acc } = mk();
  const a = acc.create('A'), b = acc.create('B'), c = acc.create('C');
  acc.setEnabled(b.id, false);
  fs.writeFileSync(path.join(dir, 'accounts', a.id, 'jwt.txt'), 'keep-me');

  const list = acc.reorder([c.id, a.id, b.id]);
  assert.deepEqual(list.map((x) => x.name), ['C', 'A', 'B']);
  assert.deepEqual(acc.list().map((x) => x.id), [c.id, a.id, b.id]);
  // 元数据原样保留（停用状态不能因为排序被重置）
  assert.equal(acc.meta(b.id).enabled, false);
  assert.ok(fs.existsSync(path.join(dir, 'accounts', a.id, 'jwt.txt')), '排序不能动账号目录');

  const again = new Accounts({ dataDir: dir, log: new Log(dir) });
  assert.deepEqual(again.list().map((x) => x.id), [c.id, a.id, b.id], '重启后顺序保持');
});

test('排序：非数组 / 缺项 / 多项 / 重复 / 未知 id 一律 400 且清单不变', () => {
  const { acc } = mk();
  const a = acc.create('A'), b = acc.create('B');
  const before = acc.list().map((x) => x.id);
  const bad = [
    null, 'abc', { 0: a.id },
    [a.id],                       // 缺项
    [a.id, b.id, a.id],           // 多项
    [a.id, a.id],                 // 重复
    [a.id, 'unknown00'],          // 未知 id
  ];
  for (const ids of bad) {
    assert.throws(() => acc.reorder(ids), (e) => e.status === 400, JSON.stringify(ids));
    assert.deepEqual(acc.list().map((x) => x.id), before, '非法排序不能改动清单');
  }
});

test('排序：写盘失败回滚到原顺序', () => {
  const { acc } = mk();
  const a = acc.create('A'), b = acc.create('B');
  const original = [a.id, b.id];
  acc.save = () => { throw new Error('disk full'); };
  assert.throws(() => acc.reorder([b.id, a.id]), /disk full/);
  assert.deepEqual(acc.list().map((x) => x.id), original, '失败后顺序必须还原');
});
