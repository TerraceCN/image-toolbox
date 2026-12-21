// 真实 Worker 中加载 wasm/index.ts（与前端 src/worker.ts 相同用法），执行 WASM 核心全链路。
import * as core from '../../index.ts';

const frames = new Map();
const masks = new Map();
const fonts = new Map();
let seq = 0;

function fnv(data) {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function summarize(fid, f) {
  const extra = f.extra && typeof f.extra === 'object' ? f.extra : {};
  return {
    fid,
    width: f.width,
    height: f.height,
    dpi: f.dpi,
    meta: f.meta,
    format: extra.format || undefined,
    exifLen: extra.exif && extra.exif.length ? extra.exif.length : 0,
    iccLen: extra.icc && extra.icc.length ? extra.icc.length : 0,
    iccHash: extra.icc && extra.icc.length ? fnv(extra.icc) : 0,
    hash: fnv(f.data),
  };
}

function u8ToB64(u) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u.length; i += CH) {
    s += String.fromCharCode.apply(null, u.subarray(i, i + CH));
  }
  return btoa(s);
}

function makeRawFrame(kind, w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (kind === 'gradient') {
        data[i] = Math.round((x * 255) / (w - 1));
        data[i + 1] = Math.round((y * 255) / (h - 1));
        data[i + 2] = 128;
        data[i + 3] = 255;
      } else if (kind === 'alpha') {
        data[i] = 60;
        data[i + 1] = 180;
        data[i + 2] = 90;
        data[i + 3] = x < 4 || y < 3 ? 0 : x % 6 === 0 ? 128 : 255;
      } else if (kind === 'white') {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        data[i + 3] = 255;
      } else if (kind === 'greenscreen') {
        const isObj = x >= 30 && x < w - 30 && y >= 20 && y < h - 20;
        data[i] = isObj ? 220 : 0;
        data[i + 1] = isObj ? 40 : 255;
        data[i + 2] = isObj ? 40 : 0;
        data[i + 3] = 255;
      } else if (kind === 'redsprite') {
        data[i] = 255;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 255;
      } else {
        data[i] = x * 10;
        data[i + 1] = y * 10;
        data[i + 2] = 77;
        data[i + 3] = 255;
      }
    }
  }
  return { width: w, height: h, data, meta: {}, dpi: 72 };
}

async function handle(msg) {
  switch (msg.op) {
    case 'env':
      return {
        isWorker: typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope,
        hasWindow: typeof window !== 'undefined',
        hasDocument: typeof document !== 'undefined',
        hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined',
        crossOriginIsolated: self.crossOriginIsolated === true,
        userAgent: self.navigator ? self.navigator.userAgent : '',
      };
    case 'makeFrame': {
      const f = makeRawFrame(msg.kind, msg.w, msg.h);
      const fid = ++seq;
      frames.set(fid, f);
      return summarize(fid, f);
    }
    case 'pixel': {
      const f = frames.get(msg.fid);
      if (!f) throw new Error('unknown frame');
      const i = (msg.y * f.width + msg.x) * 4;
      return [f.data[i], f.data[i + 1], f.data[i + 2], f.data[i + 3]];
    }
    case 'textStats': {
      const f = frames.get(msg.fid);
      if (!f) throw new Error('unknown frame');
      let n = 0;
      let minx = 1e9;
      let miny = 1e9;
      let maxx = -1;
      let maxy = -1;
      for (let y = 0; y < f.height; y++) {
        for (let x = 0; x < f.width; x++) {
          const i = (y * f.width + x) * 4;
          if (f.data[i] > 200 && f.data[i + 1] < 160 && f.data[i + 2] < 160) {
            n++;
            if (x < minx) minx = x;
            if (x > maxx) maxx = x;
            if (y < miny) miny = y;
            if (y > maxy) maxy = y;
          }
        }
      }
      return { n, minx, miny, maxx, maxy };
    }
    case 'loadFont': {
      const res = await fetch(msg.url);
      if (!res.ok) throw new Error('字体加载失败：HTTP ' + res.status);
      const buf = await res.arrayBuffer();
      const id = ++seq;
      fonts.set(id, buf);
      return { fontId: id, bytes: buf.byteLength };
    }
    case 'setIcc': {
      const f = frames.get(msg.fid);
      if (!f) throw new Error('unknown frame');
      const extra = f.extra && typeof f.extra === 'object' ? { ...f.extra } : {};
      extra.icc = msg.icc;
      f.extra = extra;
      return summarize(msg.fid, f);
    }
    case 'decode': {
      const frame = await core.decode(new Blob([msg.bytes], { type: msg.mime }));
      const fid = ++seq;
      frames.set(fid, frame);
      return { ...summarize(fid, frame), size: msg.bytes.length };
    }
    case 'apply': {
      const frame = frames.get(msg.fid);
      if (!frame) throw new Error('unknown frame');
      const a = msg.assets || {};
      const assets = {};
      if (a.imageFid) assets.image = frames.get(a.imageFid);
      if (a.maskFid) assets.mask = masks.get(a.maskFid);
      if (a.fontId) assets.font = fonts.get(a.fontId);
      const out = await core.apply(frame, msg.type, msg.p, assets);
      const fid = ++seq;
      frames.set(fid, out);
      return summarize(fid, out);
    }
    case 'encode': {
      const frame = frames.get(msg.fid);
      if (!frame) throw new Error('unknown frame');
      const blob = await core.encode(frame, msg.opts);
      const u8 = new Uint8Array(await blob.arrayBuffer());
      return { size: u8.length, type: blob.type, b64: u8ToB64(u8) };
    }
    case 'alpha': {
      const frame = frames.get(msg.fid);
      if (!frame) throw new Error('unknown frame');
      const m = await core.alpha(frame);
      const mid = ++seq;
      masks.set(mid, m);
      return { mid, width: m.width, height: m.height, len: m.data.length, hash: fnv(m.data) };
    }
    case 'readMask': {
      const m = await core.readMask(new Blob([msg.bytes], { type: msg.mime }));
      const mid = ++seq;
      masks.set(mid, m);
      return { mid, width: m.width, height: m.height, len: m.data.length, hash: fnv(m.data) };
    }
    case 'writeMask': {
      const m = masks.get(msg.mid);
      if (!m) throw new Error('unknown mask');
      const blob = await core.writeMask(m);
      const u8 = new Uint8Array(await blob.arrayBuffer());
      return { size: u8.length, type: blob.type, b64: u8ToB64(u8) };
    }
    default:
      throw new Error('unknown op: ' + msg.op);
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    const result = await handle(msg);
    self.postMessage({ id: msg.id, ok: true, result });
  } catch (e) {
    self.postMessage({ id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
  }
};
