import { decode, apply, encode, alpha, writeMask, readMask, type Frame, type Assets } from '../wasm'
import { availability, inspectFiles, namesFor } from './modelFiles'
import { get } from './storage.ts'
import { resolve, type Size } from './model'
import type { Job } from './renderQueue'
const report = (m: any, transfer: Transferable[] = []) => self.postMessage(m, { transfer })
const MB = 1024 * 1024
const fontCache = new Map<string, ArrayBuffer>()
async function fontData(family: string) {
  if (fontCache.has(family)) return fontCache.get(family)
  const url =
    family === 'serif'
      ? new URL('./fonts/NotoSerifSC.ttf', import.meta.url)
      : new URL('./fonts/NotoSansSC.ttf', import.meta.url)
  const response = await fetch(url)
  if (!response.ok) throw Error('本地字体加载失败。')
  const data = await response.arrayBuffer()
  fontCache.set(family, data)
  return data
}
const cache = new Map<number, Frame>()
// A record per processed step keeps its local parameters and dimensions. A prefix
// remains valid only while every upstream specification matches the last run.
const known: { spec: string; stage: ReturnType<typeof info> }[] = []
let original: Frame | undefined, sourceKey: string
let image: { id: string; frame: Frame } | undefined
let font: { id: string; data: ArrayBuffer } | undefined
let releaseFeatures: (() => void) | undefined
// Frame pixels are immutable. ImageData can use the existing array directly.
function bitmapOf(f: Frame) {
  return createImageBitmap(new ImageData(f.data as Uint8ClampedArray<ArrayBuffer>, f.width, f.height))
}
const size = (f: Frame): Size => ({ width: f.width, height: f.height, dpi: f.dpi })
function guard(w: number, h: number) {
  if (!Number.isFinite(w * h) || w < 1 || h < 1 || w * h > 24000000 || Math.max(w, h) > 16384)
    throw Error('尺寸超出预算。单边不超过 16,384 px，总面积不超过 2,400 万像素。')
}
const info = (f: Frame) => ({ ...size(f), meta: f.meta })
async function asset(key: string) {
  const file = await get<Blob>('asset:' + key)
  if (!file) throw Error('本地缺少资源，请重新选择文件。')
  return file
}
// Prefer the last expensive AI output over downstream renders if two large
// frames would exceed the budget. The source itself is separate from this LRU.
function retain(key: number, f: Frame, pinned: number) {
  cache.delete(key)
  cache.set(key, f)
  let bytes = cache.get(pinned)?.data.byteLength ?? 0
  for (const [k, v] of [...cache.entries()].reverse()) {
    if (k === pinned) continue
    if (bytes + v.data.byteLength > 144 * MB) cache.delete(k)
    else bytes += v.data.byteLength
  }
  for (const k of cache.keys()) {
    if (cache.size <= 32) break
    if (k !== pinned) cache.delete(k)
  }
}
async function run(j: Job) {
  const { seq, file, nodes, end } = j
  const progress = (status: string) => report({ seq, status })
  if (!original || sourceKey !== j.key) {
    progress('正在解码')
    cache.clear()
    original = undefined
    image = font = undefined
    releaseFeatures?.()
    known.length = 0
    if (file.size > 120 * MB) throw Error('输入文件超过 120 MB。')
    const f = await decode(file)
    guard(f.width, f.height)
    original = f
    sourceKey = j.key
  }
  if (j.initial && end && !j.output && !j.mask) {
    const bitmap = await bitmapOf(original)
    report({ seq, decoded: info(original), bitmap }, [bitmap])
  }
  let f = original,
    hits = 0
  if (image && !nodes.some((n) => n.enabled && n.p.imageId === image.id)) image = undefined
  if (font && !nodes.some((n) => n.enabled && n.p.fontId === font.id)) font = undefined
  if (!nodes.some((n) => n.enabled && n.type === 'sam')) releaseFeatures?.()
  const stages = [info(f)]
  const specs = nodes.map((n) => (n.enabled ? JSON.stringify([n.type, n.p, j.models?.[n.type]]) : 'off'))
  const pinned = nodes.findLastIndex(
    (n, i) => i < end && n.enabled && (n.type === 'bria' || n.type === 'sam'),
  )
  let prefix = 0
  while (prefix < known.length && prefix < specs.length && known[prefix].spec === specs[prefix]) prefix++
  known.length = prefix
  for (const i of cache.keys()) if (i >= prefix) cache.delete(i)
  // Starting at the latest retained frame also avoids recomputing evicted
  // earlier stages when a large graph has exceeded the cache budget.
  let start = Math.min(end, prefix)
  while (start > 0 && !cache.has(start - 1)) start--
  if (start) {
    f = cache.get(start - 1)!
    hits = start
    stages.push(...known.slice(0, start).map((s) => s.stage))
  }
  for (let index = start; index < end; index++) {
    const n = nodes[index]
    if (n.enabled) {
      const nodeId = n.id
      const nodeProgress = (status: string, label = '正在处理…') => report({ seq, status, nodeId, label })
      nodeProgress(index + 1 + ' / ' + end + '　' + n.name)
      try {
        const p = resolve(n, f, file.name, j.date)
        if (['resize', 'canvas', 'crop', 'dpi'].includes(n.type) && p.width != null) guard(p.width, p.height)
        if (n.type === 'rotate') {
          const a = (p.angle * Math.PI) / 180,
            c = Math.abs(Math.cos(a)),
            s = Math.abs(Math.sin(a))
          guard(Math.round(c * f.width + s * f.height), Math.round(c * f.height + s * f.width))
        }
        const assets: Assets = {}
        if (p.imageId && (p.mode === 'image' || p.kind === 'image')) {
          if (image?.id !== p.imageId) image = { id: p.imageId, frame: await decode(await asset(p.imageId)) }
          assets.image = image.frame
        }
        if (p.kind === 'text') {
          if (p.fontId && font?.id !== p.fontId)
            font = { id: p.fontId, data: await (await asset(p.fontId)).arrayBuffer() }
          assets.font = p.fontId ? font.data : await fontData(p.font)
        }
        if ((p.mode === 'image' || p.kind === 'image') && !assets.image)
          throw Error('请先在属性面板选择一张素材图片。')
        if (n.type === 'mask' && p.maskId) assets.mask = await readMask(await asset(p.maskId))
        const ai = n.type === 'bria' || n.type === 'sam' ? n.type : undefined
        if (ai && (n.type === 'bria' || p.box || p.points?.length)) {
          // Never start a large transfer for a partial model.
          nodeProgress('检查模型中…', '检查模型中…')
          const pref = j.models?.[ai] ?? 'auto'
          const names = namesFor(ai, pref)
          const state = availability(ai, await inspectFiles(names), pref)
          if (state.state !== 'ready') {
            const reason =
              state.precision.toUpperCase() + ' · ' + state.text + '　' + (state.missing ?? names).join('、')
            report({
              seq,
              nodeId,
              reason,
              modelIssue: ai,
              error: '第 ' + (index + 1) + ' 步「' + n.name + '」　' + reason,
            })
            return
          }
          nodeProgress('正在载入本地模型', state.precision.toUpperCase() + ' · 正在加载模型…')
          const { infer, releaseImage } = await import('./ai')
          releaseFeatures = releaseImage
          assets.mask = await infer(
            n.type,
            f,
            p,
            nodeProgress,
            () => report({ seq, modelsChanged: true }),
            state.precision,
          )
        }
        f = await apply(f, ai ? 'mask' : n.type, p, assets)
        guard(f.width, f.height)
        retain(index, f, pinned)
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        report({ seq, nodeId, reason, error: '第 ' + (index + 1) + ' 步「' + n.name + '」　' + reason })
        return
      }
    }
    known[index] = { spec: specs[index], stage: info(f) }
    stages.push(known[index].stage)
  }
  const common = {
    seq,
    stages,
    hits,
    cacheMB: Math.ceil([...cache.values()].reduce((sum, v) => sum + v.data.byteLength, 0) / MB),
  }
  if (j.mask) {
    const blob = await writeMask(await alpha(f))
    report({ ...common, blob })
  } else if (j.output) {
    const opts = { ...j.output }
    const target = opts.target * 1024
    const doEncode = async (quality: number) => {
      progress('正在编码 ' + opts.format.toUpperCase() + '　' + quality)
      return encode(f, { ...opts, quality })
    }
    let quality = opts.quality,
      blob = await doEncode(quality)
    if (target && blob.size > target && !opts.lossless && ['jpeg', 'webp', 'avif'].includes(opts.format)) {
      let lo = 1,
        hi = quality - 1
      while (lo <= hi) {
        const q = Math.floor((hi + lo) / 2),
          trial = await doEncode(q)
        if ((trial.size < blob.size && blob.size > target) || (trial.size <= target && q > quality)) {
          blob = trial
          quality = q
        }
        if (trial.size <= target) lo = q + 1
        else hi = q - 1
      }
    }
    report({ ...common, blob, quality, signature: opts.signature })
  } else {
    const bitmap = await bitmapOf(f)
    report({ ...common, bitmap }, [bitmap])
  }
}
// The main thread admits one job at a time, including export and mask work.
self.onmessage = async ({ data }) => {
  try {
    await run(data)
  } catch (e) {
    report({ seq: data.seq, error: e instanceof Error ? e.message : String(e) })
  }
}
