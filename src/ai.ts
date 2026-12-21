import * as ort from 'onnxruntime-web/webgpu'
import { get, set, localRoot } from './storage.ts'
import { binaryResponse, modelURL } from './modelFiles'
import { isBriaFP32, prepareBria } from './bria'
import type { Raster, Mask } from '../wasm'

const sessions = new Map<string, ort.InferenceSession>()
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'
async function resource(name: string, cached: () => void, optional = false) {
  const local = await get<Blob>('model:' + name)
  if (local?.size && !local.type.includes('html')) return new Uint8Array(await local.arrayBuffer())
  if (!localRoot) {
    if (optional) return
    throw Error('缺少 ' + name + '。请在模型管理中导入授权的本地 ONNX 文件。')
  }
  const r = await fetch(modelURL(name), { redirect: 'error' }).catch(() => null)
  if (!r || !binaryResponse(r)) {
    if (!optional && (!r || r.status >= 500)) throw Error('读取模型失败，请检查网络或挂载目录。')
    if (optional) return
    throw Error('缺少 ' + name + '。请在模型管理中导入授权的 ONNX 文件，或挂载 /models。')
  }
  const blob = await r.blob()
  try {
    await set('model:' + name, blob)
    cached()
  } catch {
    console.warn('模型空间不足，本次仅从挂载目录读取')
  }
  return new Uint8Array(await blob.arrayBuffer())
}
async function session(name: string, cached: () => void) {
  if (sessions.has(name)) return sessions.get(name)!
  const model = await resource(name, cached),
    path = name + '_data'
  const bria = name === 'model.onnx' && (await isBriaFP32(model!)) ? prepareBria(model!) : undefined
  const data = bria ? undefined : await resource(path, cached, name === 'model.onnx')
  const s = await ort.InferenceSession.create(bria?.bytes ?? model!, {
    executionProviders: bria ? [{ name: 'webgpu', forceCpuNodeNames: bria.forceCpuNodeNames }] : ['webgpu'],
    externalData: data ? [{ path, data }] : undefined,
  })
  sessions.set(name, s)
  return s
}
function input(f: Raster) {
  const size = 1024,
    n = size * size
  const src = new OffscreenCanvas(f.width, f.height),
    dst = new OffscreenCanvas(size, size)
  src
    .getContext('2d')!
    .putImageData(new ImageData(f.data as Uint8ClampedArray<ArrayBuffer>, f.width, f.height), 0, 0)
  const c = dst.getContext('2d')!
  c.drawImage(src, 0, 0, size, size)
  src.width = 1
  const bytes = c.getImageData(0, 0, size, size).data
  const array = new Float32Array(3 * n)
  for (let k = 0; k < 3; k++) {
    const mean = [0.485, 0.456, 0.406][k],
      sd = [0.229, 0.224, 0.225][k]
    for (let i = 0; i < n; i++) array[k * n + i] = (bytes[i * 4 + k] / 255 - mean) / sd
  }
  return new ort.Tensor('float32', array, [1, 3, size, size])
}
let last: Raster, embeddings: Record<string, ort.Tensor>
export function releaseImage() {
  last = undefined
  if (embeddings) for (const t of Object.values(embeddings)) t.dispose()
  embeddings = undefined
}
export async function infer(
  kind: string,
  f: Raster,
  p: Record<string, any>,
  progress: (s: string) => void,
  cached: () => void,
): Promise<Mask> {
  if (!isSecureContext) throw Error('WebGPU 需要 HTTPS 或 localhost。')
  if (!(await (navigator as any).gpu?.requestAdapter()))
    throw Error('未检测到 WebGPU 适配器。请开启硬件加速并使用支持 WebGPU 的浏览器。')
  const { width, height } = f
  let output: ort.Tensor,
    channel = 0
  if (kind === 'sam') {
    const enc = await session('vision_encoder.onnx', cached),
      dec = await session('prompt_encoder_mask_decoder.onnx', cached)
    if (last !== f) {
      progress('SAM 2.1 Tiny 正在提取特征')
      releaseImage()
      embeddings = await enc.run({ pixel_values: input(f) })
      last = f
    }
    progress('SAM 2.1 Tiny 正在生成蒙版')
    const pts = p.points as number[][],
      box = p.box as number[] | undefined
    const coords = (a: number[]) => a.map((v, i) => (v * 1024) / (i % 2 ? height : width))
    const r = await dec.run({
      ...embeddings,
      input_points: new ort.Tensor('float32', Float32Array.from(coords(pts.flatMap((q) => q.slice(0, 2)))), [
        1,
        1,
        pts.length,
        2,
      ]),
      input_labels: new ort.Tensor(
        'int64',
        BigInt64Array.from(pts, (q) => BigInt(q[2])),
        [1, 1, pts.length],
      ),
      input_boxes: new ort.Tensor('float32', Float32Array.from(box ? coords(box) : []), [1, box ? 1 : 0, 4]),
    })
    const scores = Array.from(r.iou_scores.data as Float32Array)
    channel = scores.indexOf(Math.max(...scores))
    output = r.pred_masks
  } else {
    const model = await session('model.onnx', cached)
    progress('BRIA RMBG-2.0 正在生成蒙版')
    const r = await model.run({ [model.inputNames[0]]: input(f) })
    output = r[model.outputNames[0]]
  }
  const [h, w] = output.dims.slice(-2),
    values = output.data as Float32Array
  const data = new Uint8Array(width * height)
  if (!Number.isFinite(values[channel * w * h])) throw Error('模型输出无效，请检查权重和 WebGPU 兼容性。')
  let logits = kind === 'sam'
  if (!logits)
    for (const v of values)
      if (v > 1 || v < 0) {
        logits = true
        break
      }
  const src = new OffscreenCanvas(w, h),
    dst = new OffscreenCanvas(width, height)
  const rgba = new ImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const v = values[channel * w * h + i]
    rgba.data[i * 4 + 3] = 255 * (logits ? 1 / (1 + Math.exp(-v)) : v)
  }
  src.getContext('2d')!.putImageData(rgba, 0, 0)
  const ctx = dst.getContext('2d')!
  ctx.drawImage(src, 0, 0, width, height)
  const up = ctx.getImageData(0, 0, width, height).data
  for (let i = 0; i < data.length; i++) data[i] = up[4 * i + 3]
  return { width, height, data }
}
