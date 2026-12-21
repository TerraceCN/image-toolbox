import { get, localRoot } from './storage.ts'

export const required = {
  sam: [
    'vision_encoder.onnx',
    'vision_encoder.onnx_data',
    'prompt_encoder_mask_decoder.onnx',
    'prompt_encoder_mask_decoder.onnx_data',
  ],
  bria: ['model.onnx'],
}
export type ModelKind = keyof typeof required
export const modelNames = [...required.sam, ...required.bria, 'model.onnx_data']
export type Availability = 'cached' | 'mounted' | 'missing' | 'unknown'
export type Files = Record<string, Availability>
export const modelURL = (name: string) =>
  localRoot ? import.meta.env.BASE_URL + 'models/' + name : undefined

// Caddy may omit Content-Type for ONNX. Never accept a static HTML fallback.
export function binaryResponse(r: Response) {
  const mime = r.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  return (
    r.status === 200 &&
    !r.redirected &&
    (!mime || ['application/octet-stream', 'application/onnx', 'application/x-onnx'].includes(mime))
  )
}

async function inspect(name: string, signal?: AbortSignal): Promise<Availability> {
  try {
    // IndexedDB returns a Blob handle. Inspect its metadata only, never its bytes.
    const file = await get<Blob>('model:' + name)
    if (file instanceof Blob && file.size && !file.type.includes('html')) return 'cached'
    if (!localRoot) return 'missing'
    const timeout = AbortSignal.timeout(5000)
    const r = await fetch(modelURL(name), {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (r.status === 404 || r.status === 410) return 'missing'
    if (r.status !== 200) return 'unknown'
    if (!binaryResponse(r) || r.headers.get('content-length') === '0') return 'missing'
    return Number(r.headers.get('content-length')) > 0 ? 'mounted' : 'unknown'
  } catch {
    return 'unknown'
  }
}

export async function inspectFiles(names: string[], signal?: AbortSignal): Promise<Files> {
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await inspect(name, signal)])))
}

export function availability(kind: ModelKind, files: Files) {
  const names = required[kind]
  const missing = names.filter((name) => files[name] === 'missing')
  const unknown = names.some((name) => files[name] === 'unknown')
  const cached = names.filter((name) => files[name] === 'cached').length
  if (names.some((name) => !files[name])) return { state: 'checking', text: '检查模型中…' }
  if (missing.length)
    return {
      state: 'missing',
      missing,
      text:
        missing.length === names.length
          ? '模型未下载或未导入'
          : '缺 ' + missing.length + ' 个文件，请补充导入' + (unknown ? ' · 其余未确认' : ''),
    }
  if (unknown) return { state: 'unknown', text: '状态未知，请检查网络或存储' }
  return {
    state: 'ready',
    text: cached === names.length ? '已缓存' : cached ? '缓存 + 本机挂载' : '本机挂载',
  }
}
