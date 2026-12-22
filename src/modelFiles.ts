import { get, set, localRoot } from './storage.ts'

import { fp16, verify, required, type ModelKind } from './modelCatalog.ts'
import type { Precision } from './ai'
export type Preference = Precision | 'auto'
export type Preferences = Record<ModelKind, Preference>
export const namesFor = (kind: ModelKind, pref: Preference) =>
  pref === 'auto' ? [...required[kind].fp16, ...required[kind].fp32] : required[kind][pref]
export type Availability = 'cached' | 'mounted' | 'missing' | 'unknown' | 'invalid' | 'badMount'
export type Files = Record<string, Availability>
export const modelURL = (name: string) =>
  localRoot ? (import.meta.env?.BASE_URL ?? '/') + 'models/' + name : undefined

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
    if (file instanceof Blob && file.size && !file.type.includes('html'))
      return fp16[name] && file.size !== fp16[name].size ? 'invalid' : 'cached'
    if (!localRoot) return 'missing'
    if (navigator.onLine === false) return 'unknown'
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
    const size = Number(r.headers.get('content-length'))
    if (fp16[name] && size && size !== fp16[name].size) return 'badMount'
    return size > 0 ? 'mounted' : 'unknown'
  } catch {
    return 'unknown'
  }
}

export async function inspectFiles(names: string[], signal?: AbortSignal): Promise<Files> {
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await inspect(name, signal)])))
}

function check(kind: ModelKind, files: Files, precision: Precision) {
  const names = required[kind][precision]
  const invalid = names.filter((name) => files[name] === 'invalid' || files[name] === 'badMount')
  const missing = names.filter((name) => files[name] === 'missing')
  const unknown = names.some((name) => files[name] === 'unknown')
  const cached = names.filter((name) => files[name] === 'cached').length
  if (names.some((name) => !files[name])) return { state: 'checking', text: '检查模型中…' }
  if (invalid.length) return { state: 'invalid', text: '模型长度校验失败，请重新获取', missing: invalid }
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

export function availability(kind: ModelKind, files: Files, preference: Preference = 'auto') {
  const version = (precision: Precision) => ({ precision, ...check(kind, files, precision) })
  if (preference !== 'auto') return version(preference)
  const primary = version('fp16')
  if (primary.state === 'ready' || primary.state === 'checking') return primary
  const legacy = version('fp32')
  if (
    legacy.state === 'ready' ||
    (primary.state === 'missing' &&
      legacy.state === 'missing' &&
      legacy.missing.length < primary.missing.length)
  )
    return legacy
  return primary
}

// Inference reads only IDB and explicitly mounted same-origin files. The CDN
// path is isolated in the user-initiated installer, never used as a fallback.
export async function readModel(
  name: string,
  cached: () => void,
  optional = false,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const local = await get<Blob>('model:' + name)
  let blob = local instanceof Blob && local.size && !local.type.includes('html') ? local : undefined
  const mounted = !blob
  if (!blob && localRoot && navigator.onLine !== false) {
    const response = await fetch(modelURL(name), { redirect: 'error' }).catch(() => null)
    if (response && binaryResponse(response)) blob = await response.blob()
    else if (!optional && (!response || response.status >= 500))
      throw Error('读取模型失败，请检查网络或挂载目录。')
  }
  if (!blob?.size) {
    if (optional) return
    throw Error('缺少 ' + name + '。请在模型管理中导入授权的本地 ONNX 文件。')
  }
  if (fp16[name] && blob.size !== fp16[name].size) throw Error(name + ' 长度校验失败，请重新获取。')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  await verify(name, bytes)
  if (mounted) {
    try {
      await set('model:' + name, blob)
      cached()
    } catch {
      console.warn('模型空间不足，本次仅从挂载目录读取')
    }
  }
  return bytes
}
