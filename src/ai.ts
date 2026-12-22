import * as ort from 'onnxruntime-web/webgpu'
import { readModel } from './modelFiles'
import { isBriaFP16, isBriaFP32, prepareBria, sha256Hex } from './bria'
import type { Raster, Mask } from '../wasm'

// 'fp16' is the shipped mixed-precision release (FP16 weights, FP32 graph I/O
// and Resize). 'fp32' keeps the previous official release runnable.
export type Precision = 'fp16' | 'fp32'

const samFiles = {
  fp16: { encoder: 'vision_encoder_fp16.onnx', decoder: 'prompt_encoder_mask_decoder_fp16.onnx' },
  fp32: { encoder: 'vision_encoder.onnx', decoder: 'prompt_encoder_mask_decoder.onnx' },
}
const briaFiles: Record<Precision, string> = { fp16: 'model_fp16.onnx', fp32: 'model.onnx' }
// Official onnx-community/sam2.1-hiera-tiny-ONNX FP16 release (revision b9034919).
const samFP16 = {
  'vision_encoder_fp16.onnx': { bytes: 314925, sha256: '7773e79d589dada8e1e630cc7eb18b17b2c5b4faeb1eaab5ebf9df618ecbd50a' },
  'vision_encoder_fp16.onnx_data': {
    bytes: 67005504,
    sha256: 'a4dd3759e9b6a476d991fb3493787992e78777e51462695e1bede71ae258103e',
  },
  'prompt_encoder_mask_decoder_fp16.onnx': {
    bytes: 229799,
    sha256: '00ac7200451f246e8307aa1a1648113f47dc45625738406403a0e6b86c69fc55',
  },
  'prompt_encoder_mask_decoder_fp16.onnx_data': {
    bytes: 10454016,
    sha256: '027b457a53f5bd76bb401c59555448451d04b4eab6d2f6a6758406b40133ee2c',
  },
} as Record<string, { bytes: number; sha256: string }>

const sessions = new Map<string, ort.InferenceSession>()
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'

async function verified(name: string, bytes: Uint8Array<ArrayBuffer>) {
  const spec = samFP16[name]
  if (!spec) return bytes
  if (bytes.length !== spec.bytes || (await sha256Hex(bytes)) !== spec.sha256)
    throw Error(
      name + ' 校验失败：应为官方 SAM 2.1 Tiny FP16 文件（' + spec.bytes + ' 字节）。请在模型管理中重新导入。',
    )
  return bytes
}

async function create(options: ort.InferenceSession.SessionOptions, bytes: Uint8Array) {
  try {
    return await ort.InferenceSession.create(bytes, options)
  } catch (e) {
    throw Error('WebGPU 模型加载失败：' + (e instanceof Error ? e.message : String(e)))
  }
}

async function createSam(name: string, cached: () => void) {
  const model = await verified(name, (await readModel(name, cached))!)
  const path = name + '_data'
  const data = await verified(path, (await readModel(path, cached))!)
  return create(
    { executionProviders: ['webgpu'], externalData: [{ path, data }] },
    model,
  )
}

async function createBria(precision: Precision, cached: () => void) {
  const name = briaFiles[precision]
  const model = await readModel(name, cached)
  const official = precision === 'fp16' ? await isBriaFP16(model!) : await isBriaFP32(model!)
  if (precision === 'fp16' && !official)
    throw Error('RMBG-2.0 FP16 权重校验失败：model_fp16.onnx 应为官方版本（513,576,499 字节）。请在模型管理中重新导入。')
  if (official) {
    const prepared = prepareBria(model!)
    return create(
      { executionProviders: [{ name: 'webgpu', forceCpuNodeNames: prepared.forceCpuNodeNames }] },
      prepared.bytes,
    )
  }
  // Other BRIA releases keep their own layout; external data is optional.
  const path = name + '_data',
    data = await readModel(path, cached, true)
  return create(
    { executionProviders: ['webgpu'], externalData: data ? [{ path, data }] : undefined },
    model!,
  )
}

async function dispose(names: string[]) {
  for (const name of names) {
    const session = sessions.get(name)
    if (!session) continue
    sessions.delete(name)
    try {
      await session.release()
    } catch {}
  }
}

// Switching precision releases the other precision's sessions so two RMBG
// graphs (FP32 ~1 GB) never stay resident together.
async function samSessions(precision: Precision, cached: () => void) {
  const other = samFiles[precision === 'fp16' ? 'fp32' : 'fp16']
  const stale = [other.encoder, other.decoder].filter((name) => sessions.has(name))
  if (stale.length) {
    releaseImage()
    await dispose(stale)
  }
  const { encoder, decoder } = samFiles[precision]
  if (!sessions.has(encoder)) sessions.set(encoder, await createSam(encoder, cached))
  if (!sessions.has(decoder)) sessions.set(decoder, await createSam(decoder, cached))
  return { enc: sessions.get(encoder)!, dec: sessions.get(decoder)! }
}

async function briaSession(precision: Precision, cached: () => void) {
  const stale = briaFiles[precision === 'fp16' ? 'fp32' : 'fp16']
  if (sessions.has(stale)) await dispose([stale])
  const name = briaFiles[precision]
  if (!sessions.has(name)) sessions.set(name, await createBria(precision, cached))
  return sessions.get(name)!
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
let last: Raster,
  embeddings: Record<string, ort.Tensor>,
  embeddingEncoder: ort.InferenceSession | undefined
export function releaseImage() {
  last = undefined
  embeddingEncoder = undefined
  if (embeddings) for (const t of Object.values(embeddings)) t.dispose()
  embeddings = undefined
}
async function requireWebGPU() {
  if (!isSecureContext) throw Error('WebGPU 需要 HTTPS 或 localhost。')
  const gpu = (navigator as any).gpu
  if (!gpu) throw Error('当前浏览器不支持 WebGPU。请使用支持 WebGPU 的浏览器并开启硬件加速。')
  let adapter: any
  try {
    adapter = await gpu.requestAdapter()
  } catch (e) {
    throw Error('请求 WebGPU 适配器失败：' + (e instanceof Error ? e.message : String(e)))
  }
  if (!adapter) throw Error('未检测到 WebGPU 适配器。请开启硬件加速并使用支持 WebGPU 的浏览器。')
}
export async function infer(
  kind: string,
  f: Raster,
  p: Record<string, any>,
  progress: (s: string) => void,
  cached: () => void,
  precision: Precision = 'fp16',
): Promise<Mask> {
  if (precision !== 'fp16' && precision !== 'fp32') throw Error('不支持的模型精度：' + precision)
  await requireWebGPU()
  const { width, height } = f
  let output: ort.Tensor,
    channel = 0
  if (kind === 'sam') {
    const { enc, dec } = await samSessions(precision, cached)
    if (last !== f || embeddingEncoder !== enc) {
      progress('SAM 2.1 Tiny 正在提取特征')
      releaseImage()
      embeddings = await enc.run({ pixel_values: input(f) })
      last = f
      embeddingEncoder = enc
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
    const model = await briaSession(precision, cached)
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
