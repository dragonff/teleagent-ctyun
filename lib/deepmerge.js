// 深合并 + 原型链防护。
//
// POST /api/config 与 data/*.json 的 body 都是外部输入：旧实现直接
// out[k] = ...，一个 {"__proto__":{"isAdmin":true}} 就能改掉合并结果的原型。
// 抽成独立模块是因为多账号后每个账号的 config 也要走同一条合并路径。
'use strict';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(a, b) {
  const out = Array.isArray(a) ? [...a] : (a && typeof a === 'object' ? { ...a } : {});
  if (!b || typeof b !== 'object') return out;
  for (const k of Object.keys(b)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) {
      out[k] = deepMerge(a[k], b[k]);
    } else if (b[k] !== undefined) {
      out[k] = b[k];
    }
  }
  return out;
}

module.exports = { deepMerge, UNSAFE_KEYS };
