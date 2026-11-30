// 滑块缺口定位：真实平台图里有两个白色描边块（真缺口 + 干扰块），
// 只按「最大白块」取值会认错。这里用合成图复现这个结构。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');

const Login = require('../lib/login');

const login = new Login('.', { info() {}, warn() {}, error() {} });

// ---------- 最小 PNG 编码器（RGBA 8bit，无过滤） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function pixel(img, x, y, r, g, b, a = 255) {
  const i = (y * img.width + x) * 4;
  img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = a;
}
function getPixel(img, x, y) {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
}

// 造一张「有纹理背景 + 真缺口白边 + 更大干扰白块」的原图
function makeScene({ gapX = 130, gapY = 60, size = 46, decoyX = 240, decoyY = 20, decoySize = 48 } = {}) {
  const img = { width: 310, height: 155, data: Buffer.alloc(310 * 155 * 4) };
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      pixel(img, x, y, (x * 7 + y * 3) % 251, (x * 11 + y * 5) % 241, (x * 3 + y * 13) % 239);
    }
  }
  // 真缺口：2px 白色描边，内部保留原纹理（内容会被 jigsaw 抠走）
  for (let y = gapY; y < gapY + size; y++) {
    for (let x = gapX; x < gapX + size; x++) {
      const edge = x < gapX + 2 || x >= gapX + size - 2 || y < gapY + 2 || y >= gapY + size - 2;
      if (edge) pixel(img, x, y, 255, 255, 255);
    }
  }
  // 干扰块：实心白，像素数明显更多
  for (let y = decoyY; y < decoyY + decoySize; y++) {
    for (let x = decoyX; x < decoyX + decoySize; x++) pixel(img, x, y, 255, 255, 255);
  }
  return img;
}

// jigsaw：透明背景，宽度 47，把缺口内部内容贴在 (0, gapY)
function makeJigsaw(scene, gapX, gapY, size) {
  const jig = { width: 47, height: 155, data: Buffer.alloc(47 * 155 * 4) };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b] = getPixel(scene, gapX + x, gapY + y);
      pixel(jig, x, gapY + y, r, g, b, 255);
    }
  }
  return jig;
}

const toBuf = (img) => encodePng(img.width, img.height, img.data);

test('模板匹配能绕开像素更多的干扰白块，命中真缺口', () => {
  const scene = makeScene();
  const jig = makeJigsaw(scene, 130, 60, 46);
  const x = login.solveOffsetByTemplate(toBuf(scene), toBuf(jig));
  assert.ok(x != null, '应当识别出缺口');
  assert.ok(Math.abs(x - 130) <= 2, `应命中真缺口 130，实际 ${x}`);
});

test('旧的白块法在同一张图上会被干扰块带偏（回归标记）', () => {
  const scene = makeScene();
  const x = login.solveOffset(toBuf(scene));
  // 干扰块 240 起、48 宽，像素更多 → 旧算法返回 238
  assert.ok(x > 200, `旧算法按最大白块取值，应落在干扰块上，实际 ${x}`);
});

test('不同缺口位置都能稳定命中', () => {
  for (const gapX of [40, 88, 165, 205]) {
    const scene = makeScene({ gapX, decoyX: gapX > 150 ? 30 : 250 });
    const jig = makeJigsaw(scene, gapX, 60, 46);
    const x = login.solveOffsetByTemplate(toBuf(scene), toBuf(jig));
    assert.ok(x != null && Math.abs(x - gapX) <= 2, `缺口 ${gapX} 识别为 ${x}`);
  }
});

test('没有 jigsaw 时返回 null，由调用方回退白块法', () => {
  const scene = makeScene();
  const jig = makeJigsaw(scene, 130, 60, 46);
  // 把 alpha 全清空 → 没有可用像素
  jig.data.fill(0);
  assert.strictEqual(login.solveOffsetByTemplate(toBuf(scene), toBuf(jig)), null);
});
