// Drives src/ai.ts infer() exactly as the production Worker calls it, inside a
// module Worker, for FP16 and FP32 precision on both models.
import { infer, releaseImage, type Precision } from '../../src/ai'
import type { Raster } from '../../wasm'

const rasters = new Map<string, Raster>()
function raster(name: string) {
  const hit = rasters.get(name)
  if (hit) return hit
  const size = 512,
    canvas = new OffscreenCanvas(size, size),
    c = canvas.getContext('2d')!
  c.fillStyle = '#f5f2ea'
  c.fillRect(0, 0, size, size)
  if (name === 'circle') {
    c.fillStyle = '#c61904'
    c.beginPath()
    c.arc(237, 253, 136, 0, Math.PI * 2)
    c.fill()
  } else {
    c.fillStyle = '#125a7a'
    c.beginPath()
    c.arc(300, 200, 110, 0, Math.PI * 2)
    c.fill()
    c.fillStyle = '#e0a020'
    c.fillRect(90, 320, 150, 110)
  }
  const image = c.getImageData(0, 0, size, size)
  const value: Raster = { width: size, height: size, data: image.data }
  rasters.set(name, value)
  return value
}

function digest(bytes: Uint8Array) {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function summarize(mask: { width: number; height: number; data: Uint8Array }, ms: number, progress: string[]) {
  let foreground = 0,
    sum = 0
  for (const v of mask.data) {
    sum += v
    if (v > 127) foreground++
  }
  const at = (x: number, y: number) => mask.data[y * mask.width + x]
  return {
    ms: Math.round(ms),
    width: mask.width,
    height: mask.height,
    center: at(mask.width >> 1, mask.height >> 1),
    corner: at(0, 0),
    foreground,
    sum,
    digest: digest(mask.data),
    progress,
  }
}

type GpuMode = 'missing' | 'no-adapter' | 'throws'
async function withWebGPU(mode: GpuMode, call: () => Promise<unknown>) {
  const proto = Object.getPrototypeOf(navigator)
  const own = Object.getOwnPropertyDescriptor(navigator, 'gpu')
  const inherited = Object.getOwnPropertyDescriptor(proto, 'gpu')
  const fake =
    mode === 'missing'
      ? undefined
      : mode === 'no-adapter'
        ? { requestAdapter: async () => null }
        : {
            requestAdapter: async () => {
              throw new Error('模拟适配器失败')
            },
          }
  Object.defineProperty(navigator, 'gpu', { value: fake, configurable: true })
  try {
    await call()
    return { message: null }
  } catch (e) {
    return { message: e instanceof Error ? e.message : String(e) }
  } finally {
    if (own) Object.defineProperty(navigator, 'gpu', own)
    else delete (navigator as any).gpu
    if (inherited && !Object.getOwnPropertyDescriptor(proto, 'gpu')) Object.defineProperty(proto, 'gpu', inherited)
  }
}

async function run(m: any) {
  const progress: string[] = []
  const note = (s: string) => progress.push(s)
  if (m.action === 'sam') {
    const f = raster(m.raster || 'circle'),
      prompt = m.prompt === 'box' ? { box: [95, 95, 378, 406], points: [] } : { points: [[220, 220, 1], [476, 480, 0]] }
    const t0 = performance.now()
    const mask = await infer('sam', f, prompt, note, () => {}, m.precision as Precision)
    return summarize(mask, performance.now() - t0, progress)
  }
  if (m.action === 'bria') {
    const f = raster(m.raster || 'circle')
    const t0 = performance.now()
    const mask = await infer('bria', f, {}, note, () => {}, m.precision as Precision)
    return summarize(mask, performance.now() - t0, progress)
  }
  if (m.action === 'releaseImage') {
    releaseImage()
    return { released: true }
  }
  if (m.action === 'webgpu') {
    return withWebGPU(m.mode as GpuMode, () =>
      infer('sam', raster('circle'), { points: [[220, 220, 1]] }, note, () => {}, 'fp16'),
    )
  }
  throw Error('unknown action ' + m.action)
}

self.onmessage = async ({ data }) => {
  try {
    const result = await run(data)
    self.postMessage({ id: data.id, ok: true, result })
  } catch (e) {
    self.postMessage({ id: data.id, ok: false, error: e instanceof Error ? e.message : String(e) })
  }
}
