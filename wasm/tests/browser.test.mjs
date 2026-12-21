// 浏览器端真实链路测试：Vite 生产构建 → 静态服务（COOP/COEP 与线上一致）→ Playwright Chromium
// → 页面内 ES module Worker import wasm/index.ts → 真实 WASM 编解码/文字排版/EXIF/ICC。
// 运行：node wasm/tests/browser.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const sharp = (await import('sharp')).default;
const exifr = (await import('exifr')).default;

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');
const outDir = path.join(here, '.dist');
const ICC_PATH = '/System/Library/ColorSync/Profiles/Display P3.icc';

function startServer(rootDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
    '.ttf': 'font/ttf',
    '.png': 'image/png',
    '.css': 'text/css',
  };
  const aliases = {
    '/fonts/NotoSansSC.ttf': path.join(projectRoot, 'src/fonts/NotoSansSC.ttf'),
    '/icc/profile.icc': ICC_PATH,
  };
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const headers = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      };
      if (u.pathname === '/favicon.ico') {
        res.writeHead(204, headers);
        res.end();
        return;
      }
      let file;
      if (aliases[u.pathname]) {
        file = aliases[u.pathname];
      } else {
        const rel = u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname);
        const norm = path.normalize(path.join(rootDir, rel));
        if (!norm.startsWith(rootDir + path.sep) && norm !== path.join(rootDir, 'index.html')) {
          res.writeHead(403, headers);
          res.end('forbidden');
          return;
        }
        file = norm;
      }
      try {
        const data = await fsp.readFile(file);
        res.writeHead(200, { ...headers, 'Content-Type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404, headers);
        res.end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function withBrowser(fn) {
  const { server, port } = await startServer(outDir);
  const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push('console: ' + m.text());
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__test, null, { timeout: 15000 });
    await fn(page, errors);
    assert.deepEqual(errors, [], '页面/Worker 不应有 console.error 或未捕获异常');
  } finally {
    await browser.close();
    server.close();
  }
}

test('浏览器真实 Worker 全链路（Vite 生产构建 + Chromium）', { timeout: 180000 }, async () => {
  // 生产构建：验证 new URL('./image_core.wasm', import.meta.url) 与 @jsquash wasm 资源被打包
  await build({
    configFile: false,
    root: path.join(here, 'harness'),
    base: './',
    logLevel: 'error',
    build: { outDir, emptyOutDir: true, target: 'es2022' },
    worker: { format: 'es' },
  });
  const assets = await fsp.readdir(path.join(outDir, 'assets'));
  assert.ok(assets.some((f) => f.endsWith('.wasm')), '构建产物应包含 wasm 资源：' + assets.join(','));

  try {
    await withBrowser(async (page, errors) => {
      // 1) 运行环境：真实 Worker，无 DOM
      const env = await page.evaluate(() => window.__test.env());
      assert.equal(env.isWorker, true, '应在 module Worker 中运行');
      assert.equal(env.hasWindow, false);
      assert.equal(env.hasDocument, false);
      assert.equal(env.hasOffscreenCanvas, true);

      // 2) 五种格式：Worker 内编码 → 浏览器 createImageBitmap 解码 + Worker 内 decode 回读
      const rt = await page.evaluate(async () => {
        const t = window.__test;
        const base = await t.makeFrame('gradient', 64, 48);
        const alphaBase = await t.makeFrame('alpha', 64, 48);
        const out = { base, alphaBase };
        out.formats = {};
        for (const fmt of ['png', 'jpeg', 'webp', 'avif', 'bmp']) {
          const enc = await t.encode(base.fid, {
            format: fmt,
            quality: 85,
            compression: 6,
            lossless: fmt === 'webp',
            fill: '#ffffff',
            metadata: true,
            icc: false,
          });
          const bmp = await t.decodeBitmap(enc.b64, enc.type);
          const dec = await t.decodeB64(enc.b64, enc.type);
          out.formats[fmt] = {
            size: enc.size,
            type: enc.type,
            bmp,
            w: dec.width,
            h: dec.height,
            hash: dec.hash,
            p: await t.pixel(dec.fid, 5, 7),
          };
        }
        // PNG 压缩等级（WASM 内重压）：0 等级明显大于 9 等级，Chromium 可解码
        const p0 = await t.encode(base.fid, { format: 'png', quality: 80, compression: 0, lossless: false, fill: '#ffffff', metadata: true, icc: false });
        const p9 = await t.encode(base.fid, { format: 'png', quality: 80, compression: 9, lossless: false, fill: '#ffffff', metadata: true, icc: false });
        const p9bmp = await t.decodeBitmap(p9.b64, p9.type);
        const p9dec = await t.decodeB64(p9.b64, p9.type);
        out.pngLevels = { l0: p0.size, l9: p9.size, l6: null, bmp: p9bmp, hash: p9dec.hash };
        // 带透明通道：PNG / WebP / AVIF
        out.alphaFormats = {};
        for (const fmt of ['png', 'webp', 'avif']) {
          const enc = await t.encode(alphaBase.fid, {
            format: fmt,
            quality: 90,
            compression: 6,
            lossless: fmt === 'webp',
            fill: '#ffffff',
            metadata: false,
            icc: false,
          });
          const bmp = await t.decodeBitmap(enc.b64, enc.type);
          const dec = await t.decodeB64(enc.b64, enc.type);
          out.alphaFormats[fmt] = {
            bmp,
            hash: dec.hash,
            p00: await t.pixel(dec.fid, 0, 0),
            p1010: await t.pixel(dec.fid, 10, 10),
            p1200: await t.pixel(dec.fid, 12, 20),
          };
        }
        return out;
      });
      for (const fmt of ['png', 'jpeg', 'webp', 'avif', 'bmp']) {
        const r = rt.formats[fmt];
        assert.equal(r.bmp.width, 64, fmt + ' 浏览器解码宽');
        assert.equal(r.bmp.height, 48, fmt + ' 浏览器解码高');
        assert.equal(r.w, 64);
        assert.equal(r.h, 48);
      }
      assert.equal(rt.formats.png.hash, rt.base.hash, 'PNG 无损应逐像素一致');
      assert.ok(rt.pngLevels.l0 > rt.pngLevels.l9, `PNG 等级 0 (${rt.pngLevels.l0}) 应明显大于等级 9 (${rt.pngLevels.l9})`);
      assert.equal(rt.pngLevels.bmp.width, 64, 'PNG 等级 9 应可被 Chromium 解码');
      assert.equal(rt.pngLevels.hash, rt.base.hash, 'PNG 等级 9 重压后像素应逐字节一致');
      assert.equal(rt.formats.webp.hash, rt.base.hash, 'WebP 无损应逐像素一致');
      assert.equal(rt.formats.bmp.hash, rt.base.hash, 'BMP 应逐像素一致');
      assert.equal(rt.formats.bmp.type, 'image/bmp');
      // 采样点 (5,7): r=x*255/63≈20, g=y*255/47≈38, b=128
      const jp = rt.formats.jpeg.p;
      assert.ok(Math.abs(jp[0] - 20) < 20 && Math.abs(jp[1] - 38) < 20 && Math.abs(jp[2] - 128) < 20, 'JPEG 采样点 ' + jp);
      const ap = rt.formats.avif.p;
      assert.ok(Math.abs(ap[0] - 20) < 30 && Math.abs(ap[1] - 38) < 30 && Math.abs(ap[2] - 128) < 30, 'AVIF 采样点 ' + ap);
      for (const fmt of ['png', 'webp', 'avif']) {
        const a = rt.alphaFormats[fmt];
        assert.equal(a.bmp.width, 64);
        assert.equal(a.hash, rt.alphaBase.hash, fmt + ' alpha 往返 hash');
        assert.equal(a.p00[3], 0, fmt + ' 透明保留');
        assert.equal(a.p1010[3], 255, fmt + ' 不透明保留');
        assert.equal(a.p1200[3], 128, fmt + ' 半透明 alpha 保留（x=12 可被 6 整除）');
      }

      // 3) 中文文字水印排版与合成（真实应用字体 NotoSansSC，在 WASM 中排版栅格化）
      const wm = await page.evaluate(async () => {
        const t = window.__test;
        const font = await t.loadFont('/fonts/NotoSansSC.ttf');
        const bg = await t.makeFrame('white', 480, 260);
        const base = { kind: 'text', mode: 'single', x: 240, y: 130, angle: 0, opacity: 1, text: '版权所有 张三\n禁止转载', font: 'sans', size: 36, bold: true, italic: false, color: '#e00000', gapX: 0, gapY: 0, scale: 1 };
        const single = await t.apply(bg.fid, 'watermark', base, { fontId: font.fontId });
        const stats = await t.textStats(single.fid);
        const enc = await t.encode(single.fid, { format: 'png', quality: 80, compression: 6, lossless: false, fill: '#ffffff', metadata: true, icc: false });
        const bmp = await t.decodeBitmap(enc.b64, enc.type);
        const dec = await t.decodeB64(enc.b64, enc.type);
        const tile = await t.apply(bg.fid, 'watermark', { ...base, mode: 'tile', text: '内部资料', size: 24, x: 60, y: 50, gapX: 60, gapY: 40, angle: 0 }, { fontId: font.fontId });
        const tileStats = await t.textStats(tile.fid);
        const rot = await t.apply(single.fid, 'watermark', { ...base, text: '斜向水印', size: 22, angle: 30, opacity: 0.6 }, { fontId: font.fontId });
        const rotStats = await t.textStats(rot.fid);
        return { fontBytes: font.bytes, stats, bmp, decHash: dec.hash, tileStats, rotStats };
      });
      assert.ok(wm.fontBytes > 1000000, '应加载到 NotoSansSC 字体');
      assert.ok(wm.stats.n > 2500, '中文两行文字覆盖像素应充足：' + wm.stats.n);
      const wcx = (wm.stats.minx + wm.stats.maxx) / 2;
      const wcy = (wm.stats.miny + wm.stats.maxy) / 2;
      assert.ok(Math.abs(wcx - 240) <= 3 && Math.abs(wcy - 130) <= 3, `文字块中心应在 (240,130)，实际 (${wcx},${wcy})`);
      assert.equal(wm.bmp.width, 480);
      assert.equal(wm.bmp.height, 260);
      assert.ok(wm.tileStats.n > wm.stats.n, '平铺水印像素应多于单点');
      assert.ok(wm.rotStats.n > 1000, '带角度水印应正常合成');

      // 4) EXIF：中文读写、隐私清理、导出回读（Worker 内）+ sharp/exifr 独立复核
      const exifRes = await page.evaluate(async () => {
        const t = window.__test;
        const f0 = await t.makeFrame('gradient', 40, 30);
        let f = await t.apply(f0.fid, 'exif', {
          set: {
            Artist: '张三',
            Copyright: '© 2026 示例工作室',
            ImageDescription: '中文描述：浏览器端',
            Make: 'WebCam',
            DateTimeOriginal: '2026:12:21 12:00:00',
            GPSLatitude: '31.230416',
            GPSLongitude: '121.4737',
            ISO: '800',
            ExposureTime: '1/60',
            FNumber: '1.8',
            UserComment: '中文备注',
            XPTitle: '浏览器标题',
          },
          remove: [],
          privacy: false,
        }, {});
        f = await t.apply(f.fid, 'dpi', { dpi: 150 }, {});
        const out = { afterSet: f.meta, dpi: f.dpi };
        out.exports = {};
        for (const fmt of ['jpeg', 'png', 'webp']) {
          const enc = await t.encode(f.fid, { format: fmt, quality: 92, compression: 6, lossless: fmt === 'webp', fill: '#ffffff', metadata: true, icc: false });
          const dec = await t.decodeB64(enc.b64, enc.type);
          const bmp = await t.decodeBitmap(enc.b64, enc.type);
          out.exports[fmt] = { b64: enc.b64, type: enc.type, w: dec.width, h: dec.height, dpi: dec.dpi, meta: dec.meta, bmp };
        }
        // 隐私清理 + 移除 + 再写入
        const priv = await t.apply(f.fid, 'exif', { privacy: true, remove: ['Make'], set: { Artist: '匿名' } }, {});
        out.afterPrivacy = priv.meta;
        const encP = await t.encode(priv.fid, { format: 'jpeg', quality: 90, compression: 6, lossless: false, fill: '#ffffff', metadata: true, icc: false });
        const decP = await t.decodeB64(encP.b64, encP.type);
        out.privacyReadback = decP.meta;
        // 错误提示（中文）
        let errField = '';
        try {
          await t.apply(f.fid, 'exif', { set: { NoSuchTag: 'x' } }, {});
        } catch (e) {
          errField = e.message;
        }
        out.errField = errField;
        return out;
      });
      assert.equal(exifRes.afterSet.Artist, '张三');
      assert.equal(exifRes.afterSet.Copyright, '© 2026 示例工作室');
      assert.equal(exifRes.afterSet.GPSLatitude, '31.230416');
      assert.equal(exifRes.afterSet.ISOSpeedRatings, '800');
      assert.equal(exifRes.afterSet.UserComment, '中文备注');
      assert.equal(exifRes.afterSet.XPTitle, '浏览器标题');
      for (const fmt of ['jpeg', 'png', 'webp']) {
        const e = exifRes.exports[fmt];
        assert.equal(e.w, 40);
        assert.equal(e.h, 30);
        assert.equal(e.bmp.width, 40);
        assert.equal(e.dpi, 150, fmt + ' 回读 DPI');
        assert.equal(e.meta.Artist, '张三', fmt + ' 回读 Artist');
        assert.equal(e.meta.Copyright, '© 2026 示例工作室');
        assert.equal(e.meta.GPSLatitude, '31.230416', fmt + ' 回读 GPSLatitude');
        assert.equal(e.meta.GPSLongitude, '121.4737');
        assert.equal(e.meta.ISOSpeedRatings, '800');
        assert.equal(e.meta.UserComment, '中文备注');
        assert.equal(e.meta.DateTimeOriginal, '2026:12:21 12:00:00');
      }
      // 独立工具：exifr 解析 JPEG/PNG 导出
      for (const fmt of ['jpeg', 'png']) {
        const parsed = await exifr.parse(Buffer.from(exifRes.exports[fmt].b64, 'base64'), { tiff: true, exif: true, gps: true });
        assert.equal(parsed.Artist, '张三', 'exifr ' + fmt);
        assert.equal(parsed.Make, 'WebCam');
        assert.equal(parsed.ISO, 800);
        assert.ok(Math.abs(parsed.latitude - 31.230416) < 1e-5);
        const sm = await sharp(Buffer.from(exifRes.exports[fmt].b64, 'base64')).metadata();
        assert.equal(Math.round(sm.density), 150, 'sharp 读取 ' + fmt + ' DPI');
      }
      {
        const sm = await sharp(Buffer.from(exifRes.exports.webp.b64, 'base64')).metadata();
        assert.ok(sm.exif && sm.exif.length > 0, 'sharp 识别 WebP EXIF');
        const raw = sm.exif[0] === 0x49 || sm.exif[0] === 0x4d ? sm.exif : sm.exif.subarray(6);
        const parsed = await exifr.parse(raw, { tiff: true, exif: true, gps: true });
        assert.equal(parsed.Artist, '张三');
      }
      assert.equal(exifRes.afterPrivacy.Artist, '匿名');
      assert.equal(exifRes.afterPrivacy.Make, undefined);
      assert.equal(exifRes.afterPrivacy.GPSLatitude, undefined);
      assert.equal(exifRes.afterPrivacy.UserComment, undefined);
      assert.equal(exifRes.afterPrivacy.ISOSpeedRatings, '800');
      assert.equal(exifRes.privacyReadback.Artist, '匿名');
      assert.equal(exifRes.privacyReadback.GPSLatitude, undefined);
      assert.equal(exifRes.privacyReadback.Make, undefined);
      assert.match(exifRes.errField, /不支持的 EXIF 字段：NoSuchTag/);

      // 5) ICC（真实 Display P3 配置文件，系统存在时测试）
      if (fs.existsSync(ICC_PATH)) {
        const iccRes = await page.evaluate(async () => {
          const t = window.__test;
          const prof = new Uint8Array(await (await fetch('/icc/profile.icc')).arrayBuffer());
          let s = '';
          for (let i = 0; i < prof.length; i++) s += String.fromCharCode(prof[i]);
          const b64 = btoa(s);
          const f0 = await t.makeFrame('gradient', 24, 24);
          const f = await t.setIcc(f0.fid, b64);
          const out = { profLen: prof.length, exports: {} };
          for (const fmt of ['jpeg', 'png', 'webp']) {
            const enc = await t.encode(f.fid, { format: fmt, quality: 90, compression: 6, lossless: fmt === 'webp', fill: '#ffffff', metadata: true, icc: true });
            const dec = await t.decodeB64(enc.b64, enc.type);
            const bmp = await t.decodeBitmap(enc.b64, enc.type);
            out.exports[fmt] = { b64: enc.b64, iccLen: dec.iccLen, hash: dec.iccHash, bmp };
          }
          return out;
        });
        const iccBuf = fs.readFileSync(ICC_PATH);
        assert.equal(iccRes.exports.jpeg.iccLen, iccBuf.length);
        assert.equal(iccRes.exports.png.iccLen, iccBuf.length);
        assert.equal(iccRes.exports.webp.iccLen, iccBuf.length);
        for (const fmt of ['jpeg', 'png', 'webp']) {
          const sm = await sharp(Buffer.from(iccRes.exports[fmt].b64, 'base64')).metadata();
          assert.ok(sm.icc && sm.icc.length === iccBuf.length && Buffer.compare(sm.icc, iccBuf) === 0, 'sharp 读取 ' + fmt + ' ICC');
        }
      }

      // 6) 色度抠图 → 蒙版导出/回读 → 背景合成 → 缩放裁剪 → 导出
      const pipeline = await page.evaluate(async () => {
        const t = window.__test;
        const f0 = await t.makeFrame('greenscreen', 120, 80);
        const keyed = await t.apply(f0.fid, 'chroma', { color: '#00ff00', tolerance: 12, spill: 40, feather: 1, smooth: 0, expand: 0, invert: false, strokes: [] }, {});
        const alphaInfo = await t.alpha(keyed.fid);
        const maskPng = await t.writeMask(alphaInfo.mid);
        const maskBmp = await t.decodeBitmap(maskPng.b64, maskPng.type);
        const maskBack = await t.readMaskB64(maskPng.b64, maskPng.type);
        const bg = await t.apply(keyed.fid, 'background', { mode: 'solid', color: '#0000ff' }, {});
        const bgCorner = await t.pixel(bg.fid, 2, 2);
        const bgCenter = await t.pixel(bg.fid, 60, 40);
        const resized = await t.apply(bg.fid, 'resize', { width: 60, height: 40, method: 'lanczos' }, {});
        const cropped = await t.apply(resized.fid, 'crop', { x: 10, y: 5, width: 40, height: 30, angle: 0, trim: false }, {});
        const rotated = await t.apply(cropped.fid, 'rotate', { angle: 90, flipX: false, flipY: false }, {});
        const enc = await t.encode(rotated.fid, { format: 'jpeg', quality: 88, compression: 6, lossless: false, fill: '#ffffff', metadata: true, icc: false });
        const dec = await t.decodeB64(enc.b64, enc.type);
        const bmp = await t.decodeBitmap(enc.b64, enc.type);
        const sprite = await t.makeFrame('redsprite', 12, 12);
        const stamped = await t.apply(rotated.fid, 'watermark', { kind: 'image', mode: 'tile', x: 15, y: 15, angle: 0, opacity: 0.5, gapX: 20, gapY: 20, scale: 1 }, { imageFid: sprite.fid });
        const pxStamp = await t.pixel(stamped.fid, 15, 15);
        return {
          alpha: alphaInfo,
          maskBmp,
          maskBack,
          bgCorner,
          bgCenter,
          rotated: { w: dec.width, h: dec.height, bmp },
          pxStamp,
        };
      });
      assert.equal(pipeline.maskBmp.width, 120);
      assert.equal(pipeline.maskBmp.height, 80);
      assert.equal(pipeline.maskBack.width, 120);
      assert.equal(pipeline.maskBack.height, 80);
      assert.deepEqual(pipeline.bgCorner, [0, 0, 255, 255], '抠掉的绿底应合成蓝色背景');
      assert.deepEqual(pipeline.bgCenter.slice(0, 3).every((v, i) => Math.abs(v - [220, 40, 40][i]) < 12), true, '主体保留 ' + pipeline.bgCenter);
      assert.equal(pipeline.rotated.bmp.width, 30);
      assert.equal(pipeline.rotated.bmp.height, 40);
      assert.ok(pipeline.pxStamp[0] > 200 && pipeline.pxStamp[1] < 60 && pipeline.pxStamp[2] < 80, '半透明红色水印应让主体明显偏红 ' + pipeline.pxStamp);

      // 7) 错误分支：动画拒绝（中文消息）、不支持的格式
      const errs = await page.evaluate(async () => {
        const t = window.__test;
        const out = {};
        try {
          // 构造带 Animation 标志（VP8X flags 0x02）的 WebP 头
          const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
          const fake = new Uint8Array(12 + 18);
          const dv = new DataView(fake.buffer);
          fake.set(ascii('RIFF'), 0);
          dv.setUint32(4, fake.length - 8, true);
          fake.set(ascii('WEBP'), 8);
          fake.set(ascii('VP8X'), 12);
          dv.setUint32(16, 10, true);
          fake[20] = 0x02 | 0x10; // Animation + Alpha
          let s = '';
          for (let i = 0; i < fake.length; i++) s += String.fromCharCode(fake[i]);
          await t.decodeB64(btoa(s), 'image/webp');
          out.anim = 'no error';
        } catch (e) {
          out.anim = e.message;
        }
        try {
          await t.decodeB64(btoa('GIF89a.....'), 'image/gif');
          out.gif = 'no error';
        } catch (e) {
          out.gif = e.message;
        }
        return out;
      });
      assert.match(errs.anim, /不支持动画图片（动态 WebP）/);
      assert.match(errs.gif, /不支持的图片格式/);
    });
  } finally {
    await fsp.rm(outDir, { recursive: true, force: true });
  }
});
