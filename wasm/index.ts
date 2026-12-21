/**
 * 影栈 · 浏览器端 WASM 图像处理核心适配层（实现根目录 WASM_API.md 的接口）。
 *
 * 执行路径：
 * - 像素几何 / 重采样 / 蒙版 / 色度抠图 / 背景合成 / 文字排版与水印合成 / BMP 编解码 /
 *   EXIF TIFF 读写与隐私清理 / JPEG·PNG·WebP 容器 EXIF·ICC 嵌入 /
 *   PNG 压缩级别（compression 0..9，IDAT 解压与重压）：全部在 Rust 编译的
 *   WASM（./image_core.wasm）中执行。
 * - JPEG / PNG / WebP / AVIF 像素编解码：已安装的 @jsquash WASM 编解码器。
 * - 产品路径不使用 fflate 做 PNG 重压（仅容器字节放置与参数校验在 TS）。
 * 不联网、不依赖 DOM；可在 Web Worker 中运行。
 */
import jpegDecode from '@jsquash/jpeg/decode.js';
import jpegEncode from '@jsquash/jpeg/encode.js';
import pngDecode from '@jsquash/png/decode.js';
import pngEncode from '@jsquash/png/encode.js';
import webpDecode from '@jsquash/webp/decode.js';
import webpEncode from '@jsquash/webp/encode.js';
import avifDecode from '@jsquash/avif/decode.js';
import avifEncode from '@jsquash/avif/encode.js';

export type Raster = { width: number; height: number; data: Uint8ClampedArray };
export type Frame = Raster & { meta: Record<string, string>; dpi: number; extra?: unknown };
export type Mask = { width: number; height: number; data: Uint8Array };
export type Assets = { image?: Raster; mask?: Mask; font?: ArrayBuffer };
export type Format = 'jpeg' | 'png' | 'webp' | 'avif' | 'bmp';
export type EncodeOptions = {
  format: Format;
  quality: number;
  compression: number;
  lossless: boolean;
  fill: string;
  metadata: boolean;
  icc: boolean;
};

const MAX_PIXELS = 64_000_000;
const MAX_SIDE = 32767;
const FORMAT_CODE: Record<Format, number> = { jpeg: 1, png: 2, webp: 3, avif: 4, bmp: 5 };
const MIME: Record<Format, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Rust WASM 内核加载与调用辅助
// ---------------------------------------------------------------------------

type CoreExports = { memory: WebAssembly.Memory; [name: string]: any };
let corePromise: Promise<CoreExports> | null = null;

async function loadCore(): Promise<CoreExports> {
  const url = new URL('./image_core.wasm', import.meta.url);
  let bytes: ArrayBuffer;
  if (url.protocol === 'file:') {
    // Node 环境（测试）：用 fs 读取本地文件
    const spec = 'node:' + 'fs/promises';
    const fs: any = await import(/* @vite-ignore */ spec);
    const buf: Uint8Array = await fs.readFile(url);
    // 复制到自有 ArrayBuffer，避免 Node 缓冲池的偏移与 SharedArrayBuffer 类型歧义
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    bytes = copy.buffer;
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error('加载图像内核失败（HTTP ' + res.status + '）');
    bytes = await res.arrayBuffer();
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as CoreExports;
}

async function getCore(): Promise<CoreExports> {
  if (!corePromise) {
    corePromise = loadCore();
    corePromise.catch(() => {
      corePromise = null;
    });
  }
  return corePromise;
}

class Arena {
  ex: CoreExports;
  frees: Array<[number, number]> = [];

  constructor(ex: CoreExports) {
    this.ex = ex;
  }

  /** 分配并拷贝输入数据，返回 wasm 指针（释放由 release 统一处理）。 */
  put(u8: Uint8Array): number {
    const size = Math.max(1, u8.length);
    const ptr = this.ex.alloc(size) as number;
    if (!ptr) throw new Error('内核内存分配失败');
    if (u8.length) new Uint8Array(this.ex.memory.buffer).set(u8, ptr);
    this.frees.push([ptr, size]);
    return ptr;
  }

  /** 分配未初始化缓冲区。 */
  raw(size: number): number {
    const s = Math.max(1, size);
    const ptr = this.ex.alloc(s) as number;
    if (!ptr) throw new Error('内核内存分配失败');
    this.frees.push([ptr, s]);
    return ptr;
  }

  release(): void {
    for (const [p, s] of this.frees) this.ex.dealloc(p, s);
    this.frees = [];
  }
}

function outBytes(ex: CoreExports): Uint8Array {
  const ptr = ex.out_ptr() as number;
  const len = ex.out_len() as number;
  if (!len) return new Uint8Array(0);
  return new Uint8Array(ex.memory.buffer, ptr, len).slice();
}

function outText(ex: CoreExports): string {
  return textDecoder.decode(outBytes(ex));
}

/** 统一错误处理：返回值 < 0 时 OUT 中是 UTF-8 中文错误消息。 */
function check(ex: CoreExports, rc: number): number {
  if (rc < 0) throw new Error(outText(ex) || '图像内核处理失败');
  return rc;
}

function bytesOf(data: Uint8ClampedArray | Uint8Array): Uint8Array {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data as any);
}

function toBlob(bytes: Uint8Array, type: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type });
}

// ---------------------------------------------------------------------------
// 参数校验与颜色解析
// ---------------------------------------------------------------------------

function checkDims(w: number, h: number, label = '图像'): void {
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(label + '尺寸无效');
  }
  if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) {
    throw new Error('图像尺寸超出处理上限（单边不超过 ' + MAX_SIDE + '，总像素不超过 6400 万）');
  }
}

function checkFrame(frame: Frame): void {
  if (!frame || !frame.data) throw new Error('图像帧数据无效');
  checkDims(frame.width, frame.height);
  if (frame.data.length < frame.width * frame.height * 4) throw new Error('图像帧像素数据长度不足');
}

function num(v: any, fallback: number, label: string): number {
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(label + ' 无效');
  return n;
}

function intParam(v: any, fallback: number, label: string): number {
  const n = num(v, fallback, label);
  return Math.round(n);
}

type Rgba = [number, number, number, number];

function parseColor(v: any, allowTransparent = true, label = '颜色'): Rgba {
  if (typeof v !== 'string') throw new Error(label + '格式无效（应为 #rrggbb 或 transparent）');
  const s = v.trim().toLowerCase();
  if (s === 'transparent') {
    if (allowTransparent) return [0, 0, 0, 0];
    throw new Error(label + '不能为 transparent');
  }
  let m = /^#([0-9a-f]{6})$/.exec(s);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
  }
  m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) {
    const r = parseInt(m[1][0] + m[1][0], 16);
    const g = parseInt(m[1][1] + m[1][1], 16);
    const b = parseInt(m[1][2] + m[1][2], 16);
    return [r, g, b, 255];
  }
  throw new Error(label + '格式无效：' + v + '（应为 #rrggbb 或 transparent）');
}

function packRgba(c: Rgba): number {
  return ((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3]) >>> 0;
}

function makeFrame(frame: Frame, width: number, height: number, data: Uint8ClampedArray, patch?: Partial<Frame>): Frame {
  const f: Frame = {
    width,
    height,
    data,
    meta: patch && patch.meta ? patch.meta : { ...((frame && frame.meta) || {}) },
    dpi: patch && patch.dpi !== undefined ? patch.dpi : frame && frame.dpi !== undefined ? frame.dpi : 72,
  };
  const extra = patch && 'extra' in patch ? patch.extra : frame ? frame.extra : undefined;
  if (extra !== undefined) f.extra = extra;
  return f;
}

function cloneFrameNoPixelChange(frame: Frame): Frame {
  return makeFrame(frame, frame.width, frame.height, frame.data);
}

// ---------------------------------------------------------------------------
// 内核调用：像素类操作
// ---------------------------------------------------------------------------

async function coreResize(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number, method: number): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(dw * dh * 4);
    check(ex, ex.resize(s, sw, sh, d, dw, dh, method));
    return new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4).slice();
  } finally {
    a.release();
  }
}

async function coreRotatedSize(w: number, h: number, angle: number): Promise<{ width: number; height: number }> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const dims = a.raw(8);
    check(ex, ex.rotated_size(w, h, angle, dims));
    const dv = new DataView(ex.memory.buffer, dims, 8);
    return { width: dv.getUint32(0, true), height: dv.getUint32(4, true) };
  } finally {
    a.release();
  }
}

async function coreOrient(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number, orientation: number): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(dw * dh * 4);
    check(ex, ex.orient(s, sw, sh, d, dw, dh, orientation));
    return new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4).slice();
  } finally {
    a.release();
  }
}

async function coreRotateFlip(src: Uint8ClampedArray, sw: number, sh: number, angle: number, flipX: boolean, flipY: boolean): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const { width: dw, height: dh } = await coreRotatedSize(sw, sh, angle);
  checkDims(dw, dh, '旋转');
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(dw * dh * 4);
    check(ex, ex.rotate_flip(s, sw, sh, d, dw, dh, angle, flipX ? 1 : 0, flipY ? 1 : 0));
    return { width: dw, height: dh, data: new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4).slice() };
  } finally {
    a.release();
  }
}

async function coreCropRotate(src: Uint8ClampedArray, sw: number, sh: number, x: number, y: number, cw: number, ch: number, angle: number): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(cw * ch * 4);
    check(ex, ex.crop_rotate(s, sw, sh, d, x, y, cw, ch, angle));
    return new Uint8ClampedArray(ex.memory.buffer, d, cw * ch * 4).slice();
  } finally {
    a.release();
  }
}

async function coreCropTrim(src: Uint8ClampedArray, sw: number, sh: number, angle: number): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const cap = sw * sh * 4;
    const d = a.raw(cap);
    const dims = a.raw(8);
    const rc = ex.crop_trim(s, sw, sh, d, cap, angle, dims) as number;
    if (rc < 0) throw new Error(outText(ex) || '自动裁剪失败');
    const dv = new DataView(ex.memory.buffer, dims, 8);
    const w = dv.getUint32(0, true);
    const h = dv.getUint32(4, true);
    return { width: w, height: h, data: new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice() };
  } finally {
    a.release();
  }
}

async function coreCanvasPlace(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number, offX: number, offY: number, fill: Rgba): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(dw * dh * 4);
    check(ex, ex.canvas_place(s, sw, sh, d, dw, dh, offX, offY, packRgba(fill)));
    return new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4).slice();
  } finally {
    a.release();
  }
}

async function coreFillSolid(w: number, h: number, fill: Rgba): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const d = a.raw(w * h * 4);
    check(ex, ex.fill_solid(d, w, h, packRgba(fill)));
    return new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice();
  } finally {
    a.release();
  }
}

async function coreFillGradient(w: number, h: number, c1: Rgba, c2: Rgba, angle: number): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const d = a.raw(w * h * 4);
    check(ex, ex.fill_gradient(d, w, h, packRgba(c1), packRgba(c2), angle));
    return new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice();
  } finally {
    a.release();
  }
}

/** dst = src over dst（原地修改 dst），返回 dst。 */
async function coreComposite(dst: Uint8ClampedArray, dw: number, dh: number, src: Uint8ClampedArray, sw: number, sh: number, dx: number, dy: number, opacity = 1): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const d = a.put(bytesOf(dst));
    const s = a.put(bytesOf(src));
    check(ex, ex.composite(d, dw, dh, s, sw, sh, dx, dy, opacity));
    const view = new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4);
    dst.set(view);
    return dst;
  } finally {
    a.release();
  }
}

async function coreFlatten(src: Uint8ClampedArray, w: number, h: number, fill: Rgba): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(w * h * 4);
    check(ex, ex.flatten_alpha(s, w, h, d, packRgba(fill)));
    return new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice();
  } finally {
    a.release();
  }
}

async function coreBlurRgba(src: Uint8ClampedArray, w: number, h: number, sigma: number): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    const d = a.raw(w * h * 4);
    check(ex, ex.blur_rgba(s, w, h, d, sigma));
    return new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice();
  } finally {
    a.release();
  }
}

// ---------------------------------------------------------------------------
// 蒙版管线（共享给 mask 与 chroma）：笔刷 → 收扩 → 平滑 → 反相 → 羽化
// ---------------------------------------------------------------------------

type MaskParams = { feather: number; smooth: number; expand: number; invert: boolean; strokes: any[] };

function parseMaskParams(p: Record<string, any>): MaskParams {
  const feather = num(p.feather, 0, 'feather');
  const smooth = num(p.smooth, 0, 'smooth');
  const expand = num(p.expand, 0, 'expand');
  if (feather < 0 || feather > 512) throw new Error('feather 羽化半径无效（0..512 像素）');
  if (smooth < 0 || smooth > 512) throw new Error('smooth 平滑半径无效（0..512 像素）');
  if (Math.abs(expand) > 1024) throw new Error('expand 收扩半径无效（-1024..1024 像素）');
  const strokes = p.strokes === undefined ? [] : p.strokes;
  if (!Array.isArray(strokes)) throw new Error('strokes 需为数组');
  return { feather, smooth, expand, invert: !!p.invert, strokes };
}

function encodeStrokePoints(stroke: any): { buf: Uint8Array; n: number } {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length < 1) {
    throw new Error('笔刷 strokes 需要至少 1 个点');
  }
  const n = stroke.points.length;
  const buf = new Uint8Array(n * 8);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < n; i++) {
    const pt = stroke.points[i];
    if (!Array.isArray(pt) || pt.length < 2) throw new Error('笔刷坐标需为 [x, y]');
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('笔刷坐标无效');
    dv.setFloat32(i * 8, x, true);
    dv.setFloat32(i * 8 + 4, y, true);
  }
  return { buf, n };
}

function runMaskPipeline(ex: CoreExports, a: Arena, maskPtr: number, w: number, h: number, params: MaskParams): void {
  for (const stroke of params.strokes) {
    if (!stroke || typeof stroke !== 'object') throw new Error('笔刷 strokes 项无效');
    const radius = num(stroke.radius, NaN, 'strokes.radius');
    if (!(radius > 0) || radius > 4096) throw new Error('笔刷半径无效（需大于 0）');
    const { buf, n } = encodeStrokePoints(stroke);
    const ptsPtr = a.put(buf);
    check(ex, ex.mask_stroke(maskPtr, w, h, stroke.add ? 1 : 0, radius, ptsPtr, n));
  }
  if (params.expand !== 0) check(ex, ex.mask_expand(maskPtr, w, h, params.expand));
  if (params.smooth > 0) check(ex, ex.mask_smooth(maskPtr, w, h, params.smooth));
  if (params.invert) check(ex, ex.mask_invert(maskPtr, w, h));
  if (params.feather > 0) check(ex, ex.mask_feather(maskPtr, w, h, params.feather));
}

// ---------------------------------------------------------------------------
// 文字 / 水印
// ---------------------------------------------------------------------------

/** 字体注册缓存：同一 ArrayBuffer（或覆盖整个缓冲区的视图）按身份复用；新对象由 WASM 按内容精确去重。 */
const fontIdCache = new WeakMap<object, number>();

function fontCacheKey(font: ArrayBuffer | ArrayBufferView): object {
  if (font instanceof ArrayBuffer) return font;
  const view = font as ArrayBufferView;
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) return view.buffer as object;
  return view as object;
}

async function coreTextRender(font: ArrayBuffer | ArrayBufferView, text: string, size: number, bold: boolean, italic: boolean, color: Rgba): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    let fontBytes: Uint8Array;
    if (font instanceof ArrayBuffer) fontBytes = new Uint8Array(font);
    else if (ArrayBuffer.isView(font)) fontBytes = new Uint8Array((font as ArrayBufferView).buffer, (font as ArrayBufferView).byteOffset, (font as ArrayBufferView).byteLength);
    else throw new Error('assets.font 需为 ArrayBuffer');
    if (!fontBytes.length) throw new Error('字体数据为空');
    const tb = textEncoder.encode(text);
    const t = a.put(tb);
    const dims = a.raw(8);
    if (typeof ex.font_register === 'function' && typeof ex.text_render_cached === 'function') {
      const key = fontCacheKey(font);
      const register = (): number => {
        const f = a.put(fontBytes);
        const rc = ex.font_register(f, fontBytes.length) as number;
        if (rc < 0) throw new Error(outText(ex) || '字体数据无效或无法解析（需 TTF/OTF/TTC）');
        fontIdCache.set(key, rc);
        return rc;
      };
      let fontId = fontIdCache.get(key);
      if (fontId === undefined) fontId = register();
      let rc = ex.text_render_cached(fontId, t, tb.length, size, bold ? 1 : 0, italic ? 1 : 0, packRgba(color), dims) as number;
      if (rc < 0) {
        const msg = outText(ex);
        if (msg.indexOf('字体缓存已失效') >= 0) {
          // WASM 侧 LRU 淘汰了该字体：重新注册并重试一次
          fontIdCache.delete(key);
          fontId = register();
          rc = ex.text_render_cached(fontId, t, tb.length, size, bold ? 1 : 0, italic ? 1 : 0, packRgba(color), dims) as number;
        }
        if (rc < 0) throw new Error(outText(ex) || msg || '文字渲染失败');
      }
    } else {
      // 旧内核回退：每次拷入并解析字体
      const f = a.put(fontBytes);
      check(ex, ex.text_render(f, fontBytes.length, t, tb.length, size, bold ? 1 : 0, italic ? 1 : 0, packRgba(color), dims));
    }
    const out = outBytes(ex);
    const dv = new DataView(ex.memory.buffer, dims, 8);
    const w = dv.getUint32(0, true);
    const h = dv.getUint32(4, true);
    if (out.length !== w * h * 4) throw new Error('文字渲染结果异常');
    const data = new Uint8ClampedArray(out.length);
    data.set(out);
    return { width: w, height: h, data };
  } finally {
    a.release();
  }
}
async function coreWatermarkApply(src: Uint8ClampedArray, dw: number, dh: number, sprite: Uint8ClampedArray, sw: number, sh: number, mode: number, x: number, y: number, gapX: number, gapY: number, angle: number, scale: number, opacity: number, fullscreenText: boolean): Promise<Uint8ClampedArray> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const d = a.put(bytesOf(src));
    const sp = a.put(bytesOf(sprite));
    check(ex, ex.watermark_apply(d, dw, dh, sp, sw, sh, mode, x, y, gapX, gapY, angle, scale, opacity, fullscreenText ? 1 : 0));
    return new Uint8ClampedArray(ex.memory.buffer, d, dw * dh * 4).slice();
  } finally {
    a.release();
  }
}

// ---------------------------------------------------------------------------
// BMP / EXIF / 元数据
// ---------------------------------------------------------------------------

async function coreBmpDecode(bytes: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytes);
    const dims = a.raw(8);
    const dpiBuf = a.raw(4);
    let rc = ex.bmp_decode(s, bytes.length, 0, 0, dims, dpiBuf) as number;
    if (rc < 0) throw new Error(outText(ex) || 'BMP 解码失败');
    if (rc === 0) throw new Error('BMP 解码异常');
    const need = rc;
    const d = a.raw(need);
    rc = ex.bmp_decode(s, bytes.length, d, need, dims, dpiBuf) as number;
    if (rc < 0) throw new Error(outText(ex) || 'BMP 解码失败');
    if (rc !== 0) throw new Error('BMP 解码异常');
    const dv = new DataView(ex.memory.buffer, dims, 8);
    const w = dv.getUint32(0, true);
    const h = dv.getUint32(4, true);
    return { width: w, height: h, data: new Uint8ClampedArray(ex.memory.buffer, d, w * h * 4).slice() };
  } finally {
    a.release();
  }
}

async function coreBmpEncode(src: Uint8ClampedArray, w: number, h: number, dpi: number): Promise<Uint8Array> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(src));
    let rc = ex.bmp_encode(s, w, h, 0, 0, dpi) as number;
    if (rc < 0) throw new Error(outText(ex) || 'BMP 编码失败');
    if (rc === 0) throw new Error('BMP 编码异常');
    const need = rc;
    const d = a.raw(need);
    rc = ex.bmp_encode(s, w, h, d, need, dpi) as number;
    if (rc < 0) throw new Error(outText(ex) || 'BMP 编码失败');
    if (rc !== 0) throw new Error('BMP 编码异常');
    return new Uint8Array(ex.memory.buffer, d, need).slice();
  } finally {
    a.release();
  }
}

type MetaExtract = { exif?: Uint8Array; icc?: Uint8Array; dpi: number };

async function coreMetaExtract(bytes: Uint8Array, fmtCode: number): Promise<MetaExtract> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const p = a.put(bytes);
    check(ex, ex.meta_extract(p, bytes.length, fmtCode));
    const res = outBytes(ex);
    if (res.length < 16) return { dpi: 0 };
    const dv = new DataView(res.buffer, res.byteOffset, res.byteLength);
    const exifLen = dv.getUint32(0, true);
    const iccLen = dv.getUint32(4, true);
    const dpi = dv.getFloat32(8, true);
    const flags = dv.getUint32(12, true);
    const out: MetaExtract = { dpi: flags & 4 ? dpi : 0 };
    let off = 16;
    if (flags & 1) {
      out.exif = res.slice(off, off + exifLen);
      off += exifLen;
    }
    if (flags & 2) out.icc = res.slice(off, off + iccLen);
    return out;
  } finally {
    a.release();
  }
}

function decodeKv(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  if (!bytes.length) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const rdU32 = () => {
    const v = dv.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const rdStr = () => {
    const len = rdU32();
    const s = textDecoder.decode(bytes.subarray(pos, pos + len));
    pos += len;
    return s;
  };
  const n = rdU32();
  for (let i = 0; i < n; i++) {
    const k = rdStr();
    const v = rdStr();
    out[k] = v;
  }
  return out;
}

function encodeKv(map: Record<string, string>): Uint8Array {
  const entries = Object.entries(map);
  const parts: Uint8Array[] = [];
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, entries.length, true);
  parts.push(head);
  for (const [k, v] of entries) {
    const kb = textEncoder.encode(k);
    const vb = textEncoder.encode(v);
    const b = new Uint8Array(8 + kb.length + vb.length);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, kb.length, true);
    b.set(kb, 4);
    dv.setUint32(4 + kb.length, vb.length, true);
    b.set(vb, 8 + kb.length);
    parts.push(b);
  }
  return concatBytes(parts);
}

function encodeStrList(list: string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, list.length, true);
  parts.push(head);
  for (const s of list) {
    const b = textEncoder.encode(s);
    const pre = new Uint8Array(4);
    new DataView(pre.buffer).setUint32(0, b.length, true);
    parts.push(pre, b);
  }
  return concatBytes(parts);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function coreExifRead(tiff: Uint8Array): Promise<Record<string, string>> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const p = a.put(tiff);
    check(ex, ex.exif_read(p, tiff.length));
    return decodeKv(outBytes(ex));
  } finally {
    a.release();
  }
}

async function coreExifApply(tiff: Uint8Array, set: Record<string, string>, remove: string[], privacy: boolean): Promise<Uint8Array> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const tp = tiff.length ? a.put(tiff) : 0;
    const kv = encodeKv(set);
    const kp = a.put(kv);
    const rl = encodeStrList(remove);
    const rp = a.put(rl);
    check(ex, ex.exif_apply(tp, tiff.length, kp, kv.length, rp, rl.length, privacy ? 1 : 0));
    return outBytes(ex);
  } finally {
    a.release();
  }
}

async function coreExifFinalize(tiff: Uint8Array | undefined, meta: Record<string, string>, dpi: number, w: number, h: number): Promise<Uint8Array> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const tp = tiff && tiff.length ? a.put(tiff) : 0;
    const kv = encodeKv(meta || {});
    const kp = a.put(kv);
    check(ex, ex.exif_finalize(tp, tiff ? tiff.length : 0, kp, kv.length, dpi, w, h));
    return outBytes(ex);
  } finally {
    a.release();
  }
}

let fieldsCache: Set<string> | null = null;
async function getExifFields(): Promise<Set<string>> {
  if (!fieldsCache) {
    const ex = await getCore();
    check(ex, ex.exif_fields());
    const names = textDecoder.decode(outBytes(ex)).split('\n').filter(Boolean);
    fieldsCache = new Set(names);
  }
  return fieldsCache;
}

async function coreEmbed(container: Uint8Array, fmtCode: number, tiff: Uint8Array | undefined, icc: Uint8Array | undefined, dpi: number): Promise<Uint8Array> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const cp = a.put(container);
    const tp = tiff && tiff.length ? a.put(tiff) : 0;
    const ip = icc && icc.length ? a.put(icc) : 0;
    check(ex, ex.exif_embed(cp, container.length, fmtCode, tp, tiff ? tiff.length : 0, ip, icc ? icc.length : 0, dpi));
    return outBytes(ex);
  } finally {
    a.release();
  }
}

// ---------------------------------------------------------------------------
// 格式识别 / 动画检测
// ---------------------------------------------------------------------------

function asciiAt(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

function detectFormat(b: Uint8Array): Format | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 12 && asciiAt(b, 0, 4) === 'RIFF' && asciiAt(b, 8, 12) === 'WEBP') return 'webp';
  if (b.length >= 12 && asciiAt(b, 4, 8) === 'ftyp') {
    const brands = new Set<string>([asciiAt(b, 8, 12)]);
    const boxEnd = Math.min(b.length, 64);
    for (let o = 16; o + 4 <= boxEnd; o += 4) brands.add(asciiAt(b, o, o + 4));
    if (brands.has('avif') || brands.has('avis')) return 'avif';
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  return null;
}

function rejectAnimation(fmt: Format, b: Uint8Array): void {
  if (fmt === 'png') {
    let pos = 8;
    while (pos + 12 <= b.length) {
      const len = (b[pos] << 24 | b[pos + 1] << 16 | b[pos + 2] << 8 | b[pos + 3]) >>> 0;
      const type = asciiAt(b, pos + 4, pos + 8);
      if (type === 'acTL') throw new Error('不支持动画图片（APNG），请使用静态图片');
      if (type === 'IDAT' || type === 'IEND') break;
      pos += 12 + len;
    }
    return;
  }
  if (fmt === 'webp') {
    let pos = 12;
    let first = true;
    while (pos + 8 <= b.length) {
      const type = asciiAt(b, pos, pos + 4);
      const size = (b[pos + 4] | b[pos + 5] << 8 | b[pos + 6] << 16 | b[pos + 7] << 24) >>> 0;
      if (type === 'ANIM' || type === 'ANMF') throw new Error('不支持动画图片（动态 WebP），请使用静态图片');
      if (first && type === 'VP8X' && pos + 9 <= b.length && (b[pos + 8] & 0x02)) {
        throw new Error('不支持动画图片（动态 WebP），请使用静态图片');
      }
      first = false;
      pos += 8 + size + (size & 1);
    }
    return;
  }
  if (fmt === 'avif') {
    const boxEnd = Math.min(b.length, 64);
    for (let o = 8; o + 4 <= boxEnd; o += 4) {
      if (asciiAt(b, o, o + 4) === 'avis') throw new Error('不支持动画图片（动态 AVIF），请使用静态图片');
    }
  }
}

// ---------------------------------------------------------------------------
// decode
// ---------------------------------------------------------------------------

async function decodeWithJsquash(fmt: Format, b: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  const buffer = copy.buffer;
  try {
    let img: any;
    if (fmt === 'jpeg') img = await jpegDecode(buffer);
    else if (fmt === 'png') img = await pngDecode(buffer);
    else if (fmt === 'webp') img = await webpDecode(buffer);
    else img = await avifDecode(buffer);
    if (!img || !img.data) throw new Error('解码结果为空');
    return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
  } catch (e: any) {
    throw new Error('图片解码失败：' + (e && e.message ? e.message : '文件损坏或格式不支持'));
  }
}

export async function decode(file: Blob): Promise<Frame> {
  if (!file || typeof (file as any).arrayBuffer !== 'function') throw new Error('decode 需要 Blob 文件');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length < 4) throw new Error('图片文件为空或过短');
  const fmt = detectFormat(bytes);
  if (!fmt) throw new Error('不支持的图片格式：仅支持 JPEG、PNG、WebP、AVIF、BMP');
  rejectAnimation(fmt, bytes);

  let width: number;
  let height: number;
  let data: Uint8ClampedArray;
  if (fmt === 'bmp') {
    const r = await coreBmpDecode(bytes);
    width = r.width;
    height = r.height;
    data = r.data;
  } else {
    const r = await decodeWithJsquash(fmt, bytes);
    width = r.width;
    height = r.height;
    data = r.data;
  }
  checkDims(width, height);

  const info = await coreMetaExtract(bytes, FORMAT_CODE[fmt]);
  let meta: Record<string, string> = {};
  let exifBytes: Uint8Array | undefined = info.exif && info.exif.length ? info.exif : undefined;
  const iccBytes: Uint8Array | undefined = info.icc && info.icc.length ? info.icc : undefined;

  if (exifBytes) {
    try {
      meta = await coreExifRead(exifBytes);
    } catch {
      // 损坏的 EXIF 不应阻断解码
      meta = {};
      exifBytes = undefined;
    }
  }

  // 按 EXIF Orientation 物理校正方向，并移除该标记（像素已转正）
  if (meta.Orientation !== undefined) {
    const ori = parseInt(meta.Orientation, 10);
    if (ori >= 2 && ori <= 8) {
      const swap = ori >= 5;
      const dw = swap ? height : width;
      const dh = swap ? width : height;
      data = await coreOrient(data, width, height, dw, dh, ori);
      width = dw;
      height = dh;
    }
    delete meta.Orientation;
    if (exifBytes) {
      exifBytes = await coreExifApply(exifBytes, {}, ['Orientation'], false);
      if (!exifBytes.length) exifBytes = undefined;
      else meta = await coreExifRead(exifBytes);
    }
  }

  // DPI：EXIF XResolution/ResolutionUnit 优先，其次容器（JFIF / PNG pHYs / BMP ppm），默认 72
  let dpi = 72;
  let dpiSet = false;
  if (meta.XResolution !== undefined) {
    const xr = parseFloat(meta.XResolution);
    if (Number.isFinite(xr) && xr > 0) {
      const unit = meta.ResolutionUnit !== undefined ? parseInt(meta.ResolutionUnit, 10) : 2;
      dpi = Math.max(1, Math.round(unit === 3 ? xr * 2.54 : xr));
      dpiSet = true;
    }
  }
  if (!dpiSet && info.dpi > 0) dpi = Math.max(1, Math.round(info.dpi));

  const extra: Record<string, unknown> = { format: fmt };
  if (exifBytes && exifBytes.length) extra.exif = exifBytes;
  if (iccBytes && iccBytes.length) extra.icc = iccBytes;
  return { width, height, data, meta, dpi, extra };
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export async function apply(frame: Frame, type: string, p: Record<string, any>, assets: Assets): Promise<Frame> {
  checkFrame(frame);
  const params = p || {};
  const assetsIn: Assets = assets || {};
  const w = frame.width;
  const h = frame.height;
  const src = frame.data;

  switch (type) {
    case 'crop': {
      const angle = num(params.angle, 0, 'crop.angle');
      if (params.trim) {
        const r = await coreCropTrim(src, w, h, angle);
        checkDims(r.width, r.height, '裁剪');
        return makeFrame(frame, r.width, r.height, r.data);
      }
      const x = intParam(params.x, 0, 'crop.x');
      const y = intParam(params.y, 0, 'crop.y');
      const cw = intParam(params.width, NaN, 'crop.width');
      const ch = intParam(params.height, NaN, 'crop.height');
      if (!(cw > 0) || !(ch > 0)) throw new Error('裁剪区域的宽度和高度必须大于 0');
      checkDims(cw, ch, '裁剪');
      const out = await coreCropRotate(src, w, h, x, y, cw, ch, angle);
      return makeFrame(frame, cw, ch, out);
    }

    case 'rotate': {
      const angle = num(params.angle, 0, 'rotate.angle');
      const r = await coreRotateFlip(src, w, h, angle, !!params.flipX, !!params.flipY);
      return makeFrame(frame, r.width, r.height, r.data);
    }

    case 'canvas': {
      const nw = intParam(params.width, NaN, 'canvas.width');
      const nh = intParam(params.height, NaN, 'canvas.height');
      checkDims(nw, nh, '画布');
      const anchor = intParam(params.anchor, 4, 'canvas.anchor');
      if (anchor < 0 || anchor > 8) throw new Error('canvas.anchor 需为 0..8 的九宫格索引');
      const fill = parseColor(params.fill === undefined ? 'transparent' : params.fill, true, '画布底色');
      const col = anchor % 3;
      const row = Math.floor(anchor / 3);
      const offX = col === 0 ? 0 : col === 1 ? Math.floor((nw - w) / 2) : nw - w;
      const offY = row === 0 ? 0 : row === 1 ? Math.floor((nh - h) / 2) : nh - h;
      const out = await coreCanvasPlace(src, w, h, nw, nh, offX, offY, fill);
      return makeFrame(frame, nw, nh, out);
    }

    case 'resize': {
      const nw = intParam(params.width, NaN, 'resize.width');
      const nh = intParam(params.height, NaN, 'resize.height');
      checkDims(nw, nh, '缩放');
      const methodName = params.method === undefined ? 'lanczos' : String(params.method);
      const method = methodName === 'nearest' ? 0 : methodName === 'bilinear' ? 1 : methodName === 'lanczos' ? 2 : -1;
      if (method < 0) throw new Error('不支持的缩放算法：' + methodName + '（可选 nearest、bilinear、lanczos）');
      const out = await coreResize(src, w, h, nw, nh, method);
      return makeFrame(frame, nw, nh, out);
    }

    case 'dpi': {
      const dpi = num(params.dpi, NaN, 'dpi.dpi');
      if (!(dpi > 0 && dpi <= 65535)) throw new Error('DPI 无效（需在 1..65535 之间）');
      let data = src;
      let outW = w;
      let outH = h;
      if (params.width !== undefined || params.height !== undefined) {
        if (params.width === undefined || params.height === undefined) throw new Error('dpi 调整尺寸需同时提供 width 和 height');
        const nw = intParam(params.width, NaN, 'dpi.width');
        const nh = intParam(params.height, NaN, 'dpi.height');
        checkDims(nw, nh, '缩放');
        data = await coreResize(src, w, h, nw, nh, 2);
        outW = nw;
        outH = nh;
      }
      const extra = (frame.extra && typeof frame.extra === 'object' ? (frame.extra as any) : {}) as Record<string, any>;
      let meta = { ...frame.meta };
      let exif: Uint8Array | undefined = extra.exif instanceof Uint8Array && extra.exif.length ? extra.exif : undefined;
      if (exif) {
        exif = await coreExifApply(exif, { XResolution: String(dpi), YResolution: String(dpi), ResolutionUnit: '2' }, [], false);
        meta = await coreExifRead(exif);
      }
      const newExtra = { ...extra };
      if (exif && exif.length) newExtra.exif = exif;
      const hasExtra = frame.extra !== undefined || (exif && exif.length > 0);
      return makeFrame(frame, outW, outH, data, { dpi, meta, extra: hasExtra ? (newExtra as unknown) : undefined });
    }

    case 'watermark': {
      const kind = params.kind === 'image' ? 'image' : params.kind === 'text' ? 'text' : null;
      if (!kind) throw new Error("水印类型 kind 需为 'text' 或 'image'");
      const modeName = params.mode === undefined ? 'single' : String(params.mode);
      const mode = modeName === 'single' ? 0 : modeName === 'tile' ? 1 : modeName === 'stagger' ? 2 : -1;
      if (mode < 0) throw new Error('不支持的水印排版模式：' + modeName + '（可选 single、tile、stagger）');
      const x = num(params.x, 0, 'watermark.x');
      const y = num(params.y, 0, 'watermark.y');
      const angle = num(params.angle, 0, 'watermark.angle');
      const opacity = num(params.opacity, 1, 'watermark.opacity');
      if (opacity < 0 || opacity > 1) throw new Error('水印不透明度需在 0..1 之间');
      const gapX = num(params.gapX, 0, 'watermark.gapX');
      const gapY = num(params.gapY, 0, 'watermark.gapY');
      const scale = num(params.scale, 1, 'watermark.scale');

      let sprite: { width: number; height: number; data: Uint8ClampedArray };
      let applyScale = 1;
      if (kind === 'text') {
        if (!params.text || !String(params.text).trim()) throw new Error('水印文字不能为空');
        if (!assetsIn.font) throw new Error('文字水印需要字体文件：请通过 assets.font 传入 TTF/OTF 字体数据');
        if (!(assetsIn.font instanceof ArrayBuffer) && !ArrayBuffer.isView(assetsIn.font)) throw new Error('assets.font 需为 ArrayBuffer');
        if (!assetsIn.font.byteLength) throw new Error('字体数据为空');
        const size = num(params.size, 24, 'watermark.size');
        if (!(size > 0 && size <= 4096)) throw new Error('水印字号无效（需在 0..4096 像素之间）');
        const color = parseColor(params.color === undefined ? '#ffffff' : params.color, false, '水印颜色');
        sprite = await coreTextRender(assetsIn.font, String(params.text), size, !!params.bold, !!params.italic, color);
        applyScale = 1; // 文字水印不使用 scale，字号由 size 决定
      } else {
        const img = assetsIn.image;
        if (!img || !img.data || !img.width || !img.height) throw new Error('图片水印需要素材：请通过 assets.image 传入');
        checkDims(img.width, img.height, '水印图片');
        if (img.data.length < img.width * img.height * 4) throw new Error('水印图片数据长度不足');
        sprite = { width: img.width, height: img.height, data: img.data };
        applyScale = scale;
      }
      // 满屏文字水印（tile / stagger）：使用画布中心基准的旋转网格，忽略 x/y 与起始偏移；
      // 单水印与图片水印维持原行为（x/y 为单个中心或平铺起始中心）。
      const fullscreenText = kind === 'text' && mode !== 0;
      const out = await coreWatermarkApply(src, w, h, sprite.data, sprite.width, sprite.height, mode, x, y, gapX, gapY, angle, applyScale, opacity, fullscreenText);
      return makeFrame(frame, w, h, out);
    }

    case 'chroma': {
      const color = parseColor(params.color, false, '抠图颜色');
      const tolerance = num(params.tolerance, 0, 'chroma.tolerance');
      const spill = num(params.spill, 0, 'chroma.spill');
      if (tolerance < 0 || tolerance > 100) throw new Error('色度容差 tolerance 需在 0..100 之间');
      if (spill < 0 || spill > 100) throw new Error('去溢色强度 spill 需在 0..100 之间');
      const mp = parseMaskParams(params);
      const ex = await getCore();
      const a = new Arena(ex);
      try {
        const px = a.put(bytesOf(src));
        const mask = a.raw(w * h);
        check(ex, ex.chroma_key(px, w, h, mask, color[0], color[1], color[2], tolerance, spill));
        runMaskPipeline(ex, a, mask, w, h, mp);
        check(ex, ex.mul_alpha(px, w, h, mask));
        const out = new Uint8ClampedArray(ex.memory.buffer, px, w * h * 4).slice();
        return makeFrame(frame, w, h, out);
      } finally {
        a.release();
      }
    }

    case 'mask': {
      const mp = parseMaskParams(params);
      const ex = await getCore();
      const a = new Arena(ex);
      try {
        const mask = a.raw(w * h);
        const maskView = new Uint8Array(ex.memory.buffer, mask, w * h);
        if (assetsIn.mask) {
          const m = assetsIn.mask;
          if (m.width !== w || m.height !== h) throw new Error('蒙版尺寸（' + m.width + '×' + m.height + '）与图像（' + w + '×' + h + '）不一致');
          if (!m.data || m.data.length < w * h) throw new Error('蒙版数据长度不足');
          maskView.set(m.data.subarray(0, w * h));
        } else {
          for (let i = 0; i < w * h; i++) maskView[i] = src[i * 4 + 3];
        }
        runMaskPipeline(ex, a, mask, w, h, mp);
        const px = a.put(bytesOf(src));
        const outView = new Uint8ClampedArray(ex.memory.buffer, px, w * h * 4);
        const finalMask = new Uint8Array(ex.memory.buffer, mask, w * h);
        const out = new Uint8ClampedArray(w * h * 4);
        out.set(outView);
        for (let i = 0; i < w * h; i++) out[i * 4 + 3] = finalMask[i];
        return makeFrame(frame, w, h, out);
      } finally {
        a.release();
      }
    }

    case 'background': {
      const modeName = params.mode === undefined ? 'transparent' : String(params.mode);
      if (modeName === 'transparent') return cloneFrameNoPixelChange(frame);
      let bg: Uint8ClampedArray;
      if (modeName === 'solid') {
        if (params.color === undefined) throw new Error('background 纯色模式需要 color');
        bg = await coreFillSolid(w, h, parseColor(params.color, true, '背景色'));
      } else if (modeName === 'gradient') {
        if (params.color === undefined || params.color2 === undefined) throw new Error('background 渐变模式需要 color 和 color2');
        const c1 = parseColor(params.color, true, '背景渐变色 color');
        const c2 = parseColor(params.color2, true, '背景渐变色 color2');
        const angle = num(params.angle, 0, 'background.angle');
        bg = await coreFillGradient(w, h, c1, c2, angle);
      } else if (modeName === 'image') {
        const img = assetsIn.image;
        if (!img || !img.data || !img.width || !img.height) throw new Error('图片背景需要素材：请通过 assets.image 传入');
        checkDims(img.width, img.height, '背景图片');
        if (img.data.length < img.width * img.height * 4) throw new Error('背景图片数据长度不足');
        // 等比覆盖（cover），居中裁切
        const k = Math.max(w / img.width, h / img.height);
        let tw = Math.ceil(img.width * k - 1e-6);
        let th = Math.ceil(img.height * k - 1e-6);
        if (tw < w) tw = w;
        if (th < h) th = h;
        checkDims(tw, th, '背景图片缩放');
        const resized = tw === img.width && th === img.height ? new Uint8ClampedArray(img.data) : await coreResize(img.data, img.width, img.height, tw, th, 2);
        const cx = Math.floor((tw - w) / 2);
        const cy = Math.floor((th - h) / 2);
        bg = cx === 0 && cy === 0 && tw === w && th === h ? resized : await coreCropRotate(resized, tw, th, cx, cy, w, h, 0);
      } else if (modeName === 'blur') {
        const blur = num(params.blur, NaN, 'background.blur');
        if (!(blur > 0 && blur <= 512)) throw new Error('background.blur 模糊半径无效（0..512 像素）');
        bg = await coreBlurRgba(src, w, h, blur);
      } else {
        throw new Error('不支持的背景模式：' + modeName + '（可选 transparent、solid、gradient、image、blur）');
      }
      // 原图叠加到背景之上
      const out = new Uint8ClampedArray(bg);
      await coreComposite(out, w, h, src, w, h, 0, 0, 1);
      return makeFrame(frame, w, h, out);
    }

    case 'exif': {
      const setIn = params.set === undefined ? {} : params.set;
      if (setIn === null || typeof setIn !== 'object' || Array.isArray(setIn)) throw new Error('exif.set 需为键值对象');
      const removeIn = params.remove === undefined ? [] : params.remove;
      if (!Array.isArray(removeIn)) throw new Error('exif.remove 需为字符串数组');
      const privacy = !!params.privacy;
      const fields = await getExifFields();
      const canon = (name: string) => (name === 'ISO' ? 'ISOSpeedRatings' : name);
      const set: Record<string, string> = {};
      for (const [k, v] of Object.entries(setIn)) {
        const c = canon(k);
        if (!fields.has(c)) throw new Error('不支持的 EXIF 字段：' + k);
        if (typeof v !== 'string' && typeof v !== 'number') throw new Error('EXIF 字段 ' + k + ' 的值需为字符串');
        set[c] = String(v);
      }
      const remove: string[] = [];
      for (const r of removeIn) {
        const name = String(r);
        if (name === 'GPS') {
          remove.push(name);
          continue;
        }
        const c = canon(name);
        if (!fields.has(c)) throw new Error('不支持的 EXIF 字段：' + name);
        remove.push(c);
      }
      const extra = (frame.extra && typeof frame.extra === 'object' ? (frame.extra as any) : {}) as Record<string, any>;
      const prevExif: Uint8Array = extra.exif instanceof Uint8Array ? extra.exif : new Uint8Array(0);
      const newTiff = await coreExifApply(prevExif, set, remove, privacy);
      const newMeta = await coreExifRead(newTiff);
      const newExtra = { ...extra };
      if (Object.keys(newMeta).length > 0) newExtra.exif = newTiff;
      else delete newExtra.exif;
      let dpi = frame.dpi;
      if (newMeta.XResolution !== undefined) {
        const xr = parseFloat(newMeta.XResolution);
        if (Number.isFinite(xr) && xr > 0) {
          const unit = newMeta.ResolutionUnit !== undefined ? parseInt(newMeta.ResolutionUnit, 10) : 2;
          dpi = Math.max(1, Math.round(unit === 3 ? xr * 2.54 : xr));
        }
      }
      return makeFrame(frame, w, h, frame.data, { meta: newMeta, dpi, extra: Object.keys(newExtra).length ? newExtra : undefined });
    }

    default:
      throw new Error('不支持的操作类型：' + String(type));
  }
}

// ---------------------------------------------------------------------------
// encode
// ---------------------------------------------------------------------------

/** PNG IDAT 重压（压缩等级 0..9）：完全在 Rust WASM 内（miniz_oxide）解压/重压/重建。 */
async function corePngRecompress(png: Uint8Array, level: number): Promise<Uint8Array> {
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(png);
    const meta = a.raw(8);
    const lv = Math.max(0, Math.min(9, Math.round(Number.isFinite(level) ? level : 6)));
    const rc = ex.png_recompress(s, png.length, lv, meta) as number;
    if (rc < 0) throw new Error(outText(ex) || 'PNG 压缩失败');
    const dv = new DataView(ex.memory.buffer, meta, 8);
    const len = dv.getUint32(0, true);
    const cap = dv.getUint32(4, true);
    try {
      return new Uint8Array(ex.memory.buffer, rc, len).slice();
    } finally {
      ex.png_free(rc, len, cap);
    }
  } finally {
    a.release();
  }
}

function normalizeEncodeOptions(opts: EncodeOptions): Required<EncodeOptions> {
  const o = opts || ({} as EncodeOptions);
  const format = o.format;
  if (!['jpeg', 'png', 'webp', 'avif', 'bmp'].includes(format as string)) {
    throw new Error('不支持的输出格式：' + String(format));
  }
  const quality = num(o.quality, 80, 'quality');
  if (quality < 1 || quality > 100) throw new Error('质量 quality 需在 1..100 之间');
  const compression = intParam(o.compression, 6, 'compression');
  if (compression < 0 || compression > 9) throw new Error('压缩级别 compression 需在 0..9 之间（PNG）');
  const fill = o.fill === undefined ? '#ffffff' : String(o.fill);
  parseColor(fill, true, 'encode.fill');
  return {
    format,
    quality,
    compression,
    lossless: !!o.lossless,
    fill,
    metadata: o.metadata === undefined ? true : !!o.metadata,
    icc: o.icc === undefined ? true : !!o.icc,
  };
}

export async function encode(frame: Frame, opts: EncodeOptions): Promise<Blob> {
  checkFrame(frame);
  const o = normalizeEncodeOptions(opts);
  const { width, height } = frame;
  const meta = frame.meta || {};
  const extra = (frame.extra && typeof frame.extra === 'object' ? (frame.extra as any) : {}) as Record<string, any>;
  const dpi = Number.isFinite(frame.dpi) && frame.dpi > 0 ? frame.dpi : 72;

  // 元数据准备：EXIF 在 WASM 中生成；ICC 直接取原始配置
  const icc: Uint8Array | undefined = o.icc && extra.icc instanceof Uint8Array && extra.icc.length ? extra.icc : undefined;
  let tiff: Uint8Array | undefined;
  if (o.metadata) {
    const hasExif = (extra.exif instanceof Uint8Array && extra.exif.length > 0) || Object.keys(meta).length > 0;
    if (hasExif) {
      tiff = await coreExifFinalize(extra.exif instanceof Uint8Array ? extra.exif : undefined, meta, dpi, width, height);
      if (!tiff.length) tiff = undefined;
    }
  }
  const embedDpi = o.metadata ? dpi : 0;

  if (o.format === 'jpeg') {
    const fill = o.fill === 'transparent' ? ([255, 255, 255, 255] as Rgba) : parseColor(o.fill, true, 'encode.fill');
    let flat = frame.data;
    const needsFlatten = (() => {
      for (let i = 3; i < flat.length; i += 4) if (flat[i] !== 255) return true;
      return false;
    })();
    if (needsFlatten) flat = await coreFlatten(frame.data, width, height, fill);
    else flat = new Uint8ClampedArray(frame.data);
    let out: Uint8Array = new Uint8Array(await jpegEncode({ width, height, data: flat } as any, { quality: o.quality }));
    out = await coreEmbed(out, 1, tiff, icc, embedDpi);
    return toBlob(out, MIME.jpeg);
  }

  if (o.format === 'png') {
    const rgba = new Uint8ClampedArray(frame.data);
    let out: Uint8Array = new Uint8Array(await pngEncode({ width, height, data: rgba } as any));
    out = await corePngRecompress(out, o.compression);
    out = await coreEmbed(out, 2, tiff, icc, embedDpi);
    return toBlob(out, MIME.png);
  }

  if (o.format === 'webp') {
    const rgba = new Uint8ClampedArray(frame.data);
    const eopts = o.lossless ? { lossless: 1, quality: 100, exact: 1 } : { quality: o.quality };
    let out: Uint8Array = new Uint8Array(await webpEncode({ width, height, data: rgba } as any, eopts as any));
    out = await coreEmbed(out, 3, tiff, icc, 0);
    return toBlob(out, MIME.webp);
  }

  if (o.format === 'avif') {
    // AVIF 编码器（@jsquash/avif）不提供元数据嵌入能力：metadata/icc 对 AVIF 输出不生效（见 README 限制说明）
    const rgba = new Uint8ClampedArray(frame.data);
    const out = new Uint8Array(await avifEncode({ width, height, data: rgba } as any, { quality: o.quality, lossless: o.lossless } as any));
    return toBlob(out, MIME.avif);
  }

  // bmp
  const fill = o.fill === 'transparent' ? ([255, 255, 255, 255] as Rgba) : parseColor(o.fill, true, 'encode.fill');
  let flat = frame.data;
  let opaque = true;
  for (let i = 3; i < flat.length; i += 4) {
    if (flat[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (!opaque) flat = await coreFlatten(frame.data, width, height, fill);
  const bytes = await coreBmpEncode(flat, width, height, embedDpi);
  return toBlob(bytes, MIME.bmp);
}

// ---------------------------------------------------------------------------
// 蒙版读写与 alpha 提取
// ---------------------------------------------------------------------------

export async function readMask(file: Blob): Promise<Mask> {
  const frame = await decode(file);
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(frame.data));
    check(ex, ex.mask_from_rgba(s, frame.width, frame.height, 0));
    return { width: frame.width, height: frame.height, data: new Uint8Array(outBytes(ex)) };
  } finally {
    a.release();
  }
}

export async function writeMask(mask: Mask): Promise<Blob> {
  if (!mask || !mask.data) throw new Error('蒙版数据无效');
  checkDims(mask.width, mask.height, '蒙版');
  if (mask.data.length < mask.width * mask.height) throw new Error('蒙版数据长度不足');
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const m = a.put(mask.data.subarray(0, mask.width * mask.height));
    check(ex, ex.mask_png_encode(m, mask.width, mask.height, 6));
    return toBlob(outBytes(ex), 'image/png');
  } finally {
    a.release();
  }
}

export async function alpha(frame: Frame): Promise<Mask> {
  checkFrame(frame);
  const ex = await getCore();
  const a = new Arena(ex);
  try {
    const s = a.put(bytesOf(frame.data));
    check(ex, ex.mask_extract_alpha(s, frame.width, frame.height));
    const data = new Uint8Array(outBytes(ex));
    return { width: frame.width, height: frame.height, data };
  } finally {
    a.release();
  }
}
