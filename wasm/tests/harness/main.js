// 浏览器测试页面：创建真实 ES module Worker，通过 window.__test 暴露给 Playwright。
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let seq = 0;
const pending = new Map();

worker.onmessage = (ev) => {
  const m = ev.data;
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.ok) p.resolve(m.result);
  else p.reject(new Error(m.error || 'worker error'));
};
worker.onerror = (e) => {
  const err = new Error('worker error: ' + (e.message || String(e)));
  for (const p of pending.values()) p.reject(err);
  pending.clear();
};

function call(op, payload = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, ...payload });
  });
}

function b64ToU8(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

window.__test = {
  env: () => call('env'),
  makeFrame: (kind, w, h) => call('makeFrame', { kind, w, h }),
  pixel: (fid, x, y) => call('pixel', { fid, x, y }),
  textStats: (fid) => call('textStats', { fid }),
  decodeB64: (b64, mime) => call('decode', { bytes: b64ToU8(b64), mime }),
  apply: (fid, type, p, assets = {}) => call('apply', { fid, type, p, assets }),
  encode: (fid, opts) => call('encode', { fid, opts }),
  readMaskB64: (b64, mime) => call('readMask', { bytes: b64ToU8(b64), mime }),
  writeMask: (mid) => call('writeMask', { mid }),
  alpha: (fid) => call('alpha', { fid }),
  loadFont: (url) => call('loadFont', { url }),
  setIcc: (fid, b64) => call('setIcc', { fid, icc: b64ToU8(b64) }),
  decodeBitmap: async (b64, mime) => {
    const bmp = await createImageBitmap(new Blob([b64ToU8(b64)], { type: mime }));
    const r = { width: bmp.width, height: bmp.height };
    bmp.close();
    return r;
  },
};
