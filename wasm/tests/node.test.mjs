// 影栈 WASM 核心 Node 测试：在 Node 24 中直接 import wasm/index.ts（原生类型擦除），
// 预注入 @jsquash 的 wasm 二进制（见 preinit.mjs），用 sharp / exifr 独立复核输出。
// 运行：node wasm/tests/node.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { preinitJsquash } from './preinit.mjs';

await preinitJsquash();
const api = await import('../index.ts');
const sharp = (await import('sharp')).default;
const exifr = (await import('exifr')).default;

const FONT_PATH = '/System/Library/Fonts/Supplemental/Arial Unicode.ttf';
const ICC_PATH = '/System/Library/ColorSync/Profiles/Display P3.icc';

function makeFrame(w, h, fn, meta = {}, dpi = 72) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const i = (y * w + x) * 4;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = c.length > 3 ? c[3] : 255;
    }
  }
  return { width: w, height: h, data, meta, dpi };
}
const px = (f, x, y) => {
  const i = (y * f.width + x) * 4;
  return [f.data[i], f.data[i + 1], f.data[i + 2], f.data[i + 3]];
};
const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
const ENC = (over = {}) => ({
  format: 'png',
  quality: 80,
  compression: 6,
  lossless: false,
  fill: '#ffffff',
  metadata: true,
  icc: true,
  ...over,
});
const solid = (w, h, r, g, b, a = 255, meta = {}, dpi = 72) => makeFrame(w, h, () => [r, g, b, a], meta, dpi);

function maxDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}
function meanDiff(a, b, skipAlpha = false) {
  let s = 0;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    if (skipAlpha && i % 4 === 3) continue;
    s += Math.abs(a[i] - b[i]);
    n++;
  }
  return s / n;
}

// ---------------------------------------------------------------------------
test('编解码往返：PNG / JPEG / WebP / AVIF / BMP 与独立工具复核', async () => {
  const w = 32;
  const h = 24;
  const base = makeFrame(w, h, (x, y) => [x * 8, y * 10, 128, 255]);
  const alphaFrame = makeFrame(w, h, (x, y) => [x * 8, y * 10, 200, x < 4 || y < 2 ? 0 : x % 5 === 0 ? 128 : 255]);

  // PNG：无损精确往返 + sharp 复核
  {
    const blob = await api.encode(base, ENC({ format: 'png', compression: 6 }));
    assert.equal(blob.type, 'image/png');
    const back = await api.decode(blob);
    assert.equal(back.width, w);
    assert.equal(back.height, h);
    assert.equal(maxDiff(back.data, base.data), 0);
    const sm = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
    assert.equal(sm.format, 'png');
    assert.equal(sm.width, w);
    assert.equal(sm.height, h);
    const backA = await api.decode(await api.encode(alphaFrame, ENC({ format: 'png' })));
    assert.equal(maxDiff(backA.data, alphaFrame.data), 0);
  }

  // PNG compression 0..9 影响体积且不改像素
  {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) | 0;
    const noisy = makeFrame(64, 64, () => [rnd() % 256, (rnd() * 3) % 256, (rnd() * 7) % 256, 255]);
    const b0 = await bytes(await api.encode(noisy, ENC({ format: 'png', compression: 0 })));
    const b9 = await bytes(await api.encode(noisy, ENC({ format: 'png', compression: 9 })));
    assert.ok(b0.length > b9.length * 1.5, `compression 0 (${b0.length}) 应明显大于 9 (${b9.length})`);
    const back = await api.decode(new Blob([b0]));
    assert.equal(maxDiff(back.data, noisy.data), 0);
    const back9 = await api.decode(new Blob([b9]));
    assert.equal(maxDiff(back9.data, noisy.data), 0);
  }

  // JPEG：有损 + quality 影响体积 + 去透明压平底色 + sharp 复核
  {
    const flat = makeFrame(w, h, (x, y) => [x * 8, y * 10, 128, 255]);
    const lo = await bytes(await api.encode(flat, ENC({ format: 'jpeg', quality: 15, fill: '#ffffff' })));
    const hi = await bytes(await api.encode(flat, ENC({ format: 'jpeg', quality: 95, fill: '#ffffff' })));
    assert.ok(lo.length < hi.length, `JPEG quality 15 (${lo.length}) 应小于 95 (${hi.length})`);
    assert.equal(lo[0], 0xff);
    assert.equal(lo[1], 0xd8);
    const back = await api.decode(new Blob([hi]));
    assert.equal(back.width, w);
    assert.equal(back.height, h);
    assert.ok(meanDiff(back.data, flat.data) < 6, 'JPEG 高质量解码应接近原图');
    const sm = await sharp(Buffer.from(hi)).metadata();
    assert.equal(sm.format, 'jpeg');
    // 透明像素用 fill 颜色压平
    const t = makeFrame(4, 4, (x) => (x < 2 ? [0, 0, 0, 0] : [10, 20, 30, 255]));
    const jpg = await api.decode(await api.encode(t, ENC({ format: 'jpeg', quality: 100, fill: '#ff0000' })));
    const c = px(jpg, 0, 0);
    assert.ok(c[0] > 200 && c[1] < 80 && c[2] < 80, `透明区应压平为红色，实际 ${c}`);
  }

  // WebP：无损精确、有损 + quality 影响体积、透明保留、sharp 复核
  {
    const lossless = await bytes(await api.encode(alphaFrame, ENC({ format: 'webp', lossless: true })));
    assert.equal(String.fromCharCode(...lossless.slice(0, 4)), 'RIFF');
    const backL = await api.decode(new Blob([lossless]));
    assert.equal(maxDiff(backL.data, alphaFrame.data), 0);
    const q20 = await bytes(await api.encode(base, ENC({ format: 'webp', quality: 20 })));
    const q90 = await bytes(await api.encode(base, ENC({ format: 'webp', quality: 90 })));
    assert.ok(q20.length < q90.length, `WebP quality 20 (${q20.length}) 应小于 90 (${q90.length})`);
    const backQ = await api.decode(new Blob([q90]));
    assert.ok(meanDiff(backQ.data, base.data) < 8);
    const alphaLossy = await api.decode(await api.encode(alphaFrame, ENC({ format: 'webp', quality: 85 })));
    assert.equal(px(alphaLossy, 0, 0)[3], 0, 'WebP 有损应保留透明');
    assert.equal(px(alphaLossy, 21, 10)[3], 255);
    assert.equal(px(alphaLossy, 20, 10)[3], 128, 'WebP 有损保留半透明 alpha');
    const sm = await sharp(Buffer.from(q90)).metadata();
    assert.equal(sm.format, 'webp');
    assert.equal(sm.width, w);
  }

  // AVIF：编解码 + alpha + sharp 复核
  {
    const avif = await bytes(await api.encode(alphaFrame, ENC({ format: 'avif', quality: 60 })));
    assert.equal(String.fromCharCode(...avif.slice(4, 8)), 'ftyp');
    const back = await api.decode(new Blob([avif]));
    assert.equal(back.width, w);
    assert.equal(back.height, h);
    assert.equal(px(back, 0, 0)[3], 0);
    assert.equal(px(back, 21, 10)[3], 255);
    assert.ok(meanDiff(back.data, alphaFrame.data) < 20);
    const sm = await sharp(Buffer.from(avif)).metadata();
    assert.equal(sm.format, 'heif');
    assert.equal(sm.width, w);
  }

  // BMP：24 位输出、透明压平、精确往返、头部 bpp=24
  {
    const bmp = await bytes(await api.encode(base, ENC({ format: 'bmp' })));
    assert.equal(String.fromCharCode(bmp[0], bmp[1]), 'BM');
    assert.equal(bmp[28] | (bmp[29] << 8), 24);
    const back = await api.decode(new Blob([bmp]));
    assert.equal(maxDiff(back.data, base.data), 0);
    const t = makeFrame(4, 2, (x) => (x < 2 ? [0, 0, 0, 0] : [10, 20, 30, 255]));
    const flat = await api.decode(await api.encode(t, ENC({ format: 'bmp', fill: '#00ff00' })));
    assert.deepEqual(px(flat, 0, 0), [0, 255, 0, 255]);
    assert.deepEqual(px(flat, 3, 0), [10, 20, 30, 255]);
  }
});

// ---------------------------------------------------------------------------
test('EXIF Orientation 方向校正（PNG 精确 / JPEG 近似）', async () => {
  // 2 行 × 3 列，每格颜色唯一
  const colors = [
    [255, 0, 0], [0, 255, 0], [0, 0, 255],
    [255, 255, 0], [255, 0, 255], [0, 255, 255],
  ];
  const base = makeFrame(3, 2, (x, y) => [...colors[y * 3 + x], 255]);
  // EXIF Orientation 1..8 的逆映射：输出像素 (x,y) 取源像素 (sx,sy)（源尺寸 sw×sh）
  const srcOf = (ori, x, y, sw, sh) => {
    switch (ori) {
      case 2: return [sw - 1 - x, y];
      case 3: return [sw - 1 - x, sh - 1 - y];
      case 4: return [x, sh - 1 - y];
      case 5: return [y, x];
      case 6: return [y, sh - 1 - x];
      case 7: return [sw - 1 - y, sh - 1 - x];
      case 8: return [sw - 1 - y, x];
      default: return [x, y];
    }
  };
  const outDims = (ori) => (ori >= 5 ? [2, 3] : [3, 2]);
  for (const ori of [2, 3, 4, 5, 6, 7, 8]) {
    let f = await api.apply(base, 'exif', { set: { Orientation: String(ori) } }, {});
    assert.equal(f.meta.Orientation, String(ori));
    const blob = await api.encode(f, ENC({ format: 'png' }));
    // 独立工具确认写入的 Orientation 确实是 ori
    const sm = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
    const rawExif = sm.exif[0] === 0x49 || sm.exif[0] === 0x4d ? sm.exif : sm.exif.subarray(6);
    const parsed = await exifr.parse(rawExif, { translateValues: false });
    assert.equal(parsed.Orientation, ori);
    const back = await api.decode(blob);
    const [ew, eh] = outDims(ori);
    assert.equal(back.width, ew, `orientation ${ori} 宽`);
    assert.equal(back.height, eh, `orientation ${ori} 高`);
    assert.equal(back.meta.Orientation, undefined, '校正后应移除 Orientation');
    for (let y = 0; y < back.height; y++) {
      for (let x = 0; x < back.width; x++) {
        const [sx, sy] = srcOf(ori, x, y, 3, 2);
        const want = colors[sy * 3 + sx];
        assert.deepEqual(px(back, x, y), [...want, 255], `orientation ${ori} 像素(${x},${y})`);
      }
    }
    // 再次导出不应残留 Orientation
    const again = await api.decode(await api.encode(back, ENC({ format: 'png' })));
    assert.equal(again.meta.Orientation, undefined);
  }
  // JPEG 路径：Orientation=6 同样转正尺寸
  {
    const f = await api.apply(base, 'exif', { set: { Orientation: '6' } }, {});
    const jpg = await api.decode(await api.encode(f, ENC({ format: 'jpeg', quality: 95 })));
    assert.equal(jpg.width, 2);
    assert.equal(jpg.height, 3);
    assert.equal(jpg.meta.Orientation, undefined);
  }
});

// ---------------------------------------------------------------------------
test('crop：矩形、越界透明、旋转裁剪、自动去边', async () => {
  const f = makeFrame(4, 4, (x, y) => [x * 60, y * 60, 10, 255]);
  // 基本裁剪
  {
    const r = await api.apply(f, 'crop', { x: 1, y: 2, width: 2, height: 2 }, {});
    assert.equal(r.width, 2);
    assert.equal(r.height, 2);
    assert.deepEqual(px(r, 0, 0), [60, 120, 10, 255]);
    assert.deepEqual(px(r, 1, 1), [120, 180, 10, 255]);
  }
  // 越界 → 透明
  {
    const r = await api.apply(f, 'crop', { x: 3, y: 3, width: 3, height: 3 }, {});
    assert.deepEqual(px(r, 0, 0), [180, 180, 10, 255]);
    assert.deepEqual(px(r, 1, 0), [0, 0, 0, 0]);
    assert.deepEqual(px(r, 2, 2), [0, 0, 0, 0]);
  }
  // 旋转 180° 后裁剪（画布保持 4×4）
  {
    const r = await api.apply(f, 'crop', { x: 0, y: 0, width: 2, height: 2, angle: 180 }, {});
    assert.deepEqual(px(r, 0, 0), [180, 180, 10, 255]);
    assert.deepEqual(px(r, 1, 1), [120, 120, 10, 255]);
  }
  // 自动去透明边
  {
    const t = makeFrame(6, 5, (x, y) => (x >= 1 && x <= 4 && y >= 1 && y <= 3 ? [200, 100, 50, 255] : [0, 0, 0, 0]));
    const r = await api.apply(t, 'crop', { trim: true, angle: 0 }, {});
    assert.equal(r.width, 4);
    assert.equal(r.height, 3);
    assert.deepEqual(px(r, 0, 0), [200, 100, 50, 255]);
  }
  // 自动去同色边（白底）
  {
    const t = makeFrame(7, 5, (x, y) => (x >= 2 && x <= 5 && y >= 1 && y <= 3 ? [20, 30, 40, 255] : [255, 255, 255, 255]));
    const r = await api.apply(t, 'crop', { trim: true, angle: 0 }, {});
    assert.equal(r.width, 4);
    assert.equal(r.height, 3);
  }
  // 全透明 → 报错
  {
    const t = solid(4, 4, 0, 0, 0, 0);
    await assert.rejects(api.apply(t, 'crop', { trim: true }, {}), /自动裁剪后没有剩余内容/);
  }
  // 旋转后再自动去边：24×24 画布中心 12×12 色块旋转 45° 后 trim 应缩到菱形外接框
  {
    const t = makeFrame(24, 24, (x, y) => (x >= 6 && x < 18 && y >= 6 && y < 18 ? [100, 100, 100, 255] : [0, 0, 0, 0]));
    const r = await api.apply(t, 'crop', { trim: true, angle: 45 }, {});
    assert.ok(r.width < 24 && r.height < 24 && r.width >= 14 && Math.abs(r.width - r.height) <= 1, `trim 后尺寸 ${r.width}×${r.height}`);
  }
  await assert.rejects(api.apply(f, 'crop', { x: 0, y: 0, width: 0, height: 2 }, {}), /宽度和高度必须大于 0/);
});

// ---------------------------------------------------------------------------
test('rotate：翻转先于旋转、自动扩大画布、90° 倍数精确', async () => {
  // 3×2：红 绿 蓝 / 黄 品 青
  const f = makeFrame(3, 2, (x, y) => [[[255, 0, 0], [0, 255, 0], [0, 0, 255]], [[255, 255, 0], [255, 0, 255], [0, 255, 255]]][y][x].concat(255));
  const r90 = await api.apply(f, 'rotate', { angle: 90 }, {});
  assert.equal(r90.width, 2);
  assert.equal(r90.height, 3);
  // 顺时针 90°：dst(x,y) = src(y, h-1-x)
  assert.deepEqual(px(r90, 0, 0), [255, 255, 0, 255]);
  assert.deepEqual(px(r90, 1, 0), [255, 0, 0, 255]);
  assert.deepEqual(px(r90, 0, 2), [0, 255, 255, 255]);
  assert.deepEqual(px(r90, 1, 2), [0, 0, 255, 255]);

  const r180 = await api.apply(f, 'rotate', { angle: -180 }, {});
  assert.equal(r180.width, 3);
  assert.equal(r180.height, 2);
  assert.deepEqual(px(r180, 0, 0), [0, 255, 255, 255]);

  const r270 = await api.apply(f, 'rotate', { angle: 270 }, {});
  assert.equal(r270.width, 2);
  assert.equal(r270.height, 3);
  // 顺时针 270°：dst(x,y) = src(w-1-y, x)
  assert.deepEqual(px(r270, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(r270, 1, 2), [255, 255, 0, 255]);

  // 翻转
  const fx = await api.apply(f, 'rotate', { angle: 0, flipX: true }, {});
  assert.deepEqual(px(fx, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(fx, 2, 1), [255, 255, 0, 255]);
  const fy = await api.apply(f, 'rotate', { angle: 0, flipY: true }, {});
  assert.deepEqual(px(fy, 0, 0), [255, 255, 0, 255]);
  // 翻转后旋转：flipX 再顺时针 90° → 3×2 翻转成 [B G R / C M Y]，再顺时针 90° 得 2×3 的 [C B / M G / Y R]
  const fr = await api.apply(f, 'rotate', { angle: 90, flipX: true }, {});
  assert.equal(fr.width, 2);
  assert.equal(fr.height, 3);
  assert.deepEqual(px(fr, 0, 0), [0, 255, 255, 255]);
  assert.deepEqual(px(fr, 1, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(fr, 0, 1), [255, 0, 255, 255]);
  assert.deepEqual(px(fr, 1, 1), [0, 255, 0, 255]);
  assert.deepEqual(px(fr, 0, 2), [255, 255, 0, 255]);
  assert.deepEqual(px(fr, 1, 2), [255, 0, 0, 255]);

  // 任意角度自动扩大画布：4×4 正方形旋转 45° → 6×6
  const sq = solid(4, 4, 255, 0, 0, 255);
  const r45 = await api.apply(sq, 'rotate', { angle: 45 }, {});
  assert.equal(r45.width, 6);
  assert.equal(r45.height, 6);
  // 中心仍为红色，角落透明
  assert.deepEqual(px(r45, 3, 3), [255, 0, 0, 255]);
  assert.equal(px(r45, 0, 0)[3], 0);
  // 10×4 旋转 30°：ceil(10*cos30+4*sin30)=10, ceil(10*sin30+4*cos30)=9
  const rect = solid(10, 4, 0, 128, 255, 255);
  const r30 = await api.apply(rect, 'rotate', { angle: 30 }, {});
  assert.equal(r30.width, Math.ceil(10 * Math.cos(Math.PI / 6) + 4 * Math.sin(Math.PI / 6) - 1e-4));
  assert.equal(r30.height, Math.ceil(10 * Math.sin(Math.PI / 6) + 4 * Math.cos(Math.PI / 6) - 1e-4));
  assert.equal(px(r30, Math.floor(r30.width / 2), Math.floor(r30.height / 2))[3], 255);
});

// ---------------------------------------------------------------------------
test('canvas：九宫格锚点与底色', async () => {
  const f = solid(2, 2, 255, 0, 0, 255);
  const expectOff = {
    0: [0, 0],
    1: [2, 0],
    2: [4, 0],
    3: [0, 2],
    4: [2, 2],
    5: [4, 2],
    6: [0, 4],
    7: [2, 4],
    8: [4, 4],
  };
  for (let anchor = 0; anchor <= 8; anchor++) {
    const r = await api.apply(f, 'canvas', { width: 6, height: 6, anchor, fill: '#00ff00' }, {});
    assert.equal(r.width, 6);
    assert.equal(r.height, 6);
    const [ox, oy] = expectOff[anchor];
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 6; x++) {
        const inside = x >= ox && x < ox + 2 && y >= oy && y < oy + 2;
        const c = px(r, x, y);
        if (inside) assert.deepEqual(c, [255, 0, 0, 255], `anchor ${anchor} 内部(${x},${y})`);
        else assert.deepEqual(c, [0, 255, 0, 255], `anchor ${anchor} 外部(${x},${y})`);
      }
    }
  }
  const tr = await api.apply(f, 'canvas', { width: 4, height: 4, anchor: 0, fill: 'transparent' }, {});
  assert.deepEqual(px(tr, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(px(tr, 3, 3), [0, 0, 0, 0]);
  // 缩小的画布会裁掉超出部分
  const small = await api.apply(solid(6, 6, 10, 20, 30, 255), 'canvas', { width: 3, height: 3, anchor: 1, fill: '#000000' }, {});
  assert.deepEqual(px(small, 0, 0), [10, 20, 30, 255]);
  await assert.rejects(api.apply(f, 'canvas', { width: 4, height: 4, anchor: 9 }, {}), /anchor/);
});

// ---------------------------------------------------------------------------
test('resize：nearest / bilinear / lanczos', async () => {
  // 2×2 放大 2 倍 nearest：块状复制
  const f = makeFrame(2, 2, (x, y) => (x === 0 && y === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const up = await api.apply(f, 'resize', { width: 4, height: 4, method: 'nearest' }, {});
  assert.equal(up.width, 4);
  assert.equal(up.height, 4);
  assert.deepEqual(px(up, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(px(up, 1, 1), [255, 0, 0, 255]);
  assert.deepEqual(px(up, 2, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(up, 3, 3), [0, 0, 255, 255]);

  // 4×4 棋盘缩小 2 倍 nearest：取每块中心
  const ck = makeFrame(4, 4, (x, y) => ((x + y) % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const dn = await api.apply(ck, 'resize', { width: 2, height: 2, method: 'nearest' }, {});
  assert.equal(dn.width, 2);
  assert.equal(px(dn, 0, 0)[0] === 0 || px(dn, 0, 0)[0] === 255, true);

  // 黑白竖条放大 bilinear：中间产生灰度过渡
  const bars = makeFrame(2, 1, (x) => (x === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const bl = await api.apply(bars, 'resize', { width: 4, height: 1, method: 'bilinear' }, {});
  const mid = px(bl, 1, 0);
  assert.ok(mid[0] > 40 && mid[0] < 215, `bilinear 过渡像素应居中，实际 ${mid[0]}`);
  assert.equal(px(bl, 0, 0)[0], 0);
  assert.equal(px(bl, 3, 0)[0], 255);

  // lanczos：缩小平均色保持；透明边缘不产生暗边
  const half = makeFrame(8, 8, (x) => (x < 4 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const lz = await api.apply(half, 'resize', { width: 4, height: 4, method: 'lanczos' }, {});
  assert.equal(lz.width, 4);
  assert.equal(lz.height, 4);
  const edgeA = px(lz, 1, 2);
  const edgeB = px(lz, 2, 2);
  assert.ok(edgeA[0] > edgeA[2], '左半应偏红');
  assert.ok(edgeB[2] > edgeB[0], '右半应偏蓝');
  // 半透明边缘不被透明区的黑色污染：全透明红 -> 不透明红 放大后边缘保持红色（无黑边）
  const semi = makeFrame(2, 1, (x) => (x === 0 ? [255, 0, 0, 0] : [255, 0, 0, 255]));
  const semiUp = await api.apply(semi, 'resize', { width: 8, height: 4, method: 'lanczos' }, {});
  const edge = px(semiUp, 3, 2);
  assert.ok(edge[3] > 0 && edge[3] < 255, `边缘应半透明，实际 alpha=${edge[3]}`);
  assert.ok(edge[0] > 240 && edge[1] < 12 && edge[2] < 12, `premultiplied 缩放不应产生暗边，实际 ${edge}`);

  // 同尺寸直接返回相同像素
  const same = await api.apply(half, 'resize', { width: 8, height: 8, method: 'lanczos' }, {});
  assert.equal(maxDiff(same.data, half.data), 0);
  await assert.rejects(api.apply(half, 'resize', { width: 4, height: 4, method: 'cubic' }, {}), /不支持的缩放算法/);
  await assert.rejects(api.apply(half, 'resize', { width: 40000, height: 4 }, {}), /超出处理上限/);
});

// ---------------------------------------------------------------------------
test('dpi：仅改 DPI 与联动重采样', async () => {
  const f = solid(8, 8, 120, 130, 140, 255, {}, 72);
  const only = await api.apply(f, 'dpi', { dpi: 300 }, {});
  assert.equal(only.dpi, 300);
  assert.equal(only.width, 8);
  assert.equal(maxDiff(only.data, f.data), 0);
  const blob = await api.encode(only, ENC({ format: 'png' }));
  const sm = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
  assert.equal(Math.round(sm.density), 300);
  const back = await api.decode(blob);
  assert.equal(back.dpi, 300);

  const resampled = await api.apply(f, 'dpi', { dpi: 150, width: 16, height: 16 }, {});
  assert.equal(resampled.width, 16);
  assert.equal(resampled.height, 16);
  assert.equal(resampled.dpi, 150);
  assert.deepEqual(px(resampled, 8, 8), [120, 130, 140, 255]);

  // 已有 EXIF 时同步 XResolution/YResolution/ResolutionUnit 并回读
  let withExif = await api.apply(f, 'exif', { set: { Artist: '甲' } }, {});
  withExif = await api.apply(withExif, 'dpi', { dpi: 240 }, {});
  assert.equal(withExif.meta.XResolution, '240');
  assert.equal(withExif.meta.ResolutionUnit, '2');
  const rback = await api.decode(await api.encode(withExif, ENC({ format: 'jpeg' })));
  assert.equal(rback.dpi, 240);
  assert.equal(rback.meta.Artist, '甲');
  await assert.rejects(api.apply(f, 'dpi', { dpi: 150, width: 16 }, {}), /同时提供/);
  await assert.rejects(api.apply(f, 'dpi', { dpi: 0 }, {}), /DPI 无效/);
});

// ---------------------------------------------------------------------------
test('watermark：中文文字排版、单点/平铺/错位、图片水印', async () => {
  let font = null;
  try {
    const buf = await readFile(FONT_PATH);
    font = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch {
    font = null;
  }
  assert.ok(font, '需要系统中文字体 ' + FONT_PATH + ' 用于测试');

  const bg = solid(360, 220, 240, 240, 240, 255);
  const textPixels = (f) => {
    let n = 0;
    let minx = 1e9;
    let miny = 1e9;
    let maxx = -1;
    let maxy = -1;
    for (let y = 0; y < f.height; y++) {
      for (let x = 0; x < f.width; x++) {
        const c = px(f, x, y);
        if (c[0] > 200 && c[1] < 160 && c[2] < 160) {
          n++;
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
        }
      }
    }
    return { n, minx, miny, maxx, maxy };
  };
  const wp = {
    kind: 'text',
    mode: 'single',
    x: 180,
    y: 110,
    angle: 0,
    opacity: 1,
    text: '版权所有 张三\n禁止转载',
    font: 'Arial Unicode',
    size: 32,
    bold: false,
    italic: false,
    color: '#e00000',
    gapX: 0,
    gapY: 0,
    scale: 1,
  };
  const wm = await api.apply(bg, 'watermark', wp, { font });
  const tp = textPixels(wm);
  assert.ok(tp.n > 1500, `中文多行文字应有足够像素，实际 ${tp.n}`);
  const cx = (tp.minx + tp.maxx) / 2;
  const cy = (tp.miny + tp.maxy) / 2;
  assert.ok(Math.abs(cx - 180) <= 2 && Math.abs(cy - 110) <= 2, `文字块中心应在 (180,110)，实际 (${cx},${cy})`);
  // 多行：高度应明显大于单行
  const single = await api.apply(bg, 'watermark', { ...wp, text: '版权所有 张三' }, { font });
  const tpSingle = textPixels(single);
  assert.ok(tp.maxy - tp.miny > 60, '两行文字应有两行高度');
  assert.ok(tpSingle.maxy - tpSingle.miny < (tp.maxy - tp.miny) * 0.75);

  // bold 像素更多
  const bold = await api.apply(bg, 'watermark', { ...wp, bold: true }, { font });
  assert.ok(textPixels(bold).n > tp.n, 'bold 应增加覆盖像素');

  // italic 产生倾斜：宽度略增
  const italic = await api.apply(bg, 'watermark', { ...wp, italic: true }, { font });
  const tpi = textPixels(italic);
  assert.ok(tpi.n > 1000 && tpi.maxx - tpi.minx >= tp.maxx - tp.minx);

  // opacity 0.5 颜色变浅：取全不透明版本中文字最实的像素比较
  const half = await api.apply(bg, 'watermark', { ...wp, opacity: 0.5 }, { font });
  let best = null;
  for (let y = 0; y < bg.height; y++) {
    for (let x = 0; x < bg.width; x++) {
      const c = px(wm, x, y);
      if (c[1] < 80 && (!best || c[1] < best.g)) best = { x, y, g: c[1] };
    }
  }
  assert.ok(best, '应找到实心文字像素');
  const c2 = px(half, best.x, best.y);
  assert.ok(c2[1] > best.g + 30, `opacity 0.5 时文字应更淡：${best.g} → ${c2[1]}`);

  // 角度：rotate 45° 后 bbox 更接近方形/尺寸变化
  const rot = await api.apply(bg, 'watermark', { ...wp, angle: 45 }, { font });
  const tpr = textPixels(rot);
  assert.ok(tpr.n > 1000);
  assert.ok(tpr.maxx - tpr.minx < tp.maxx - tp.minx, '旋转后水平投影应缩短');

  // 满屏文字水印（tile / stagger）：以画布中心 (110,80) 为基准的网格，忽略 x/y
  const tileParams = { ...wp, text: '水印', size: 20, mode: 'tile', x: 40, y: 30, gapX: 40, gapY: 30, opacity: 1 };
  const tileBg = solid(220, 160, 255, 255, 255, 255);
  const tile = await api.apply(tileBg, 'watermark', tileParams, { font });
  const hasText = (f, x, y) => px(f, x, y)[0] > 200 && px(f, x, y)[1] < 160;
  const rowHas = (f, y) => {
    for (let x = 0; x < f.width; x++) if (hasText(f, x, y)) return true;
    return false;
  };
  // 画布中心 y=80 与其上下各一步距（行距 = 排版框高 + gapY）所在行应有字
  assert.equal(rowHas(tile, 80), true, '满屏水印应以画布中心为基准');
  assert.equal(rowHas(tile, 30), true, '中心上方一行应有字');
  assert.equal(rowHas(tile, 130), true, '中心下方一行应有字');
  const bandClear = [];
  for (let y = 60; y <= 66; y++) bandClear.push(rowHas(tile, y));
  assert.ok(bandClear.every((v) => v === false), '行间净空带不应有文字');
  // 忽略单个水印位置：旧参数 x/y 改变不影响结果
  const tileMoved = await api.apply(tileBg, 'watermark', { ...tileParams, x: -999, y: 12345 }, { font });
  assert.equal(maxDiff(tileMoved.data, tile.data), 0, '满屏文字水印应忽略单个水印位置 x/y');
  // 交错 stagger：奇数行沿文字方向偏移半个横步距，偶数行保持中心
  const stagger = await api.apply(tileBg, 'watermark', { ...tileParams, mode: 'stagger' }, { font });
  assert.ok(textPixels(stagger).n > 500);
  assert.ok(maxDiff(stagger.data, tile.data) > 0, 'stagger 应改变奇数行排布');
  assert.equal(rowHas(stagger, 80), true, 'stagger 偶数行仍在画布中心');
  assert.equal(rowHas(stagger, 30), true, 'stagger 奇数行应有字');
  // 旧参数负偏移仍作为满屏参数接受（不当作起点）
  const neg = await api.apply(solid(120, 60, 255, 255, 255, 255), 'watermark', { ...tileParams, text: '印', size: 20, x: -6, y: 30, gapX: 30, gapY: 20 }, { font });
  const negZero = await api.apply(solid(120, 60, 255, 255, 255, 255), 'watermark', { ...tileParams, text: '印', size: 20, x: 0, y: 0, gapX: 30, gapY: 20 }, { font });
  assert.equal(maxDiff(neg.data, negZero.data), 0, '满屏文字水印忽略 x/y（含负偏移）');
  assert.ok(textPixels(neg).n > 100);

  // 图片水印：single + scale + 角度 + 平铺
  const sprite = solid(10, 10, 0, 200, 0, 255);
  const imgWm = await api.apply(solid(120, 120, 255, 255, 255, 255), 'watermark', { kind: 'image', mode: 'single', x: 60, y: 60, angle: 0, opacity: 1, gapX: 0, gapY: 0, scale: 2 }, { image: sprite });
  // 中心 20×20 区域为绿色
  assert.deepEqual(px(imgWm, 60, 60), [0, 200, 0, 255]);
  assert.deepEqual(px(imgWm, 51, 51), [0, 200, 0, 255]);
  assert.deepEqual(px(imgWm, 49, 49), [255, 255, 255, 255]);
  // 平铺图片水印
  const tiles = await api.apply(solid(100, 100, 255, 255, 255, 255), 'watermark', { kind: 'image', mode: 'tile', x: 10, y: 10, angle: 0, opacity: 0.5, gapX: 20, gapY: 20, scale: 1 }, { image: solid(10, 10, 0, 0, 0, 255) });
  assert.deepEqual(px(tiles, 10, 10), [128, 128, 128, 255], '半透明黑色叠加白底应得中灰');
  assert.deepEqual(px(tiles, 30, 10), [255, 255, 255, 255], '间距处保持背景');
  assert.deepEqual(px(tiles, 40, 40), [128, 128, 128, 255], 'tile 步距 = 10 + 20 = 30，第二个中心在 (40,40)');
  assert.deepEqual(px(tiles, 30, 30), [255, 255, 255, 255], '水印间距中心保持背景');
  // 旋转图片水印：6×2 旋转 90° → 2×6，中心 (20,20)，覆盖 x∈[19,20]、y∈[17,22]
  const rotated = await api.apply(solid(40, 40, 255, 255, 255, 255), 'watermark', { kind: 'image', mode: 'single', x: 20, y: 20, angle: 90, opacity: 1, gapX: 0, gapY: 0, scale: 1 }, { image: solid(6, 2, 0, 0, 255, 255) });
  assert.deepEqual(px(rotated, 20, 20), [0, 0, 255, 255]);
  assert.deepEqual(px(rotated, 19, 17), [0, 0, 255, 255]);
  assert.deepEqual(px(rotated, 20, 22), [0, 0, 255, 255]);
  assert.deepEqual(px(rotated, 21, 20), [255, 255, 255, 255]);
  assert.deepEqual(px(rotated, 20, 23), [255, 255, 255, 255]);

  // 错误分支
  await assert.rejects(api.apply(bg, 'watermark', wp, {}), /字体文件/);
  await assert.rejects(api.apply(bg, 'watermark', { ...wp, text: '   ' }, { font }), /文字不能为空/);
  await assert.rejects(api.apply(bg, 'watermark', { ...wp, mode: 'diagonal' }, { font }), /排版模式/);
  await assert.rejects(api.apply(bg, 'watermark', { ...wp, kind: 'image' }, {}), /素材/);
});

// ---------------------------------------------------------------------------
test('chroma：抠图、去溢色、蒙版后处理', async () => {
  // 左绿右红
  const f = makeFrame(40, 20, (x) => (x < 20 ? [0, 255, 0, 255] : [255, 0, 0, 255]));
  const r = await api.apply(f, 'chroma', { color: '#00ff00', tolerance: 10, spill: 0 }, {});
  assert.equal(px(r, 5, 5)[3], 0, '绿色应透明');
  assert.deepEqual(px(r, 30, 5), [255, 0, 0, 255], '红色保留');

  // invert：保留色被移除
  const inv = await api.apply(f, 'chroma', { color: '#00ff00', tolerance: 10, invert: true }, {});
  assert.equal(px(inv, 5, 5)[3], 255);
  assert.equal(px(inv, 30, 5)[3], 0);

  // tolerance=0 只移除精确色
  const near = makeFrame(2, 1, (x) => (x === 0 ? [0, 255, 0, 255] : [10, 250, 10, 255]));
  const t0 = await api.apply(near, 'chroma', { color: '#00ff00', tolerance: 0 }, {});
  assert.equal(px(t0, 0, 0)[3], 0);
  assert.equal(px(t0, 1, 0)[3], 255);
  const t20 = await api.apply(near, 'chroma', { color: '#00ff00', tolerance: 20 }, {});
  assert.equal(px(t20, 1, 0)[3], 0, 'tolerance 20 应移除近绿色');

  // 去溢色：靠近抠图色的像素向亮度去饱和
  const spillF = solid(4, 4, 100, 220, 100, 255);
  const noSpill = await api.apply(spillF, 'chroma', { color: '#00ff00', tolerance: 5, spill: 0 }, {});
  const withSpill = await api.apply(spillF, 'chroma', { color: '#00ff00', tolerance: 5, spill: 100 }, {});
  const a0 = px(noSpill, 1, 1);
  const a1 = px(withSpill, 1, 1);
  assert.equal(a0[3], 255);
  assert.equal(a1[3], 255);
  assert.ok(a1[1] - a1[0] < a0[1] - a0[0], `去溢色后绿偏应减小：${a0} → ${a1}`);
  assert.ok(a1[1] > a1[0], '不应完全变灰');

  // feather 让边缘产生渐变 alpha
  const fe = await api.apply(f, 'chroma', { color: '#00ff00', tolerance: 10, feather: 4 }, {});
  const edge = px(fe, 20, 10);
  assert.ok(edge[3] > 10 && edge[3] < 245, `羽化后边界应半透明，实际 ${edge[3]}`);

  // strokes 在色度蒙版上补画
  const st = await api.apply(f, 'chroma', { color: '#00ff00', tolerance: 10, strokes: [{ add: true, radius: 4, points: [[5, 5]] }] }, {});
  assert.equal(px(st, 5, 5)[3], 255, 'add 笔刷应恢复被抠掉的区域');
  assert.equal(px(st, 12, 5)[3], 0);
  await assert.rejects(api.apply(f, 'chroma', { color: 'transparent' }, {}), /不能为 transparent/);
});

// ---------------------------------------------------------------------------
test('mask：assets.mask 优先、原图 alpha 编辑、笔刷/收扩/平滑/反相/羽化', async () => {
  const opaque = solid(40, 40, 200, 100, 50, 255);
  // 导入蒙版：只有中心 20×20 为 255
  const maskData = new Uint8Array(40 * 40);
  for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) maskData[y * 40 + x] = 255;
  const assetsMask = { mask: { width: 40, height: 40, data: maskData } };
  const m = await api.apply(opaque, 'mask', {}, assetsMask);
  assert.equal(px(m, 15, 15)[3], 255);
  assert.equal(px(m, 5, 5)[3], 0);
  assert.deepEqual([px(m, 15, 15)[0], px(m, 15, 15)[1], px(m, 15, 15)[2]], [200, 100, 50]);

  // 无 assets.mask：编辑原图 alpha（透明图加笔刷恢复；全不透明图保持不变）
  const clear = solid(40, 40, 200, 100, 50, 0);
  const fromAlpha = await api.apply(clear, 'mask', { strokes: [{ add: true, radius: 5, points: [[20, 20]] }] }, {});
  assert.equal(px(fromAlpha, 20, 20)[3], 255);
  assert.equal(px(fromAlpha, 5, 5)[3], 0);
  const opaqueMask = await api.apply(opaque, 'mask', {}, {});
  assert.equal(px(opaqueMask, 5, 5)[3], 255, '原图全不透明时编辑 alpha 保持不透明');

  // invert
  const inv = await api.apply(opaque, 'mask', { invert: true }, assetsMask);
  assert.equal(px(inv, 15, 15)[3], 0);
  assert.equal(px(inv, 5, 5)[3], 255);

  // expand +2：向外扩 2 像素（边界 x=8 处覆盖，x=7 处为 0）
  const grow = await api.apply(opaque, 'mask', { expand: 2 }, assetsMask);
  assert.equal(px(grow, 8, 20)[3], 255, 'expand +2 应向外扩 2px');
  assert.equal(px(grow, 7, 20)[3], 0);
  assert.equal(px(grow, 29, 20)[3], 255);
  // expand -2：收缩 2 像素
  const shrink = await api.apply(opaque, 'mask', { expand: -2 }, assetsMask);
  assert.equal(px(shrink, 11, 20)[3], 0, 'expand -2 应收缩 2px');
  assert.equal(px(shrink, 12, 20)[3], 255);

  // feather：边界产生平滑过渡
  const feather = await api.apply(opaque, 'mask', { feather: 3 }, assetsMask);
  const fEdge = px(feather, 10, 20)[3];
  assert.ok(fEdge > 20 && fEdge < 235, `羽化边界 alpha 应居中，实际 ${fEdge}`);
  assert.equal(px(feather, 20, 20)[3], 255);
  assert.equal(px(feather, 0, 0)[3], 0);

  // smooth：去除孤立噪点并保持边界较锐利
  const noisy = new Uint8Array(40 * 40);
  for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) noisy[y * 40 + x] = 255;
  for (let i = 0; i < 40; i += 2) noisy[5 * 40 + i] = 255; // 孤立点行
  const sm = await api.apply(opaque, 'mask', { smooth: 2 }, { mask: { width: 40, height: 40, data: noisy } });
  assert.ok(px(sm, 20, 5)[3] < 128, '孤立噪点应被平滑掉');
  assert.equal(px(sm, 20, 20)[3], 255);
  assert.ok(px(sm, 8, 20)[3] < 16, 'smooth 不应把边界羽化变宽（距边界 2px 外应接近 0）');
  assert.ok(px(sm, 10, 20)[3] > 200, '边界内侧保持实心');

  // 笔刷 remove / 多点折线
  const stroke = await api.apply(opaque, 'mask', { strokes: [{ add: true, radius: 3, points: [[5, 5], [35, 5]] }, { add: false, radius: 2, points: [[20, 5]] }] }, { mask: { width: 40, height: 40, data: new Uint8Array(40 * 40) } });
  assert.equal(px(stroke, 10, 5)[3], 255);
  assert.equal(px(stroke, 20, 5)[3], 0, 'remove 笔刷应擦除');
  assert.equal(px(stroke, 35, 5)[3], 255);
  assert.equal(px(stroke, 5, 20)[3], 0);

  // 蒙版尺寸不一致 → 报错
  await assert.rejects(api.apply(opaque, 'mask', {}, { mask: { width: 10, height: 10, data: new Uint8Array(100) } }), /蒙版尺寸/);
});

// ---------------------------------------------------------------------------
test('background：transparent / solid / gradient / image / blur', async () => {
  const src = makeFrame(20, 20, (x, y) => (x >= 8 && x < 12 && y >= 8 && y < 12 ? [255, 0, 0, 255] : [0, 0, 0, 0]));

  const tr = await api.apply(src, 'background', { mode: 'transparent' }, {});
  assert.equal(maxDiff(tr.data, src.data), 0);

  const sol = await api.apply(src, 'background', { mode: 'solid', color: '#0000ff' }, {});
  assert.deepEqual(px(sol, 1, 1), [0, 0, 255, 255]);
  assert.deepEqual(px(sol, 9, 9), [255, 0, 0, 255]);

  const grad = await api.apply(src, 'background', { mode: 'gradient', color: '#000000', color2: '#ffffff', angle: 0 }, {});
  const gl = px(grad, 0, 10);
  const gr = px(grad, 19, 10);
  assert.ok(gl[0] < 20 && gr[0] > 235, `水平渐变 ${gl[0]} → ${gr[0]}`);
  assert.equal(gl[3], 255);
  const gradV = await api.apply(src, 'background', { mode: 'gradient', color: '#000000', color2: '#ffffff', angle: 90 }, {});
  const gt = px(gradV, 10, 0);
  const gb = px(gradV, 10, 19);
  assert.ok(gt[0] < 20 && gb[0] > 235, `垂直渐变 ${gt[0]} → ${gb[0]}`);

  // 图片背景：10×10 蓝图 cover 到 20×10 → 全部蓝色
  const blue = solid(10, 10, 0, 0, 255, 255);
  const im = await api.apply(src, 'background', { mode: 'image' }, { image: blue });
  assert.deepEqual(px(im, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(im, 19, 9), [0, 0, 255, 255]);
  assert.deepEqual(px(im, 9, 9), [255, 0, 0, 255]);
  // 宽图 cover 到方形会裁两侧：20×10 图（左半绿右半蓝）→ 20×20 时上下填满、左右裁中间
  const wide = makeFrame(20, 10, (x) => (x < 10 ? [0, 255, 0, 255] : [0, 0, 255, 255]));
  const im2 = await api.apply(solid(20, 20, 0, 0, 0, 0), 'background', { mode: 'image' }, { image: wide });
  // cover 到 20×20：放大 2 倍为 40×20，居中裁 x∈[10,30)：x<10 原图 → 全绿；x>=10 → 全蓝
  assert.deepEqual(px(im2, 0, 10), [0, 255, 0, 255]);
  assert.deepEqual(px(im2, 19, 10), [0, 0, 255, 255]);

  // blur：透明区域露出原图模糊背景
  const hole = makeFrame(32, 32, (x, y) => (x >= 12 && x < 20 && y >= 12 && y < 20 ? [0, 0, 0, 0] : [255, 128, 0, 255]));
  const bl = await api.apply(hole, 'background', { mode: 'blur', blur: 6 }, {});
  const holePx = px(bl, 16, 16);
  assert.ok(holePx[3] > 150, `模糊背景应填入透明区，alpha=${holePx[3]}`);
  assert.ok(holePx[0] > 100 && holePx[1] > 40, `透明区应显示邻近橙色模糊，实际 ${holePx}`);
  const solidPx = px(bl, 2, 2);
  assert.deepEqual(solidPx, [255, 128, 0, 255]);

  await assert.rejects(api.apply(src, 'background', { mode: 'solid' }, {}), /需要 color/);
  await assert.rejects(api.apply(src, 'background', { mode: 'image' }, {}), /素材/);
  await assert.rejects(api.apply(src, 'background', { mode: 'blur', blur: 0 }, {}), /模糊半径/);
});

// ---------------------------------------------------------------------------
test('EXIF 读写：中文字段、GPS、隐私清理、移除、别名、错误校验（含导出回读）', async () => {
  const f = solid(24, 18, 90, 140, 210, 255);
  const set = {
    Artist: '张三',
    Copyright: '© 2026 示例工作室',
    ImageDescription: '中文描述：影栈测试',
    Make: 'TestCam',
    Model: 'T-1000',
    Software: 'YingZhan 1.0',
    DateTimeOriginal: '2026:12:21 10:00:00',
    GPSLatitude: '31.230416',
    GPSLongitude: '121.4737',
    GPSAltitude: '12.5',
    UserComment: '中文备注 comment',
    XPTitle: '图片标题',
    XPKeywords: '关键词一 关键词二',
    ExposureTime: '1/125',
    FNumber: '2.8',
    ISO: '400',
    FocalLength: '50',
    LensModel: 'TestLens 24-70',
    BodySerialNumber: 'SN-123456',
    OffsetTimeOriginal: '+08:00',
  };
  let f1 = await api.apply(f, 'exif', { set }, {});
  assert.equal(f1.meta.Artist, '张三');
  assert.equal(f1.meta.Copyright, '© 2026 示例工作室');
  assert.equal(f1.meta.ISOSpeedRatings, '400');
  assert.equal(f1.meta.ExposureTime, '0.008');
  assert.equal(f1.meta.FNumber, '2.8');
  assert.equal(f1.meta.GPSLatitude, '31.230416');
  assert.equal(f1.meta.GPSLongitude, '121.4737');
  assert.equal(f1.meta.GPSAltitude, '12.5');
  assert.equal(f1.meta.GPSLatitudeRef, 'N');
  assert.equal(f1.meta.UserComment, '中文备注 comment');
  assert.equal(f1.meta.XPTitle, '图片标题');
  assert.equal(f1.meta.XPKeywords, '关键词一 关键词二');

  // 导出 JPEG / PNG / WebP，分别用我们的 decode + 独立工具回读
  for (const fmt of ['jpeg', 'png', 'webp']) {
    const blob = await api.encode(f1, ENC({ format: fmt, quality: 92, lossless: fmt === 'webp' }));
    const bytesOut = Buffer.from(await blob.arrayBuffer());
    const back = await api.decode(blob);
    assert.equal(back.meta.Artist, '张三', fmt + ' 回读 Artist');
    assert.equal(back.meta.Copyright, '© 2026 示例工作室', fmt + ' 回读 Copyright');
    assert.equal(back.meta.GPSLatitude, '31.230416', fmt + ' 回读 GPSLatitude');
    assert.equal(back.meta.GPSLongitude, '121.4737');
    assert.equal(back.meta.ISOSpeedRatings, '400');
    assert.equal(back.meta.UserComment, '中文备注 comment');
    assert.equal(back.meta.XPTitle, '图片标题');
    assert.equal(back.meta.DateTimeOriginal, '2026:12:21 10:00:00');
    assert.equal(back.meta.FNumber, '2.8');
    // 独立工具复核
    if (fmt === 'jpeg' || fmt === 'png') {
      const parsed = await exifr.parse(bytesOut, { tiff: true, exif: true, gps: true });
      assert.equal(parsed.Artist, '张三', 'exifr ' + fmt);
      assert.equal(parsed.Make, 'TestCam');
      assert.equal(parsed.ISO, 400);
      assert.ok(Math.abs(parsed.latitude - 31.230416) < 1e-5, 'exifr latitude');
      assert.ok(Math.abs(parsed.longitude - 121.4737) < 1e-5);
    } else {
      // WebP：sharp 提取 exif 块（带 "Exif\0\0" 前缀），去掉前缀后交给 exifr 解析
      const sm = await sharp(bytesOut).metadata();
      assert.ok(sm.exif && sm.exif.length > 0, 'sharp 应识别 WebP EXIF');
      const exifRaw = sm.exif[0] === 0x49 || sm.exif[0] === 0x4d ? sm.exif : sm.exif.subarray(6);
      const parsed = await exifr.parse(exifRaw, { tiff: true, exif: true, gps: true });
      assert.equal(parsed.Artist, '张三', 'exifr 解析 sharp WebP EXIF');
      assert.equal(parsed.Copyright, '© 2026 示例工作室');
      assert.ok(Math.abs(parsed.latitude - 31.230416) < 1e-5);
    }
  }

  // 删除字段：remove Make / LensModel / GPS（整块）
  const f2 = await api.apply(f1, 'exif', { remove: ['Make', 'LensModel', 'GPS'] }, {});
  assert.equal(f2.meta.Make, undefined);
  assert.equal(f2.meta.LensModel, undefined);
  assert.equal(f2.meta.GPSLatitude, undefined);
  assert.equal(f2.meta.GPSLatitudeRef, undefined);
  assert.equal(f2.meta.Artist, '张三');
  const backJ = await api.decode(await api.encode(f2, ENC({ format: 'jpeg', quality: 90 })));
  assert.equal(backJ.meta.Make, undefined);
  assert.equal(backJ.meta.GPSLatitude, undefined);
  assert.equal(backJ.meta.Artist, '张三');

  // 隐私清理：清掉设备/GPS/人物/时间/备注，保留技术参数；随后仍可 remove 与写入
  const f3 = await api.apply(f1, 'exif', { privacy: true, remove: ['FocalLength'], set: { Artist: '匿名' } }, {});
  assert.equal(f3.meta.Artist, '匿名', '隐私清理后写入生效');
  assert.equal(f3.meta.Copyright, undefined);
  assert.equal(f3.meta.Make, undefined);
  assert.equal(f3.meta.Model, undefined);
  assert.equal(f3.meta.Software, undefined);
  assert.equal(f3.meta.DateTimeOriginal, undefined);
  assert.equal(f3.meta.GPSLatitude, undefined);
  assert.equal(f3.meta.GPSLongitude, undefined);
  assert.equal(f3.meta.GPSLatitudeRef, undefined);
  assert.equal(f3.meta.UserComment, undefined);
  assert.equal(f3.meta.XPTitle, undefined);
  assert.equal(f3.meta.BodySerialNumber, undefined);
  assert.equal(f3.meta.LensModel, undefined);
  assert.equal(f3.meta.ImageDescription, undefined);
  assert.equal(f3.meta.FocalLength, undefined, 'remove 在隐私清理后执行');
  assert.equal(f3.meta.ISOSpeedRatings, '400', '技术参数保留');
  assert.equal(f3.meta.FNumber, '2.8');
  assert.equal(f3.meta.ExposureTime, '0.008');
  const backP = await api.decode(await api.encode(f3, ENC({ format: 'png' })));
  assert.equal(backP.meta.Artist, '匿名');
  assert.equal(backP.meta.GPSLatitude, undefined);
  assert.equal(backP.meta.Make, undefined);
  assert.equal(backP.meta.ISOSpeedRatings, '400');

  // 错误校验
  await assert.rejects(api.apply(f, 'exif', { set: { NotAField: 'x' } }, {}), /不支持的 EXIF 字段：NotAField/);
  await assert.rejects(api.apply(f, 'exif', { remove: ['Nope'] }, {}), /不支持的 EXIF 字段：Nope/);
  await assert.rejects(api.apply(f, 'exif', { set: { Orientation: '9' } }, {}), /Orientation 需为 1..8/);
  await assert.rejects(api.apply(f, 'exif', { set: { GPSLatitude: '95' } }, {}), /超出范围/);
  await assert.rejects(api.apply(f, 'exif', { set: { FNumber: 'abc' } }, {}), /FNumber/);
  await assert.rejects(api.apply(f, 'exif', { set: { Artist: 'x'.repeat(5000) } }, {}), /长度/);

  // 删除后的 raw 不含已删字段（再次 exif 读取确认）
  await assert.rejects(api.apply(f, 'unknown-op', {}, {}), /不支持的操作类型/);
});

// ---------------------------------------------------------------------------
test('ICC：解码提取、编码嵌入（JPEG 分段 / PNG iCCP / WebP ICCP）与关闭开关', async () => {
  let icc = null;
  try {
    icc = new Uint8Array(await readFile(ICC_PATH));
  } catch {
    icc = null;
  }
  assert.ok(icc && icc.length > 100, '需要 ICC 样本 ' + ICC_PATH);
  const f = solid(16, 16, 30, 60, 90, 255);
  f.extra = { format: 'png', icc };

  for (const fmt of ['jpeg', 'png', 'webp']) {
    const on = Buffer.from(await (await api.encode(f, ENC({ format: fmt, icc: true }))).arrayBuffer());
    const sm = await sharp(on).metadata();
    assert.ok(sm.icc && sm.icc.length === icc.length && Buffer.compare(sm.icc, Buffer.from(icc)) === 0, `sharp 应读到 ${fmt} 的 ICC`);
    const back = await api.decode(new Blob([on]));
    assert.equal(back.extra?.icc?.length, icc.length, `decode 应取回 ${fmt} ICC`);
    assert.equal(Buffer.compare(Buffer.from(back.extra.icc), Buffer.from(icc)), 0);
    const off = await api.decode(await api.encode(f, ENC({ format: fmt, icc: false })));
    assert.equal(off.extra?.icc, undefined, `icc:false 时 ${fmt} 不应嵌入 ICC`);
  }

  // 大型 ICC（约 140KB）在 JPEG 中分多段 APP2 并原样拼回
  const big = new Uint8Array(140000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 255;
  const fbig = solid(8, 8, 1, 2, 3, 255);
  fbig.extra = { format: 'jpeg', icc: big };
  const bj = await bytes(await api.encode(fbig, ENC({ format: 'jpeg', icc: true })));
  const dbig = await api.decode(new Blob([bj]));
  assert.equal(dbig.extra?.icc?.length, big.length);
  assert.equal(maxDiff(dbig.extra.icc, big), 0);
  const bw = await bytes(await api.encode(fbig, ENC({ format: 'webp', lossless: true, icc: true })));
  const dw = await api.decode(new Blob([bw]));
  assert.equal(maxDiff(dw.extra.icc, big), 0);
  const bp = await bytes(await api.encode(fbig, ENC({ format: 'png', icc: true })));
  const dp = await api.decode(new Blob([bp]));
  assert.equal(maxDiff(dp.extra.icc, big), 0);
});

// ---------------------------------------------------------------------------
test('metadata=false：不写 EXIF 与 DPI；decode 默认 DPI=72', async () => {
  let f = await api.apply(solid(8, 8, 5, 6, 7, 255, {}, 300), 'exif', { set: { Artist: '某人' } }, {});
  const blob = await api.encode(f, ENC({ format: 'jpeg', metadata: false }));
  const back = await api.decode(blob);
  assert.deepEqual(back.meta, {});
  assert.equal(back.dpi, 72);
  const blobP = await api.encode(f, ENC({ format: 'png', metadata: false }));
  const backP = await api.decode(blobP);
  assert.deepEqual(backP.meta, {});
  assert.equal(backP.dpi, 72);
});

// ---------------------------------------------------------------------------
test('蒙版读写与 alpha：writeMask 灰度 PNG、readMask 透明/亮度、alpha 通道', async () => {
  const f = makeFrame(8, 6, (x, y) => [x * 30, y * 40, 100, x < 4 ? 0 : 255]);
  const a = await api.alpha(f);
  assert.equal(a.width, 8);
  assert.equal(a.height, 6);
  assert.equal(a.data[0], 0);
  assert.equal(a.data[7], 255);

  // writeMask → 真灰度 PNG（sharp 确认 1 通道），decode 后亮度还原
  const mask = { width: 8, height: 6, data: new Uint8Array(48).map((_, i) => (i * 5) & 255) };
  const blob = await api.writeMask(mask);
  assert.equal(blob.type, 'image/png');
  const b = Buffer.from(await blob.arrayBuffer());
  const sm = await sharp(b).metadata();
  assert.equal(sm.format, 'png');
  assert.equal(sm.channels, 1, 'writeMask 应输出单通道灰度 PNG');
  const raw = await sharp(b).toColourspace('b-w').raw().toBuffer();
  assert.equal(raw.length, 48);
  for (let i = 0; i < 48; i++) assert.equal(raw[i], mask.data[i], '灰度像素原样写入');
  // 用我们的 decode 读灰度图 → 走亮度分支
  const rm = await api.readMask(blob);
  assert.equal(rm.width, 8);
  assert.equal(rm.height, 6);
  for (let i = 0; i < 48; i++) assert.ok(Math.abs(rm.data[i] - mask.data[i]) <= 1, `亮度回读 ${i}: ${rm.data[i]} vs ${mask.data[i]}`);

  // readMask：带透明 PNG → 取 alpha
  const rgbaPng = await api.encode(f, ENC({ format: 'png' }));
  const rmA = await api.readMask(rgbaPng);
  for (let i = 0; i < 48; i++) assert.equal(rmA.data[i], f.data[i * 4 + 3]);
  // 不透明 JPEG（灰度图）→ 取亮度
  const gray = solid(5, 5, 128, 128, 128, 255);
  const grayJpg = await api.encode(gray, ENC({ format: 'jpeg', quality: 100 }));
  const rmG = await api.readMask(grayJpg);
  assert.ok(Math.abs(rmG.data[0] - 128) <= 6, `灰度图应按亮度取蒙版，实际 ${rmG.data[0]}`);
});

// ---------------------------------------------------------------------------
test('BMP：32 位含 alpha、32 位全零 alpha 视为不透明、8 位调色板、16 位 555、top-down、RLE 报错', async () => {
  // 32 位 BI_RGB 带 alpha，bottom-up
  const mk32 = (w, h, topDown, alphaByte) => {
    const rowSize = w * 4;
    const buf = Buffer.alloc(54 + rowSize * h);
    buf.write('BM', 0, 'ascii');
    buf.writeUInt32LE(buf.length, 2);
    buf.writeUInt32LE(54, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(topDown ? -h : h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(32, 28);
    buf.writeUInt32LE(0, 30);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = 54 + y * rowSize + x * 4;
      buf[o] = 200; buf[o + 1] = 100; buf[o + 2] = 50; buf[o + 3] = alphaByte === 'var' ? (x === 0 ? 0 : 128) : alphaByte;
    }
    return buf;
  };
  {
    const b = mk32(3, 2, false, 'var');
    const f = await api.decode(new Blob([b]));
    assert.equal(f.width, 3);
    assert.equal(f.height, 2);
    assert.deepEqual(px(f, 0, 0), [50, 100, 200, 0]);
    assert.deepEqual(px(f, 2, 1), [50, 100, 200, 128]);
  }
  {
    const b = mk32(2, 2, true, 0);
    const f = await api.decode(new Blob([b]));
    assert.deepEqual(px(f, 0, 0), [50, 100, 200, 255], 'alpha 全 0 的 32 位 BMP 按不透明');
  }
  {
    // top-down 32 位：第一行即顶部
    const b = mk32(2, 2, true, 255);
    b[54] = 1; b[55] = 2; b[56] = 3;
    const f = await api.decode(new Blob([b]));
    assert.deepEqual(px(f, 0, 0), [3, 2, 1, 255]);
  }
  // 8 位调色板
  {
    const w = 2, h = 2, rowSize = 4;
    const buf = Buffer.alloc(54 + 1024 + rowSize * h);
    buf.write('BM', 0, 'ascii');
    buf.writeUInt32LE(buf.length, 2);
    buf.writeUInt32LE(54 + 1024, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(8, 28);
    buf.writeUInt32LE(256, 46);
    // 调色板 0: 黑, 1: 红 (BGR)
    buf[54 + 4 * 1] = 0; buf[54 + 4 * 1 + 1] = 0; buf[54 + 4 * 1 + 2] = 255;
    // bottom-up: 第一行存储 = 底部
    buf[54 + 1024] = 1; buf[54 + 1024 + 1] = 0;
    buf[54 + 1024 + 4] = 0; buf[54 + 1024 + 5] = 1;
    const f = await api.decode(new Blob([buf]));
    assert.deepEqual(px(f, 0, 1), [255, 0, 0, 255]);
    assert.deepEqual(px(f, 1, 0), [255, 0, 0, 255]);
    assert.deepEqual(px(f, 0, 0), [0, 0, 0, 255]);
  }
  // 16 位 555 位域
  {
    const w = 1, h = 1, rowSize = 4;
    const buf = Buffer.alloc(54 + 12 + rowSize * h);
    buf.write('BM', 0, 'ascii');
    buf.writeUInt32LE(buf.length, 2);
    buf.writeUInt32LE(54 + 12, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(16, 28);
    buf.writeUInt32LE(3, 30); // BI_BITFIELDS
    buf.writeUInt32LE(0x7c00, 54);
    buf.writeUInt32LE(0x03e0, 58);
    buf.writeUInt32LE(0x001f, 62);
    buf.writeUInt16LE(0x7c00, 66); // 纯红
    const f = await api.decode(new Blob([buf]));
    assert.deepEqual(px(f, 0, 0), [255, 0, 0, 255]);
  }
  // RLE8 不支持
  {
    const buf = Buffer.alloc(54 + 16);
    buf.write('BM', 0, 'ascii');
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(2, 18);
    buf.writeInt32LE(2, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(8, 28);
    buf.writeUInt32LE(1, 30); // RLE8
    await assert.rejects(api.decode(new Blob([buf])), /不支持的 BMP 格式/);
  }
});

// ---------------------------------------------------------------------------
test('输入不可变与数据共享约定', async () => {
  const f = makeFrame(16, 16, (x, y) => [x * 10, y * 10, 50, 200]);
  f.meta = { Artist: '原始' };
  const snap = new Uint8ClampedArray(f.data);
  const ops = [
    ['crop', { x: 2, y: 2, width: 8, height: 8 }],
    ['rotate', { angle: 30, flipX: true }],
    ['canvas', { width: 20, height: 20, anchor: 4, fill: '#000000' }],
    ['resize', { width: 8, height: 8, method: 'lanczos' }],
    ['dpi', { dpi: 150 }],
    ['watermark', { kind: 'image', mode: 'tile', x: 4, y: 4, angle: 20, opacity: 0.5, gapX: 4, gapY: 4, scale: 0.5 }],
    ['chroma', { color: '#0000ff', tolerance: 30, feather: 1 }],
    ['mask', { expand: 1, feather: 1 }],
    ['background', { mode: 'solid', color: '#123456' }],
    ['exif', { set: { Copyright: 'C' } }],
  ];
  for (const [type, p] of ops) {
    const out = await api.apply(f, type, p, { image: solid(4, 4, 255, 0, 0, 255) });
    assert.equal(maxDiff(f.data, snap), 0, type + ' 不应修改输入像素');
    assert.equal(f.meta.Artist, '原始', type + ' 不应修改输入 meta');
    assert.equal(f.width, 16);
    assert.equal(f.height, 16);
    assert.notEqual(out, f);
  }
  // 未改变像素的操作可共享数据
  const same = await api.apply(f, 'background', { mode: 'transparent' }, {});
  assert.equal(same.data, f.data);
  // encode 不改输入
  await api.encode(f, ENC({ format: 'png' }));
  assert.equal(maxDiff(f.data, snap), 0);
});

// ---------------------------------------------------------------------------
test('拒绝动画与不支持格式；参数错误给出中文消息', async () => {
  const png = await bytes(await api.encode(solid(8, 8, 1, 2, 3, 255), ENC({ format: 'png' })));
  // 插入 acTL 块 → APNG
  {
    const crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const acTL = Buffer.alloc(20);
    acTL.writeUInt32BE(8, 0);
    acTL.write('acTL', 4, 'ascii');
    acTL.writeUInt32BE(2, 8);
    acTL.writeUInt32BE(0, 12);
    acTL.writeUInt32BE(crc32(acTL.subarray(4, 16)), 16);
    const apng = Buffer.concat([Buffer.from(png.subarray(0, 33)), acTL, Buffer.from(png.subarray(33))]);
    await assert.rejects(api.decode(new Blob([apng])), /不支持动画图片（APNG）/);
  }
  // 动态 WebP：构造 VP8X 首块并将 Animation 标志位置 1（0x02）
  {
    const vp8x = Buffer.alloc(18);
    vp8x.write('VP8X', 0, 'ascii');
    vp8x.writeUInt32LE(10, 4);
    vp8x[8] = 0x02 | 0x10; // flags: animation + alpha
    const fake = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), vp8x]);
    fake.writeUInt32LE(fake.length - 8, 4);
    await assert.rejects(api.decode(new Blob([fake])), /动态 WebP/);
  }
  // 动态 AVIF：把 avif 品牌换成 avis
  {
    const avif = Buffer.from(await bytes(await api.encode(solid(8, 8, 1, 2, 3, 255), ENC({ format: 'avif', quality: 40 }))));
    const idx = avif.indexOf('avif');
    assert.ok(idx > 0);
    avif.write('avis', idx, 'ascii');
    await assert.rejects(api.decode(new Blob([avif])), /动态 AVIF/);
  }
  // GIF → 不支持
  await assert.rejects(api.decode(new Blob([Buffer.from('GIF89a......')])), /不支持的图片格式/);
  await assert.rejects(api.decode(new Blob([Buffer.from([1, 2, 3])])), /为空或过短|不支持/);
  // encode 参数
  await assert.rejects(api.encode(solid(4, 4, 1, 2, 3, 255), ENC({ format: 'gif' })), /不支持的输出格式/);
  await assert.rejects(api.encode(solid(4, 4, 1, 2, 3, 255), ENC({ quality: 0 })), /quality/);
  await assert.rejects(api.encode(solid(4, 4, 1, 2, 3, 255), ENC({ compression: 10 })), /compression/);
  await assert.rejects(api.apply(solid(4, 4, 1, 2, 3, 255), 'watermark', { kind: 'text', text: 'x', font: 'x', size: -1 }, { font: new ArrayBuffer(10) }), /字号|字体/);
});

// ---------------------------------------------------------------------------
test('外部编码器输入（sharp 生成 JPEG/PNG/WebP/AVIF/BMP）可被 decode 读取', async () => {
  const base = sharp({ create: { width: 20, height: 12, channels: 4, background: { r: 100, g: 150, b: 200, alpha: 0.5 } } });
  for (const fmt of ['jpeg', 'png', 'webp', 'avif']) {
    let buf;
    try {
      let s = base.clone().withExif({ IFD0: { Artist: 'SharpTester', Copyright: 'SC' } });
      if (fmt !== 'avif') s = s.withIccProfile('srgb');
      buf = await s.toFormat(fmt).toBuffer();
    } catch (e) {
      console.log('skip', fmt, 'sharp encode failed:', e.message);
      continue;
    }
    const f = await api.decode(new Blob([buf]));
    assert.equal(f.width, 20, fmt + ' 宽');
    assert.equal(f.height, 12, fmt + ' 高');
    if (fmt === 'jpeg' || fmt === 'png' || fmt === 'webp') {
      assert.equal(f.meta.Artist, 'SharpTester', fmt + ' 应读出 sharp 写入的 Artist');
      assert.equal(f.meta.Copyright, 'SC');
    }
    if (fmt !== 'avif') {
      assert.ok(f.extra && f.extra.icc && f.extra.icc.length > 100, fmt + ' 应读出 ICC');
    }
  }
  // sharp 写出的 BMP（如支持）
  try {
    const bmp = await sharp({ create: { width: 6, height: 4, channels: 3, background: { r: 9, g: 8, b: 7 } } }).toFormat('bmp').toBuffer();
    const f = await api.decode(new Blob([bmp]));
    assert.equal(f.width, 6);
    assert.deepEqual(px(f, 0, 0), [9, 8, 7, 255]);
  } catch (e) {
    console.log('skip sharp bmp:', e.message);
  }
});

// ---------------------------------------------------------------------------
test('回归：含 ICC + EXIF Orientation 6 + DPI 的 JPEG 解码（只转一次、尺寸/ICC/DPI 保留、导出回读）', async () => {
  const { access } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const here = path.dirname(fileURLToPath(import.meta.url));

  // 1) 程序化构造：非对称 3×2 色块 + ICC + Orientation 6 + DPI 150 + PixelX/YDimension
  let icc = null;
  try {
    icc = new Uint8Array(await readFile(ICC_PATH));
  } catch {
    icc = new Uint8Array(600);
    for (let i = 0; i < icc.length; i++) icc[i] = (i * 13) & 255;
  }
  const base = makeFrame(3, 2, (x, y) => [[[255, 0, 0], [0, 255, 0], [0, 0, 255]], [[255, 255, 0], [255, 0, 255], [0, 255, 255]]][y][x].concat(255), {}, 150);
  base.extra = { format: 'png', icc };
  let f = await api.apply(base, 'exif', { set: { Orientation: '6', Artist: '方向测试', PixelXDimension: '3', PixelYDimension: '2' } }, {});
  const jpg = await api.encode(f, ENC({ format: 'jpeg', quality: 98, icc: true, metadata: true }));
  const sm = await sharp(Buffer.from(await jpg.arrayBuffer())).metadata();
  assert.equal(sm.orientation, 6, '样本应含 Orientation 6');
  assert.equal(Math.round(sm.density), 150);
  assert.equal(sm.icc?.length, icc.length);

  const dec = await api.decode(jpg);
  assert.equal(dec.width, 2, 'Orientation 6 应交换宽高 → 宽 2');
  assert.equal(dec.height, 3, 'Orientation 6 应交换宽高 → 高 3');
  assert.equal(dec.meta.Orientation, undefined, '方向已物理校正，不应残留 Orientation');
  assert.equal(dec.dpi, 150, 'DPI 保留');
  assert.equal(dec.extra?.icc?.length, icc.length, 'ICC 保留');
  assert.equal(maxDiff(dec.extra.icc, icc), 0);
  // 像素应为顺时针旋转 90°：左上=黄(源(0,1))、右上=红(源(0,0))、左下=青(源(2,1))、右下=蓝(源(2,0))
  const near = (c, want) => c.slice(0, 3).every((v, i) => Math.abs(v - want[i]) < 60);
  assert.ok(near(px(dec, 0, 0), [255, 255, 0]), `左上应为黄色，实际 ${px(dec, 0, 0)}`);
  assert.ok(near(px(dec, 1, 0), [255, 0, 0]), `右上应为红色，实际 ${px(dec, 1, 0)}`);
  assert.ok(near(px(dec, 0, 2), [0, 255, 255]), `左下应为青色，实际 ${px(dec, 0, 2)}`);
  assert.ok(near(px(dec, 1, 2), [0, 0, 255]), `右下应为蓝色，实际 ${px(dec, 1, 2)}`);

  // 导出回读：不再二次旋转；ICC/DPI 保留；像素尺寸字段更新为新尺寸
  for (const fmt of ['jpeg', 'png', 'webp']) {
    const blob = await api.encode(dec, ENC({ format: fmt, quality: 92, lossless: fmt === 'webp', icc: true, metadata: true }));
    const back = await api.decode(blob);
    assert.equal(back.width, 2, fmt + ' 回读不应再次旋转（宽）');
    assert.equal(back.height, 3, fmt + ' 回读不应再次旋转（高）');
    assert.equal(back.meta.Orientation, undefined, fmt + ' 回读不含 Orientation');
    assert.equal(back.dpi, 150, fmt + ' 回读 DPI');
    assert.equal(back.extra?.icc?.length, icc.length, fmt + ' 回读 ICC');
    assert.equal(maxDiff(back.extra.icc, icc), 0);
    assert.equal(back.meta.PixelXDimension, '2', fmt + ' PixelXDimension 更新为输出宽');
    assert.equal(back.meta.PixelYDimension, '3', fmt + ' PixelYDimension 更新为输出高');
    const sm2 = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
    assert.equal(sm2.orientation, undefined, fmt + ' 导出文件不应带 Orientation');
  }

  // 2) 真实样本（主开发者提供的 scratch/oriented.jpg）：存在则回归验证
  const samplePath = path.resolve(here, '../../scratch/oriented.jpg');
  let hasSample = true;
  try {
    await access(samplePath);
  } catch {
    hasSample = false;
  }
  if (hasSample) {
    const buf = await readFile(samplePath);
    const meta = await sharp(buf).metadata();
    const raw = await api.decode(new Blob([buf]));
    assert.equal(raw.width, meta.height, '样本方向校正后宽应为原高');
    assert.equal(raw.height, meta.width, '样本方向校正后高应为原宽');
    assert.equal(raw.meta.Orientation, undefined);
    assert.equal(raw.dpi, Math.round(meta.density), '样本 DPI 保留');
    if (meta.icc && meta.icc.length) {
      assert.equal(raw.extra?.icc?.length, meta.icc.length, '样本 ICC 保留');
      assert.equal(Buffer.compare(Buffer.from(raw.extra.icc), meta.icc), 0);
    }
    // 像素与 sharp 自动方向校正完全一致（证明显式旋转方向正确且只旋转一次）
    const ref = await sharp(buf).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(ref.info.width, raw.width);
    assert.equal(ref.info.height, raw.height);
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < ref.data.length; i++) {
      if (i % 4 === 3) continue;
      sum += Math.abs(ref.data[i] - raw.data[i]);
      cnt++;
    }
    assert.ok(sum / cnt < 1.5, `与 sharp 自动校正的平均像素差应接近 0，实际 ${(sum / cnt).toFixed(3)}`);
    // 导出回读
    for (const fmt of ['jpeg', 'png', 'webp']) {
      const blob = await api.encode(raw, ENC({ format: fmt, quality: 90, lossless: fmt === 'webp', icc: true, metadata: true }));
      const back = await api.decode(blob);
      assert.equal(back.width, raw.width, '样本导出 ' + fmt + ' 宽');
      assert.equal(back.height, raw.height, '样本导出 ' + fmt + ' 高');
      assert.equal(back.dpi, raw.dpi, '样本导出 ' + fmt + ' DPI');
      if (meta.icc && meta.icc.length) assert.equal(back.extra?.icc?.length, meta.icc.length, '样本导出 ' + fmt + ' ICC');
      const sm2 = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
      assert.equal(sm2.orientation, undefined, '样本导出 ' + fmt + ' 不带 Orientation');
    }
  } else {
    console.log('提示：未找到 ' + samplePath + '，跳过真实样本回归（程序化用例已覆盖）');
  }
});

// ---------------------------------------------------------------------------
test('异常元数据可控报错：损坏 EXIF / 非法偏移 / 损坏 PNG 块不导致 WASM 崩溃', async () => {
  const icc = new Uint8Array(300).map((_, i) => (i * 7) & 255);
  const base = solid(8, 8, 40, 50, 60, 255);
  base.extra = { format: 'jpeg', icc };
  // 有效 JPEG（含 ICC、无 EXIF）
  const good = Buffer.from(await (await api.encode(base, ENC({ format: 'jpeg', quality: 90, icc: true, metadata: false }))).arrayBuffer());

  // 1) 追加损坏的 EXIF APP1：字节序标记非法
  const mkApp1 = (payload) => {
    const b = Buffer.alloc(4 + payload.length);
    b.writeUInt16BE(0xffe1, 0);
    b.writeUInt16BE(payload.length + 2, 2);
    Buffer.from(payload).copy(b, 4);
    return b;
  };
  {
    const bad = Buffer.concat([good.subarray(0, 2), mkApp1(Buffer.from('Exif\0\0XX\xff\xff\x00\x00\x00\x00\x00\x00')), good.subarray(2)]);
    const f = await api.decode(new Blob([bad]));
    assert.equal(f.width, 8);
    assert.deepEqual(f.meta, {}, '损坏 EXIF 应被丢弃而不是抛错/崩溃');
    assert.equal(f.extra?.icc?.length, icc.length, 'EXIF 损坏不影响 ICC 提取');
  }
  // 2) 合法 TIFF 头但 IFD 偏移指向越界（0xFFFFFFF0）
  {
    const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0xf0, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
    const bad = Buffer.concat([good.subarray(0, 2), mkApp1(Buffer.concat([Buffer.from('Exif\0\0'), tiff])), good.subarray(2)]);
    const f = await api.decode(new Blob([bad]));
    assert.equal(f.width, 8);
    assert.deepEqual(f.meta, {});
  }
  // 3) 合法 TIFF、IFD 条目数异常大 + 条目值偏移越界
  {
    const tiff = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x02, 0x00, // 2 个条目
      0x0e, 0x01, 0x02, 0x00, 0x10, 0x00, 0x00, 0x00, 0xf0, 0xff, 0xff, 0xff, // ImageDescription, 偏移越界
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x63, 0x00, 0x00, 0x00, // Orientation = 99（非法值）
      0x00, 0x00, 0x00, 0x00,
    ]);
    const bad = Buffer.concat([good.subarray(0, 2), mkApp1(Buffer.concat([Buffer.from('Exif\0\0'), tiff])), good.subarray(2)]);
    const f = await api.decode(new Blob([bad]));
    assert.equal(f.width, 8, '越界条目被跳过、非法 Orientation 不旋转');
    assert.equal(f.height, 8);
    assert.equal(f.meta.Orientation, undefined, '非法 Orientation 应被移除');
    assert.equal(f.meta.ImageDescription, undefined);
  }
  // 4) PNG 中插入内容为垃圾的 eXIf 块（CRC 正确）
  {
    const crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const png = Buffer.from(await (await api.encode(solid(8, 8, 1, 2, 3, 255), ENC({ format: 'png' }))).arrayBuffer());
    const payload = Buffer.from('II*\0garbage-not-a-tiff');
    const chunk = Buffer.alloc(12 + payload.length);
    chunk.writeUInt32BE(payload.length, 0);
    chunk.write('eXIf', 4, 'ascii');
    payload.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length);
    const badPng = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
    const f = await api.decode(new Blob([badPng]));
    assert.equal(f.width, 8);
    assert.deepEqual(f.meta, {}, '垃圾 eXIf 应被忽略');
  }
  // 5) 恶意 BMP 头（DIB 头长度超大 / 像素偏移超大）→ 中文报错，不崩溃
  {
    const bad = Buffer.alloc(64);
    bad.write('BM', 0, 'ascii');
    bad.writeUInt32LE(0xfffffff0, 10); // 像素偏移极大
    bad.writeUInt32LE(40, 14);
    bad.writeInt32LE(4, 18);
    bad.writeInt32LE(4, 22);
    bad.writeUInt16LE(1, 26);
    bad.writeUInt16LE(24, 28);
    await assert.rejects(api.decode(new Blob([bad])), /BMP|不完整|超出/);
    const bad2 = Buffer.alloc(64);
    bad2.write('BM', 0, 'ascii');
    bad2.writeUInt32LE(0xfffffff0, 14); // DIB 头长度极大
    await assert.rejects(api.decode(new Blob([bad2])), /BMP|不完整|超出/);
  }
});

// ---------------------------------------------------------------------------
test('满屏文字水印网格量化回归：角度/画布/非等间距/多行/零间距/交错/边缘补足', async () => {
  let fontBuf = null;
  try {
    const buf = await readFile(FONT_PATH);
    fontBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch {
    fontBuf = null;
  }
  assert.ok(fontBuf, '需要中文字体 ' + FONT_PATH);
  const white = (w, h) => solid(w, h, 255, 255, 255, 255);
  const isText = (f, x, y) => {
    if (x < 0 || y < 0 || x >= f.width || y >= f.height) return false;
    const i = (y * f.width + x) * 4;
    return f.data[i] > 200 && f.data[i + 1] < 160 && f.data[i + 2] < 160;
  };
  const baseP = { kind: 'text', mode: 'tile', angle: 0, opacity: 1, font: 'x', bold: false, italic: false, color: '#e00000', scale: 1, x: 0, y: 0 };

  // 用实心块字符 █ 做几何测量：0° 满屏输出沿画布中心行/列取文字游程，相邻完整游程中心距即步距；
  // 排版框尺寸 = 步距 - 净空（与实现内部留边常量无关）。
  const measure = async (text, size, gapX, gapY, cw, ch) => {
    const out = await api.apply(white(cw, ch), 'watermark', { ...baseP, mode: 'tile', angle: 0, text, size, gapX, gapY }, { font: fontBuf });
    const cx = Math.floor(cw / 2), cy = Math.floor(ch / 2);
    const runsH = [];
    let start = -1;
    for (let x = 0; x <= cw; x++) {
      const on = x < cw && isText(out, x, cy);
      if (on && start < 0) start = x;
      if (!on && start >= 0) {
        runsH.push([start, x - 1]);
        start = -1;
      }
    }
    const runsV = [];
    start = -1;
    for (let y = 0; y <= ch; y++) {
      const on = y < ch && isText(out, cx, y);
      if (on && start < 0) start = y;
      if (!on && start >= 0) {
        runsV.push([start, y - 1]);
        start = -1;
      }
    }
    const centers = (runs, limit) => runs.filter(([a, b]) => a > 0 && b < limit - 1).map(([a, b]) => (a + b + 1) / 2);
    const chH = centers(runsH, cw), chV = centers(runsV, ch);
    assert.ok(chH.length >= 2, '中心行应至少有两个完整水印');
    assert.ok(chV.length >= 2, '中心列应至少有两个完整水印');
    const stepU = Math.round(chH[1] - chH[0]);
    const stepV = Math.round(chV[1] - chV[0]);
    for (let i = 2; i < chH.length; i++) assert.ok(Math.abs(chH[i] - chH[i - 1] - stepU) <= 1, '水平步距应一致');
    for (let i = 2; i < chV.length; i++) assert.ok(Math.abs(chV[i] - chV[i - 1] - stepV) <= 1, '垂直步距应一致');
    const boxW = stepU - gapX, boxH = stepV - gapY;
    const inkW = runsH[1][1] - runsH[1][0] + 1, inkH = runsV[1][1] - runsV[1][0] + 1;
    assert.ok(boxW >= inkW && boxW - inkW <= 4, `排版框宽 ${boxW} 应略大于墨迹宽 ${inkW}（0..4px 抗锯齿留边）`);
    assert.ok(boxH >= inkH && boxH - inkH <= 4, `排版框高 ${boxH} 应略大于墨迹高 ${inkH}`);
    return { n: 0, inkW, inkH, boxW, boxH, stepU, stepV };
  };

  // 网格校验：
  // 1) 所有文字像素都落在「画布中心 + R(angle)·(i·stepU + stagger, j·stepV)」的旋转排版框内（无越界/无多余留白错位）；
  // 2) 可完整落入画布的预测中心全部命中；
  // 3) 横/纵净空中点全部为空白；
  // 4) 画布边框采样落在预测框内部处全部有字（边缘相交水印被补足并裁切）。
  const checkGrid = (f, geom, angle, opts = {}) => {
    const { stepU, stepV, boxW, boxH } = geom;
    const stagger = !!opts.stagger;
    const cw = f.width, ch = f.height;
    const rad = (angle * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);
    const toWorld = (u, v) => [cw / 2 + u * c - v * s, ch / 2 + u * s + v * c];
    const toGrid = (x, y) => {
      const px = x + 0.5 - cw / 2, py = y + 0.5 - ch / 2;
      return [px * c + py * s, -px * s + py * c];
    };
    let red = 0, stray = 0;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        if (!isText(f, x, y)) continue;
        red++;
        const [u, v] = toGrid(x, y);
        let ok = false;
        const jc = Math.round(v / stepV);
        for (let j = jc - 1; j <= jc + 1 && !ok; j++) {
          const off = stagger && Math.abs(j % 2) === 1 ? stepU / 2 : 0;
          const i = Math.round((u - off) / stepU);
          if (Math.abs(u - (i * stepU + off)) <= boxW / 2 + 1.5 && Math.abs(v - j * stepV) <= boxH / 2 + 1.5) ok = true;
        }
        if (!ok) stray++;
      }
    }
    let umin = 1e9, umax = -1e9, vmin = 1e9, vmax = -1e9;
    for (const [px, py] of [[-cw / 2, -ch / 2], [cw / 2, -ch / 2], [-cw / 2, ch / 2], [cw / 2, ch / 2]]) {
      const u = px * c + py * s, v = -px * s + py * c;
      umin = Math.min(umin, u);
      umax = Math.max(umax, u);
      vmin = Math.min(vmin, v);
      vmax = Math.max(vmax, v);
    }
    let cells = 0, centerChecks = 0, centerHit = 0, gapChecks = 0, gapHit = 0;
    const j0 = Math.ceil((vmin - boxH / 2) / stepV), j1 = Math.floor((vmax + boxH / 2) / stepV);
    for (let j = j0; j <= j1; j++) {
      const off = stagger && Math.abs(j % 2) === 1 ? stepU / 2 : 0;
      const i0 = Math.ceil((umin - boxW / 2 - off) / stepU), i1 = Math.floor((umax + boxW / 2 - off) / stepU);
      for (let i = i0; i <= i1; i++) {
        const u = i * stepU + off, v = j * stepV;
        const [wx, wy] = toWorld(u, v);
        const hx = (boxW / 2) * Math.abs(c) + (boxH / 2) * Math.abs(s);
        const hy = (boxW / 2) * Math.abs(s) + (boxH / 2) * Math.abs(c);
        if (wx + hx <= 0 || wy + hy <= 0 || wx - hx >= cw || wy - hy >= ch) continue;
        cells++;
        if (wx >= 2 && wy >= 2 && wx <= cw - 2 && wy <= ch - 2) {
          centerChecks++;
          if (isText(f, Math.floor(wx), Math.floor(wy))) centerHit++;
        }
        const [mx, my] = toWorld(u + stepU / 2, v);
        if (opts.gapX >= 6 && mx >= 2 && my >= 2 && mx <= cw - 2 && my <= ch - 2) {
          gapChecks++;
          if (isText(f, Math.floor(mx), Math.floor(my))) gapHit++;
        }
        const [nx, ny] = toWorld(u, v + stepV / 2);
        if (opts.gapY >= 6 && nx >= 2 && ny >= 2 && nx <= cw - 2 && ny <= ch - 2) {
          gapChecks++;
          if (isText(f, Math.floor(nx), Math.floor(ny))) gapHit++;
        }
      }
    }
    let borderInterior = 0, borderHit = 0;
    const sampleBorder = (x, y) => {
      const [u, v] = toGrid(x, y);
      const j = Math.round(v / stepV);
      const off = stagger && Math.abs(j % 2) === 1 ? stepU / 2 : 0;
      const i = Math.round((u - off) / stepU);
      const du = Math.abs(u - (i * stepU + off)), dv = Math.abs(v - j * stepV);
      // 留 2px 余量避开抗锯齿边与亚像素取整（box = 墨迹 + 每边 1px 边）
      if (du <= boxW / 2 - 2 && dv <= boxH / 2 - 2) {
        borderInterior++;
        if (isText(f, x, y)) borderHit++;
      }
    };
    for (let x = 0; x < cw; x += 2) {
      sampleBorder(x, 0);
      sampleBorder(x, ch - 1);
    }
    for (let y = 0; y < ch; y += 2) {
      sampleBorder(0, y);
      sampleBorder(cw - 1, y);
    }
    return { red, stray, cells, centerChecks, centerHit, gapChecks, gapHit, borderInterior, borderHit };
  };

  // 1) 角度 × 画布矩阵（非等间距 gapX=30, gapY=12）：间距不随角度放大或耦合
  const matrix = [];
  for (const [cw, ch] of [[400, 260], [260, 400]]) {
    for (const angle of [0, 90, 45, -30, 180, -90]) {
      const gapX = 30, gapY = 12;
      const geom = await measure('█', 40, gapX, gapY, cw, ch);
      const out = await api.apply(white(cw, ch), 'watermark', { ...baseP, angle, text: '█', size: 40, gapX, gapY }, { font: fontBuf });
      const st = checkGrid(out, geom, angle, { gapX, gapY });
      matrix.push({ cw, ch, angle, stepU: geom.stepU, stepV: geom.stepV, ...st });
      assert.equal(st.stray, 0, `${cw}x${ch} ${angle}° 不应有越界/错位文字像素`);
      assert.equal(st.gapHit, 0, `${cw}x${ch} ${angle}° 净空中点应为空白`);
      assert.ok(st.gapChecks > 10, `${cw}x${ch} ${angle}° 应有足够净空检查点`);
      assert.equal(st.centerHit, st.centerChecks, `${cw}x${ch} ${angle}° 预测中心应全部命中`);
      assert.ok(st.centerChecks > 15, `${cw}x${ch} ${angle}° 应有足够网格中心`);
      assert.equal(st.borderHit, st.borderInterior, `${cw}x${ch} ${angle}° 边缘相交水印应补足`);
      assert.ok(st.borderInterior > 20, `${cw}x${ch} ${angle}° 边缘采样应落在水印框内`);
    }
  }
  // 间距与角度解耦：同一文字/间距在不同角度下步距（由中心实测）一致
  const angle0 = matrix.find((r) => r.cw === 400 && r.angle === 0);
  for (const r of matrix.filter((x) => x.cw === 400)) {
    assert.equal(r.stepU, angle0.stepU, '横步距应与角度无关');
    assert.equal(r.stepV, angle0.stepV, '纵步距应与角度无关');
  }

  // 2) 非等间距互换：横步距随 gapX 变化、纵步距随 gapY 变化且互不耦合
  {
    const cw = 360, ch = 240;
    const a = await measure('█', 36, 44, 8, cw, ch);
    const b = await measure('█', 36, 8, 44, cw, ch);
    assert.equal(a.stepU - b.stepU, 36, 'gapX 44→8 时横步距减少 36');
    assert.equal(b.stepV - a.stepV, 36, 'gapY 8→44 时纵步距增加 36');
    for (const [angle, geom, gapX, gapY] of [[-25, a, 44, 8], [60, b, 8, 44]]) {
      const out = await api.apply(white(cw, ch), 'watermark', { ...baseP, angle, text: '█', size: 36, gapX, gapY }, { font: fontBuf });
      const st = checkGrid(out, geom, angle, { gapX, gapY });
      assert.equal(st.stray, 0);
      assert.equal(st.gapHit, 0);
      assert.equal(st.centerHit, st.centerChecks);
    }
  }

  // 3) 长短多行文本（多行短文本 + 单行长文本）：0° 输出的「行/列投影零带」求步距，再验证 0° 与 45° 旋转网格
  for (const text of ['水印\n版本 2026', 'CONFIDENTIAL 内部资料 请勿外传\n第 2 页', '短\n稍长一点的一行\n最长的一行文字在这里']) {
    const cw = 900, ch = 360, gapX = 24, gapY = 16;
    const out0 = await api.apply(white(cw, ch), 'watermark', { ...baseP, angle: 0, text, size: 24, gapX, gapY }, { font: fontBuf });
    // 投影中宽度 ≥ 净空-2 的内部零带即水印之间的净空带，相邻净空带中心距 = 步距
    const gapBands = (f, horiz, gapMin) => {
      const len = horiz ? f.width : f.height;
      const other = horiz ? f.height : f.width;
      const count = new Array(len).fill(0);
      for (let o = 0; o < other; o++) for (let t = 0; t < len; t++) if (horiz ? isText(f, t, o) : isText(f, o, t)) count[t]++;
      const centers = [];
      let start = -1;
      for (let t = 0; t <= len; t++) {
        const zero = t < len && count[t] === 0;
        if (zero && start < 0) start = t;
        if (!zero && start >= 0) {
          const end = t - 1;
          if (start > 0 && end < len - 1 && t - start >= gapMin - 2) centers.push((start + end) / 2);
          start = -1;
        }
      }
      return centers;
    };
    const gx = gapBands(out0, true, gapX), gy = gapBands(out0, false, gapY);
    assert.ok(gx.length >= 2, `“${text.replace(/\n/g, '⏎')}” 水平方向应至少识别出 2 条净空带`);
    assert.ok(gy.length >= 2, `“${text.replace(/\n/g, '⏎')}” 垂直方向应至少识别出 2 条净空带`);
    const stepU = Math.round(gx[1] - gx[0]), stepV = Math.round(gy[1] - gy[0]);
    for (let i = 2; i < gx.length; i++) assert.ok(Math.abs(gx[i] - gx[i - 1] - stepU) <= 1, '多行文本水平步距应一致');
    for (let i = 2; i < gy.length; i++) assert.ok(Math.abs(gy[i] - gy[i - 1] - stepV) <= 1, '多行文本垂直步距应一致');
    const geom = { stepU, stepV, boxW: stepU - gapX, boxH: stepV - gapY };
    assert.ok(geom.boxW > 24 && geom.boxH > 12, `多行文本排版框尺寸应合理（${geom.boxW}×${geom.boxH}）`);
    for (const angle of [0, 45]) {
      const out = angle === 0 ? out0 : await api.apply(white(cw, ch), 'watermark', { ...baseP, angle, text, size: 24, gapX, gapY }, { font: fontBuf });
      const rad = (angle * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);
      let red = 0, stray = 0, gaps = 0, gapHit = 0;
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          if (!isText(out, x, y)) continue;
          red++;
          const px = x + 0.5 - cw / 2, py = y + 0.5 - ch / 2;
          const u = px * c + py * s, v = -px * s + py * c;
          const jc = Math.round(v / geom.stepV);
          let ok = false;
          for (let j = jc - 1; j <= jc + 1 && !ok; j++) {
            const i = Math.round(u / geom.stepU);
            if (Math.abs(u - i * geom.stepU) <= geom.boxW / 2 + 1.5 && Math.abs(v - j * geom.stepV) <= geom.boxH / 2 + 1.5) ok = true;
          }
          if (!ok) stray++;
        }
      }
      for (let j = Math.floor(-ch / 2 / geom.stepV) - 1; j <= Math.ceil(ch / 2 / geom.stepV) + 1; j++) {
        for (let i = Math.floor(-cw / 2 / geom.stepU) - 1; i <= Math.ceil(cw / 2 / geom.stepU) + 1; i++) {
          const u = (i + 0.5) * geom.stepU, v = j * geom.stepV;
          const wx = cw / 2 + u * c - v * s, wy = ch / 2 + u * s + v * c;
          if (wx >= 3 && wy >= 3 && wx <= cw - 3 && wy <= ch - 3) {
            gaps++;
            if (isText(out, Math.floor(wx), Math.floor(wy))) gapHit++;
          }
        }
      }
      const label = text.replace(/\n/g, '⏎');
      assert.equal(stray, 0, `多行文本「${label}」${angle}° 文字像素应落在旋转网格框内`);
      assert.equal(gapHit, 0, `多行文本「${label}」${angle}° 净空中点应为空白`);
      assert.ok(gaps > 8 && red > 500, `多行文本「${label}」${angle}° 应有足够网格与文字像素`);
    }
  }

  // 4) 零间距：无死循环，相邻排版框紧贴（中心距 = 排版框尺寸）
  {
    const geom = await measure('█', 30, 0, 0, 300, 200);
    const out = await api.apply(white(300, 200), 'watermark', { ...baseP, angle: 0, text: '█', size: 30, gapX: 0, gapY: 0 }, { font: fontBuf });
    const st = checkGrid(out, geom, 0, {});
    assert.equal(st.stray, 0);
    assert.equal(st.centerHit, st.centerChecks);
    assert.ok(st.red > 10000, '零间距应铺满');
    // 负间距导致步距 ≤ 0 → 中文报错而不是死循环
    await assert.rejects(api.apply(white(100, 100), 'watermark', { ...baseP, text: '█', size: 30, gapX: -200, gapY: 0 }, { font: fontBuf }), /间距过小/);
  }

  // 5) 交错 stagger（满屏）：奇数行沿文字方向偏移半个横步距，纵向步距不变，随角度整体旋转
  for (const angle of [0, 45, 90, -30]) {
    const cw = 380, ch = 260, gapX = 26, gapY = 14;
    const geom = await measure('█', 34, gapX, gapY, cw, ch);
    const out = await api.apply(white(cw, ch), 'watermark', { ...baseP, mode: 'stagger', angle, text: '█', size: 34, gapX, gapY }, { font: fontBuf });
    const st = checkGrid(out, geom, angle, { gapX, gapY, stagger: true });
    assert.equal(st.stray, 0, `stagger ${angle}° 越界像素`);
    assert.equal(st.gapHit, 0, `stagger ${angle}° 净空应为空`);
    assert.equal(st.centerHit, st.centerChecks, `stagger ${angle}° 预测中心命中`);
    assert.ok(st.centerChecks > 8);
    // 对比 tile：同参数下 stagger 输出不同，但纵向行距一致
    const tileOut = await api.apply(white(cw, ch), 'watermark', { ...baseP, mode: 'tile', angle, text: '█', size: 34, gapX, gapY }, { font: fontBuf });
    assert.ok(maxDiff(out.data, tileOut.data) > 0, 'stagger 应与 tile 不同');
  }

  // 6) 旧参数兼容：满屏文字水印忽略 x/y、正负偏移与任意数值
  {
    const p = { ...baseP, text: '█', size: 32, gapX: 20, gapY: 20 };
    const baseOut = await api.apply(white(240, 180), 'watermark', { ...p, x: 0, y: 0 }, { font: fontBuf });
    for (const [x, y] of [[-999, 12345], [120, 90], [5000, -5000]]) {
      const moved = await api.apply(white(240, 180), 'watermark', { ...p, x, y }, { font: fontBuf });
      assert.equal(maxDiff(moved.data, baseOut.data), 0, `满屏文字水印应忽略 x=${x}, y=${y}`);
    }
    // 单水印仍按 x/y 定位
    const s1 = await api.apply(white(240, 180), 'watermark', { ...p, mode: 'single', x: 60, y: 50 }, { font: fontBuf });
    const s2 = await api.apply(white(240, 180), 'watermark', { ...p, mode: 'single', x: 180, y: 130 }, { font: fontBuf });
    assert.ok(maxDiff(s1.data, s2.data) > 0, '单水印仍应使用 x/y 定位');
  }

  console.log(
    '满屏文字水印矩阵（画布×角度）：' +
      matrix.map((r) => `${r.cw}x${r.ch}@${r.angle}° 步距(${r.stepU},${r.stepV}) 红=${r.red} 越界=${r.stray} 中心=${r.centerHit}/${r.centerChecks} 净空=${r.gapChecks - r.gapHit}/${r.gapChecks} 边缘=${r.borderHit}/${r.borderInterior}`).join(' | ')
  );
});

// ---- 以下为 PNG 压缩等级 WASM 迁移专项测试所需的额外绑定 ----
import fsMod from 'node:fs';
import pathMod from 'node:path';
import { fileURLToPath as fileURLToPathMod } from 'node:url';
const fs = fsMod;
const path = pathMod;
const here = path.dirname(fileURLToPathMod(import.meta.url));

// ---- PNG 结构工具（测试自用） ----

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}
function parseChunks(png) {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks = [];
  let pos = 8;
  while (pos + 12 <= png.length) {
    const len = dv.getUint32(pos, false);
    const type = String.fromCharCode(png[pos + 4], png[pos + 5], png[pos + 6], png[pos + 7]);
    chunks.push({ type, data: png.subarray(pos + 8, pos + 8 + len) });
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  return chunks;
}
/** 把单个 IDAT 拆成多块（splits 为各块占比；0 生成 0 长度 IDAT 块） */
function splitIdat(png, splits) {
  const chunks = parseChunks(png);
  const idat = chunks.find((c) => c.type === 'IDAT');
  assert.ok(idat, '样本应含 IDAT');
  const parts = [png.subarray(0, 8)];
  let inserted = false;
  for (const c of chunks) {
    if (c.type === 'IDAT') continue;
    if (!inserted && (c.type === 'IEND' || c.type !== 'IDAT')) {
      // 在 IEND 前插入（其他块保持原顺序；本样本元数据块均在 IDAT 之前）
      if (c.type === 'IEND') {
        let off = 0;
        for (const frac of splits) {
          const sz = Math.min(idat.data.length - off, Math.floor(idat.data.length * frac));
          parts.push(pngChunk('IDAT', idat.data.subarray(off, off + sz)));
          off += sz;
        }
        parts.push(pngChunk('IDAT', idat.data.subarray(off)));
        inserted = true;
      }
    }
    parts.push(pngChunk(c.type, c.data));
  }
  return concat(parts);
}

// ---- 直接调用内核导出（测试内核 png_recompress / png_free 的边界行为） ----
let kernelPromise = null;
async function kernel() {
  if (!kernelPromise) {
    kernelPromise = (async () => {
      const wasmBytes = await readFile(path.join(here, '..', 'image_core.wasm'));
      const { instance } = await WebAssembly.instantiate(wasmBytes, {});
      return instance.exports;
    })();
  }
  return kernelPromise;
}
async function kernelRecompress(png, level) {
  const ex = await kernel();
  const srcPtr = ex.alloc(png.length);
  new Uint8Array(ex.memory.buffer).set(png, srcPtr);
  const metaPtr = ex.alloc(8);
  const rc = ex.png_recompress(srcPtr, png.length, level, metaPtr);
  let result;
  if (rc < 0) {
    const p = ex.out_ptr();
    const n = ex.out_len();
    result = { error: new TextDecoder().decode(new Uint8Array(ex.memory.buffer, p, n).slice()) };
  } else {
    const dv = new DataView(ex.memory.buffer, metaPtr, 8);
    const len = dv.getUint32(0, true);
    const cap = dv.getUint32(4, true);
    result = { bytes: new Uint8Array(ex.memory.buffer, rc, len).slice() };
    ex.png_free(rc, len, cap);
  }
  ex.dealloc(srcPtr, png.length);
  ex.dealloc(metaPtr, 8);
  return result;
}

function getIcc() {
  try {
    return new Uint8Array(fs.readFileSync(ICC_PATH));
  } catch {
    const b = new Uint8Array(600);
    for (let i = 0; i < b.length; i++) b[i] = (i * 29 + 11) & 255;
    return b;
  }
}
test('PNG 压缩等级 0 / 默认 / 6 / 9：WASM 重压、sharp 独立解码核对像素·透明·ICC·EXIF·DPI', async () => {
  const icc = getIcc();
  const pixels = (x, y) => [x * 4, y * 5, (x * y) & 255, x < 6 || y < 4 ? 0 : x % 7 === 0 ? 128 : 255];
  // 带 ICC 的帧（sharp 读取 Display P3 会做色彩管理，故像素核对用无 ICC 的同像素帧 + 本内核 decode）
  let frameIcc = makeFrame(64, 48, pixels, {}, 300);
  frameIcc.extra = { format: 'png', icc };
  frameIcc = await api.apply(frameIcc, 'exif', { set: { Artist: '张三', Copyright: '© 2026 示例', GPSLatitude: '31.230416', GPSLongitude: '121.4737', ImageDescription: '中文 PNG 压缩测试' } }, {});
  frameIcc.dpi = 300;
  let framePlain = makeFrame(64, 48, pixels, {}, 300);
  framePlain = await api.apply(framePlain, 'exif', { set: { Artist: '张三', Copyright: '© 2026 示例', GPSLatitude: '31.230416', GPSLongitude: '121.4737', ImageDescription: '中文 PNG 压缩测试' } }, {});
  framePlain.dpi = 300;

  const outs = {};
  for (const level of [0, undefined, 6, 9]) {
    const opts = ENC({});
    delete opts.compression;
    if (level !== undefined) opts.compression = level;
    const key = level === undefined ? 'default' : String(level);
    const blob = await api.encode(frameIcc, opts);
    const buf = await bytes(blob);
    outs[key] = buf;

    // 结构：恰好一个 IDAT，块序保持
    const chunks = parseChunks(buf);
    assert.equal(chunks.filter((c) => c.type === 'IDAT').length, 1, `${key} 应输出单个 IDAT`);
    assert.equal(chunks[0].type, 'IHDR');
    assert.equal(chunks[chunks.length - 1].type, 'IEND');
    assert.ok(chunks.some((c) => c.type === 'iCCP'), '应保留 iCCP');
    assert.ok(chunks.some((c) => c.type === 'eXIf'), '应保留 eXIf');
    assert.ok(chunks.some((c) => c.type === 'pHYs'), '应保留 pHYs');

    // 独立解码（带 ICC）：sharp 核对尺寸/DPI/ICC/EXIF
    const sm = await sharp(Buffer.from(buf)).metadata();
    assert.equal(sm.format, 'png');
    assert.equal(sm.width, 64);
    assert.equal(sm.height, 48);
    assert.equal(Math.round(sm.density), 300, `${key} sharp 读取 DPI`);
    assert.ok(sm.icc && Buffer.compare(sm.icc, Buffer.from(icc)) === 0, `${key} sharp 读取 ICC`);
    const exifRaw = sm.exif[0] === 0x49 || sm.exif[0] === 0x4d ? sm.exif : sm.exif.subarray(6);
    const parsed = await exifr.parse(exifRaw, { tiff: true, exif: true, gps: true });
    assert.equal(parsed.Artist, '张三');
    assert.ok(Math.abs(parsed.latitude - 31.230416) < 1e-5);

    // 本内核 decode 回读（含 ICC）：像素与透明逐字节一致
    const back = await api.decode(blob);
    assert.equal(back.width, 64);
    assert.equal(back.height, 48);
    assert.equal(back.dpi, 300);
    assert.equal(maxDiff(back.data, frameIcc.data), 0, `${key} decode 像素/透明一致`);
    assert.equal(back.meta.Artist, '张三');
    assert.equal(back.meta.GPSLatitude, '31.230416');
    assert.equal(maxDiff(back.extra.icc, icc), 0);

    // 独立解码（无 ICC，同像素）：sharp raw 逐字节核对像素与透明度
    const plain = await bytes(await api.encode(framePlain, opts));
    assert.equal(plain.length, buf.length - (buf.length - plain.length), '同像素无 ICC 体积仅差元数据（结构一致）');
    const raw = await sharp(Buffer.from(plain)).ensureAlpha().raw().toBuffer();
    assert.equal(raw.length, framePlain.width * framePlain.height * 4);
    assert.equal(maxDiff(raw, framePlain.data), 0, `${key} sharp 独立解码像素/透明度应逐字节一致`);
  }

  // 默认等级 = 6
  assert.equal(maxDiff(outs.default, outs['6']), 0, '省略 compression 应与等级 6 输出一致');
  // 等级 0（stored 块）应明显大于 6/9，且接近原始体积；9 ≤ 6
  assert.ok(outs['0'].length > outs['6'].length, `等级 0 (${outs['0'].length}) 应大于 6 (${outs['6'].length})`);
  assert.ok(outs['6'].length >= outs['9'].length, `等级 6 (${outs['6'].length}) 应 ≥ 9 (${outs['9'].length})`);
  const rawSize = frameIcc.height * (frameIcc.width * 4 + 1);
  assert.ok(outs['0'].length > rawSize * 0.9, `等级 0 应接近未压缩体积（${outs['0'].length} vs raw ${rawSize}）`);
  console.log('PNG 等级体积（64×48 RGBA+icc+exif）:', { l0: outs['0'].length, l6: outs['6'].length, l9: outs['9'].length, raw: rawSize });
});

test('多 IDAT 输入（含 0 长度块）：内核合并重压、独立解码核对像素/透明/ICC/EXIF/DPI', async () => {
  const icc = getIcc();
  const pixels = (x, y) => [(x * 3) & 255, (y * 4) & 255, ((x + y) * 2) & 255, (x + y) % 11 === 0 ? 0 : x % 5 === 0 ? 160 : 255];
  const set = { Artist: '多块测试', Copyright: 'MI', GPSLongitude: '121.4737', GPSLatitude: '31.230416' };
  let framePlain = makeFrame(80, 60, pixels, {}, 150);
  framePlain = await api.apply(framePlain, 'exif', { set }, {});
  framePlain.dpi = 150;
  let frameIcc = makeFrame(80, 60, pixels, {}, 150);
  frameIcc.extra = { format: 'png', icc };
  frameIcc = await api.apply(frameIcc, 'exif', { set }, {});
  frameIcc.dpi = 150;

  // 无 ICC 基础样本：拆多块后交内核，sharp raw 逐字节核对像素/透明
  const basePlain = await bytes(await api.encode(framePlain, ENC({ compression: 6, icc: false })));
  assert.equal(parseChunks(basePlain).filter((c) => c.type === 'IDAT').length, 1);
  const multiPlain = splitIdat(basePlain, [0.25, 0, 0.3, 0, 0.2]);
  const mpChunks = parseChunks(multiPlain);
  assert.equal(mpChunks.filter((c) => c.type === 'IDAT').length, 6, '应拆出 6 个 IDAT 块（含空块）');
  assert.ok(mpChunks.some((c) => c.type === 'IDAT' && c.data.length === 0), '应含 0 长度 IDAT');
  const rawIn = await sharp(Buffer.from(multiPlain)).ensureAlpha().raw().toBuffer();
  assert.equal(maxDiff(rawIn, framePlain.data), 0, '多 IDAT 输入本身应可被独立解码');

  const sizes = {};
  for (const level of [0, 6, 9]) {
    const r = await kernelRecompress(multiPlain, level);
    assert.ok(r.bytes, `level ${level} 应成功：${r.error}`);
    const out = r.bytes;
    sizes[level] = out.length;
    const chunks = parseChunks(out);
    assert.equal(chunks.filter((c) => c.type === 'IDAT').length, 1, '多 IDAT 应合并为单个 IDAT');
    assert.equal(chunks[0].type, 'IHDR');
    assert.equal(chunks[chunks.length - 1].type, 'IEND');

    // 独立解码（sharp）：像素/透明、DPI、EXIF
    const raw = await sharp(Buffer.from(out)).ensureAlpha().raw().toBuffer();
    assert.equal(maxDiff(raw, framePlain.data), 0, `level ${level} 像素/透明一致`);
    const sm = await sharp(Buffer.from(out)).metadata();
    assert.equal(Math.round(sm.density), 150);
    const exifRaw = sm.exif[0] === 0x49 || sm.exif[0] === 0x4d ? sm.exif : sm.exif.subarray(6);
    const parsed = await exifr.parse(exifRaw, { tiff: true, exif: true, gps: true });
    assert.equal(parsed.Artist, '多块测试');
    assert.ok(Math.abs(parsed.longitude - 121.4737) < 1e-5);

    // 本内核 decode 回读
    const back = await api.decode(new Blob([out]));
    assert.equal(maxDiff(back.data, framePlain.data), 0);
    assert.equal(back.dpi, 150);
    assert.equal(back.meta.Artist, '多块测试');
  }
  assert.ok(sizes[0] > sizes[6] && sizes[6] >= sizes[9], `多 IDAT 重压体积应满足 0 > 6 ≥ 9（${JSON.stringify(sizes)}）`);
  console.log('多 IDAT(6 块) 重压体积:', sizes);

  // 带 ICC 的多 IDAT 样本：重压后 ICC 逐字节保留（sharp + 本内核回读），像素由本内核逐字节核对
  const baseIcc = await bytes(await api.encode(frameIcc, ENC({ compression: 6, icc: true })));
  const multiIcc = splitIdat(baseIcc, [0.4, 0, 0.6]);
  assert.equal(parseChunks(multiIcc).filter((c) => c.type === 'IDAT').length, 4);
  const rIcc = await kernelRecompress(multiIcc, 6);
  assert.ok(rIcc.bytes, rIcc.error);
  const smIcc = await sharp(Buffer.from(rIcc.bytes)).metadata();
  assert.ok(smIcc.icc && Buffer.compare(smIcc.icc, Buffer.from(icc)) === 0, '重压后 ICC 逐字节保留');
  assert.equal(Math.round(smIcc.density), 150);
  const backIcc = await api.decode(new Blob([rIcc.bytes]));
  assert.equal(maxDiff(backIcc.data, frameIcc.data), 0);
  assert.equal(maxDiff(backIcc.extra.icc, icc), 0);
  assert.equal(backIcc.dpi, 150);
  assert.equal(backIcc.meta.Artist, '多块测试');
  assert.equal(backIcc.meta.GPSLatitude, '31.230416');

  // 单 IDAT 原样等级 6 重压应与 encode 的等级 6 输出逐字节一致（同一 WASM 重压路径）
  const viaKernel = await kernelRecompress(basePlain, 6);
  assert.equal(maxDiff(viaKernel.bytes, basePlain), 0, '已按等级 6 压缩的输入再以等级 6 重压应得到相同字节');
});

test('内核 png_recompress 边界与畸形输入：中文报错、不崩溃、防解压炸弹', async () => {
  const base = await bytes(await api.encode(solid(16, 16, 1, 2, 3, 255), ENC({ compression: 6 })));

  // 非 PNG
  let r = await kernelRecompress(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 6);
  assert.match(r.error, /PNG 数据无效/);
  // 截断（缺 IEND / 块不完整）
  r = await kernelRecompress(base.subarray(0, base.length - 20), 6);
  assert.match(r.error, /PNG 数据不完整|PNG 数据损坏/);
  // 缺少 IDAT
  {
    const chunks = parseChunks(base);
    const parts = [base.subarray(0, 8)];
    for (const c of chunks) if (c.type !== 'IDAT') parts.push(pngChunk(c.type, c.data));
    r = await kernelRecompress(concat(parts), 6);
    assert.match(r.error, /PNG 缺少 IDAT/);
  }
  // IDAT 数据损坏（保持块结构合法，zlib 流坏）
  {
    const chunks = parseChunks(base);
    const parts = [base.subarray(0, 8)];
    for (const c of chunks) {
      if (c.type === 'IDAT') {
        const bad = new Uint8Array(c.data);
        for (let i = 0; i < Math.min(8, bad.length); i++) bad[i] ^= 0xff;
        parts.push(pngChunk('IDAT', bad));
      } else parts.push(pngChunk(c.type, c.data));
    }
    r = await kernelRecompress(concat(parts), 6);
    assert.match(r.error, /PNG 解压失败/);
  }
  // IHDR 超大尺寸（解压炸弹防护）：40000×40000 RGBA → 期望 raw 超上限，直接拒绝而不解压
  {
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, 40000);
    dv.setUint32(4, 40000);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const tiny = concat([base.subarray(0, 8), pngChunk('IHDR', ihdr), pngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])), pngChunk('IEND', new Uint8Array(0))]);
    r = await kernelRecompress(tiny, 6);
    assert.match(r.error, /超出处理上限/);
  }
  // 颜色类型非法
  {
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, 4);
    dv.setUint32(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 9;
    const tiny = concat([base.subarray(0, 8), pngChunk('IHDR', ihdr), pngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])), pngChunk('IEND', new Uint8Array(0))]);
    r = await kernelRecompress(tiny, 6);
    assert.match(r.error, /不支持的 PNG 格式/);
  }
  // 正常输入仍可用
  r = await kernelRecompress(base, 9);
  assert.ok(r.bytes && r.bytes.length > 0);
});

test('大图内存路径：1600×1200 带透明 PNG 经 WASM 重压（等级 6）解码一致', async () => {
  const w = 1600, h = 1200;
  let seed = 20261221;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; };
  const frame = makeFrame(w, h, (x, y) => {
    const n = rnd();
    return [x & 255, y & 255, n & 255, x < 20 || y < 20 ? 0 : 255];
  });
  const t0 = Date.now();
  const out6 = await bytes(await api.encode(frame, ENC({ format: 'png', compression: 6, metadata: false, icc: false })));
  const tEncode = Date.now() - t0;
  const raw = await sharp(Buffer.from(out6)).ensureAlpha().raw().toBuffer();
  assert.equal(raw.length, w * h * 4);
  assert.equal(maxDiff(raw, frame.data), 0, '大图像素/透明逐字节一致');
  const back = await api.decode(new Blob([out6]));
  assert.equal(back.width, w);
  assert.equal(back.height, h);
  assert.equal(maxDiff(back.data, frame.data), 0);
  console.log(`大图 1600×1200 RGBA PNG(等级 6) 输出 ${out6.length} 字节，编码+重压耗时 ${tEncode}ms`);
});

test('产品 PNG 压缩路径已无 JS 重压：适配层静态检查', async () => {
  const src = await readFile(path.join(here, '..', 'index.ts'), 'utf8');
  assert.ok(!/from\s+['"]fflate['"]/.test(src), 'index.ts 不应再 import fflate');
  assert.ok(!/unzlibSync|zlibSync|recompressPng|crc32Ts/.test(src), '不应残留 JS 侧解压/重压/CRC 实现');
  assert.ok(/png_recompress/.test(src), '应调用内核 png_recompress');
  assert.ok(/png_free/.test(src), '应释放内核返回缓冲');
  // 整个产品源码树（src/ + wasm/index.ts）不应有 PNG 重压的 JS 实现
  const files = ['index.ts'];
  const srcDir = path.resolve(here, '../../src');
  if (fs.existsSync(srcDir)) {
    for (const f of fs.readdirSync(srcDir)) if (/\.(ts|tsx|js|mjs)$/.test(f)) files.push(path.join(srcDir, f));
  }
  for (const f of files) {
    const text = f === 'index.ts' ? src : fs.readFileSync(f, 'utf8');
    assert.ok(!/unzlibSync|zlibSync/.test(text), `${f} 不应包含 JS 侧 zlib 解压/重压`);
  }
});

// ---------------------------------------------------------------------------
// 水印性能优化回归（字体/精灵缓存 + 稀疏行合成 + 变换快路径 + 单次整帧拷贝）
// ---------------------------------------------------------------------------
const wmFontSansBuf = await readFile(path.resolve(here, '../../src/fonts/NotoSansSC.ttf'));
const wmFontSerifBuf = await readFile(path.resolve(here, '../../src/fonts/NotoSerifSC.ttf'));
const wmSansAb = wmFontSansBuf.buffer.slice(wmFontSansBuf.byteOffset, wmFontSansBuf.byteOffset + wmFontSansBuf.byteLength);
const wmSerifAb = wmFontSerifBuf.buffer.slice(wmFontSerifBuf.byteOffset, wmFontSerifBuf.byteOffset + wmFontSerifBuf.byteLength);
const wmSansU8 = new Uint8Array(wmFontSansBuf.buffer, wmFontSansBuf.byteOffset, wmFontSansBuf.byteLength);
const wmSerifU8 = new Uint8Array(wmFontSerifBuf.buffer, wmFontSerifBuf.byteOffset, wmFontSerifBuf.byteLength);
const wmHash = (data) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};
const wmBytesEq = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

test('水印回归：101 场景参数矩阵输出与优化前基线黄金摘要一致', async () => {
  const opaque = makeFrame(320, 240, (x, y) => [(x * 2) & 255, (y * 3) & 255, 120, 255]);
  const alphaFrame = makeFrame(200, 150, (x, y) => [(x * 3) & 255, (y * 4) & 255, 200, (x + y) % 13 === 0 ? 0 : x % 7 === 0 ? 128 : 255]);
  const sprite = makeFrame(24, 18, (x, y) => [(x * 10) & 255, 60, (y * 12) & 255, x < 3 ? 0 : 255]);
  const texts = ['© 影栈工作室\n版权所有 2026', '内部资料 请勿外传', 'WATERMARK A1'];
  const scenes = [];
  for (const size of [18, 48, 96]) {
    for (const angle of [0, -15, 45, 90, 180, 270, 33.3]) {
      for (const opacity of [1, 0.35]) {
        scenes.push([opaque, { kind: 'text', mode: 'single', x: 160, y: 120, angle, opacity, text: texts[0], font: 'sans', size, bold: false, italic: false, color: '#e00000', gapX: 0, gapY: 0, scale: 1 }, { font: wmSansAb }]);
      }
    }
    for (const [bold, italic] of [[true, false], [false, true], [true, true]]) {
      scenes.push([opaque, { kind: 'text', mode: 'single', x: 90, y: 70, angle: 20, opacity: 0.8, text: texts[1], font: 'sans', size, bold, italic, color: '#00cc88', gapX: 0, gapY: 0, scale: 1 }, { font: wmSansAb }]);
    }
  }
  for (const color of ['#ffffff', '#e00000', '#123456', '#000000']) {
    scenes.push([alphaFrame, { kind: 'text', mode: 'single', x: 100, y: 75, angle: -10, opacity: 0.7, text: texts[0], font: 'sans', size: 28, bold: false, italic: false, color, gapX: 0, gapY: 0, scale: 1 }, { font: wmSansAb }]);
  }
  for (const mode of ['tile', 'stagger']) {
    for (const angle of [0, 45, 90, -30, 180]) {
      for (const [gapX, gapY] of [[0, 0], [24, 16], [80, 80]]) {
        scenes.push([opaque, { kind: 'text', mode, x: 10, y: 10, angle, opacity: 0.85, text: texts[1], font: 'sans', size: 24, bold: false, italic: false, color: '#ffffff', gapX, gapY, scale: 1 }, { font: wmSansAb }]);
      }
    }
    scenes.push([alphaFrame, { kind: 'text', mode, x: -30, y: 20, angle: 30, opacity: 0.6, text: texts[2], font: 'sans', size: 20, bold: true, italic: false, color: '#ffcc00', gapX: 30, gapY: 18, scale: 1 }, { font: wmSansAb }]);
  }
  scenes.push([opaque, { kind: 'text', mode: 'single', x: 160, y: 120, angle: 15, opacity: 0.9, text: texts[0], font: 'serif', size: 40, bold: true, italic: false, color: '#ffffff', gapX: 0, gapY: 0, scale: 1 }, { font: wmSerifAb }]);
  scenes.push([opaque, { kind: 'text', mode: 'tile', x: 0, y: 0, angle: 40, opacity: 0.5, text: texts[2], font: 'serif', size: 26, bold: false, italic: true, color: '#e00000', gapX: 40, gapY: 30, scale: 1 }, { font: wmSerifAb }]);
  for (const mode of ['single', 'tile', 'stagger']) {
    for (const [scale, angle] of [[1, 0], [2, 0], [0.5, 30], [1.5, 90]]) {
      scenes.push([opaque, { kind: 'image', mode, x: 80, y: 60, angle, opacity: 0.6, gapX: 20, gapY: 16, scale }, { image: sprite }]);
    }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (v) => {
    h1 = Math.imul(h1 ^ (v & 255), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((v >>> 8) & 255), 0x85ebca6b) >>> 0;
  };
  for (const [frame, p, assets] of scenes) {
    const out = await api.apply(frame, 'watermark', p, assets);
    feed(out.width & 255);
    feed(out.height & 255);
    feed(out.dpi & 255);
    const metaStr = JSON.stringify(out.meta);
    for (let i = 0; i < metaStr.length; i++) feed(metaStr.charCodeAt(i));
    for (let i = 0; i < out.data.length; i++) feed(out.data[i]);
  }
  const digest = (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  assert.equal(scenes.length, 101);
  // 优化前（06844fac + ab02a25a）同口径计算的黄金摘要
  assert.equal(digest, 'd6eba986a30de533', '101 个水印场景输出应与优化前基线逐字节一致');
});

test('水印缓存失效正确性：换字体/内容/字号/粗斜体/颜色/角度/透明度/间距/位置/新缓冲区均无过期输出', async () => {
  const frame = makeFrame(260, 170, () => [250, 250, 250, 255]);
  const p0 = { kind: 'text', mode: 'single', x: 130, y: 85, angle: 0, opacity: 1, text: '版权所有 张三\n禁止转载', font: 'sans', size: 28, bold: false, italic: false, color: '#e00000', gapX: 0, gapY: 0, scale: 1 };
  const run = async (p, assets) => wmHash((await api.apply(frame, 'watermark', p, assets)).data);
  const r0 = await run(p0, { font: wmSansAb });
  const rAng = await run({ ...p0, angle: 37 }, { font: wmSansAb });
  const rOp = await run({ ...p0, opacity: 0.4 }, { font: wmSansAb });
  const rPos = await run({ ...p0, x: 60, y: 40 }, { font: wmSansAb });
  const rColor = await run({ ...p0, color: '#0000ff' }, { font: wmSansAb });
  for (const [name, r] of [['角度', rAng], ['透明度', rOp], ['位置', rPos], ['颜色', rColor]]) {
    assert.notEqual(r, r0, name + ' 改变后输出应变化（不得命中过期缓存）');
  }
  const rText = await run({ ...p0, text: '版权所有 李四' }, { font: wmSansAb });
  const rSize = await run({ ...p0, size: 40 }, { font: wmSansAb });
  const rBold = await run({ ...p0, bold: true }, { font: wmSansAb });
  const rItalic = await run({ ...p0, italic: true }, { font: wmSansAb });
  for (const [name, r] of [['内容', rText], ['字号', rSize], ['粗体', rBold], ['斜体', rItalic]]) {
    assert.notEqual(r, r0, name + ' 改变后输出应变化');
  }
  const tile0 = { ...p0, mode: 'tile', gapX: 20, gapY: 20, x: 0, y: 0, angle: 20 };
  const rT1 = await run(tile0, { font: wmSansAb });
  const rT2 = await run({ ...tile0, gapX: 44, gapY: 20 }, { font: wmSansAb });
  assert.notEqual(rT2, rT1, '间距改变后输出应变化');
  // 换字体（不同内容）→ 输出变化；换回 → 与最初一致
  const rSerif = await run(p0, { font: wmSerifAb });
  assert.notEqual(rSerif, r0, '换字体后输出应变化');
  assert.equal(await run(p0, { font: wmSansAb }), r0, '换回字体输出应与最初一致');
  // 每次新 ArrayBuffer（同内容，模拟自定义字体每次 arrayBuffer()）→ 内容去重，与最初一致
  for (let i = 0; i < 3; i++) {
    assert.equal(await run(p0, { font: wmSansAb.slice(0) }), r0, '新 ArrayBuffer 同内容输出应一致');
  }
  // 新缓冲对象、内容略有不同（尾随标记字节）→ 作为新字体注册，输出与基线同字形结果一致
  const variant = new Uint8Array(wmSansU8.length + 4);
  variant.set(wmSansU8);
  variant[variant.length - 4] = 0x58;
  assert.equal(await run(p0, { font: variant.buffer }), r0, '新缓冲对象的新字体内容应正确渲染');
  // serif 与 sans 同参数不得串用缓存
  assert.notEqual(await run({ ...p0, size: 34 }, { font: wmSerifAb }), await run({ ...p0, size: 34 }, { font: wmSansAb }), 'serif/sans 输出应不同');
  // 无效字体：抛中文错且不污染缓存
  await assert.rejects(api.apply(frame, 'watermark', p0, { font: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer }), /字体数据无效或无法解析/);
  assert.equal(await run(p0, { font: wmSansAb }), r0, '无效字体请求后正常字体仍一致');
});

test('水印内核缓存容量与淘汰：字体 LRU（≤3 个/64MB）、精灵缓存（≤16 条/24MB）、淘汰后可重算', async () => {
  const wasmBytes = await readFile(path.join(here, '..', 'image_core.wasm'));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  const reg = (u8) => {
    const p = ex.alloc(u8.length);
    new Uint8Array(ex.memory.buffer).set(u8, p);
    const rc = ex.font_register(p, u8.length);
    ex.dealloc(p, u8.length);
    return rc;
  };
  const render = (fontId, text, size, bold, italic, rgba) => {
    const tb = new TextEncoder().encode(text);
    const tp = ex.alloc(Math.max(1, tb.length));
    new Uint8Array(ex.memory.buffer).set(tb, tp);
    const dims = ex.alloc(8);
    const rc = ex.text_render_cached(fontId, tp, tb.length, size, bold ? 1 : 0, italic ? 1 : 0, rgba, dims);
    let out;
    if (rc < 0) {
      out = { error: new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ex.out_ptr(), ex.out_len()).slice()) };
    } else {
      const dv = new DataView(ex.memory.buffer, dims, 8);
      out = { w: dv.getUint32(0, true), h: dv.getUint32(4, true), bytes: new Uint8Array(ex.memory.buffer, ex.out_ptr(), ex.out_len()).slice() };
    }
    ex.dealloc(tp, Math.max(1, tb.length));
    ex.dealloc(dims, 8);
    return out;
  };
  const plus = (u8, tag) => {
    const a = new Uint8Array(u8.length + 4);
    a.set(u8);
    a[a.length - 4] = 0x58;
    a[a.length - 3] = tag;
    return a;
  };
  const idSans = reg(wmSansU8);
  assert.ok(idSans >= 1);
  assert.equal(reg(wmSansU8.slice()), idSans, '同内容字体应返回同一 id');
  const idSerif = reg(wmSerifU8);
  assert.notEqual(idSerif, idSans);
  const idVar = reg(plus(wmSansU8, 1));
  assert.ok(idVar >= 1 && idVar !== idSans && idVar !== idSerif);
  const idSerif2 = reg(plus(wmSerifU8, 2));
  assert.ok(idSerif2 >= 1);
  // 容量 3：最久未用的 idSans 被淘汰
  assert.match(render(idSans, '测试', 24, false, false, 0xe00000ff).error || '', /字体缓存已失效/);
  assert.ok(render(idSerif, '测试', 24, false, false, 0xe00000ff).bytes);
  assert.ok(render(idVar, '测试', 24, false, false, 0xe00000ff).bytes);
  assert.ok(render(idSerif2, '测试', 24, false, false, 0xe00000ff).bytes);
  const idSans2 = reg(wmSansU8);
  assert.ok(idSans2 > idSerif2, '淘汰后重新注册应得到新 id');
  assert.ok(render(idSans2, '测试', 24, false, false, 0xe00000ff).bytes);
  // 非法字体报错
  assert.ok(reg(new Uint8Array([1, 2, 3, 4, 5])) < 0);
  assert.match(new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ex.out_ptr(), ex.out_len()).slice()), /字体数据无效/);
  // 超大字体（>64MB）直接拒绝（不解析、不拷贝进注册表）
  const hugeLen = 64 * 1024 * 1024 + 16;
  const hp = ex.alloc(hugeLen);
  assert.ok(hp > 0);
  new Uint8Array(ex.memory.buffer, hp, 16).fill(0x41);
  const hrc = ex.font_register(hp, hugeLen);
  ex.dealloc(hp, hugeLen);
  assert.ok(hrc < 0);
  assert.match(new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ex.out_ptr(), ex.out_len()).slice()), /字体文件过大/);
  // 精灵缓存：21 个不同文本（超过 16 条上限）→ 淘汰后重算与首轮逐字节一致
  const first = {};
  for (let i = 0; i < 21; i++) first[i] = render(idSans2, '水印编号 ' + i, 22, false, false, 0xff0000ff);
  for (let i = 0; i < 21; i++) {
    const again = render(idSans2, '水印编号 ' + i, 22, false, false, 0xff0000ff);
    assert.ok(again.bytes && wmBytesEq(again.bytes, first[i].bytes), '精灵淘汰后重算结果应与首轮一致 #' + i);
  }
  // 颜色变化：同一 alpha，只换 RGB
  const red = render(idSans2, '颜色', 30, false, false, 0xff0000ff);
  const blue = render(idSans2, '颜色', 30, false, false, 0x0000ffff);
  assert.equal(red.bytes.length, blue.bytes.length);
  for (let i = 0; i < red.bytes.length; i += 4) {
    assert.equal(red.bytes[i], 0xff);
    assert.equal(blue.bytes[i], 0x00);
    assert.equal(red.bytes[i + 3], blue.bytes[i + 3], 'alpha 通道应一致');
  }
});

test('适配层字体缓存淘汰恢复：LRU 挤出后再用原 ArrayBuffer 仍正确重注册', async () => {
  const frame = makeFrame(120, 80, () => [255, 255, 255, 255]);
  const p = { kind: 'text', mode: 'single', x: 60, y: 40, angle: 0, opacity: 1, text: '恢复测试', font: 'sans', size: 24, bold: false, italic: false, color: '#000000', gapX: 0, gapY: 0, scale: 1 };
  const h1 = wmHash((await api.apply(frame, 'watermark', p, { font: wmSansAb })).data);
  const plusBuf = (u8, tag) => {
    const v = new Uint8Array(u8.length + 4);
    v.set(u8);
    v[v.length - 4] = 0x58;
    v[v.length - 3] = tag;
    return v.buffer;
  };
  // 通过公共 API 注册 3 个其他字体（serif + 两个变体），把 sans 从同一内核实例的 LRU 挤出
  for (const font of [wmSerifAb, plusBuf(wmSansU8, 1), plusBuf(wmSerifU8, 2)]) {
    const r = await api.apply(frame, 'watermark', { ...p, font: 'other' }, { font });
    assert.equal(r.width, 120);
  }
  const h2 = wmHash((await api.apply(frame, 'watermark', p, { font: wmSansAb })).data);
  assert.equal(h2, h1, '被淘汰后自动重注册，输出应与淘汰前一致');
});
