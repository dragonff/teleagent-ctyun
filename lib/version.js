'use strict';
// 版本与构建信息：给面板显示「这是哪一版、什么时候构建的」。
//
// 两个来源：
//   1) package.json 的 version —— 语义化版本，随发版手动 +1（唯一真相）
//   2) 镜像内的 build-info.json —— 由 Dockerfile 在构建时写入，含构建时刻与提交号
// 源码直跑（npm start）时没有 build-info.json，此时 built_at / revision 为 null，
// 前端显示「源码运行」而不是编一个假日期。
const fs = require('fs');
const path = require('path');

const INFO_PATH = path.join(__dirname, '..', 'build-info.json');

function readPkg() {
  try {
    return require('../package.json');
  } catch {
    return {};
  }
}

function readBuild(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file || INFO_PATH, 'utf8'));
    return {
      built_at: typeof j.built_at === 'string' && j.built_at ? j.built_at : null,
      revision: typeof j.revision === 'string' && j.revision ? j.revision.slice(0, 7) : null,
    };
  } catch {
    return { built_at: null, revision: null };
  }
}

let cached = null;

// opts.infoPath 仅供测试指向临时文件；正常调用不带参数，结果缓存
function info(opts) {
  const custom = opts && opts.infoPath;
  if (!custom && cached) return { ...cached };
  const pkg = readPkg();
  const b = readBuild(custom);
  const out = {
    version: pkg.version || 'unknown',
    built_at: b.built_at,
    revision: b.revision,
    node: process.version,
  };
  if (!custom) cached = out;
  return { ...out };
}

// 一行短文本，供日志 / 启动横幅使用
function text() {
  const i = info();
  const parts = ['v' + i.version];
  if (i.built_at) parts.push(i.built_at);
  if (i.revision) parts.push(i.revision);
  return parts.join(' · ');
}

module.exports = { info, text, INFO_PATH };
