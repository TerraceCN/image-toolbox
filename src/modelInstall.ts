import {
  briaParts,
  mirror,
  type ModelKind,
  fp16,
  modelNames,
  required,
  sources,
  totalBytes,
  verify,
} from './modelCatalog.ts'
import { writeModels } from './storage.ts'

type Progress = (label: string, bytes: number) => void
type Entry = [string, Blob]

async function receive(url: string, size: number, signal: AbortSignal, report: (n: number) => void) {
  const response = await fetch(url, {
    signal,
    mode: 'cors',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw Error('下载失败，HTTP ' + response.status)
  }
  const declared = response.headers.get('content-length')
  if (
    /text\/html|application\/json/i.test(response.headers.get('content-type') || '') ||
    (declared !== null && Number(declared) !== size)
  ) {
    await response.body.cancel()
    throw Error('响应类型或长度校验失败')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > size) throw Error('文件长度超出清单')
      chunks.push(value)
      report(received)
    }
  } catch (e) {
    await reader.cancel().catch(() => {})
    throw e
  } finally {
    reader.releaseLock()
  }
  if (received !== size) throw Error('文件不完整，长度校验失败')
  return new Blob(chunks)
}

// The complete original file, not the list of CDN responses, is the trust boundary.
async function check(name: string, blob: Blob) {
  if (!blob.size || blob.type.includes('html')) throw Error('请选择非空模型文件。')
  if (!fp16[name]) return
  if (blob.size !== fp16[name].size) throw Error(name + ' 长度校验失败')
  await verify(name, new Uint8Array(await blob.arrayBuffer()))
}

// Only the open dialog owns verified partial downloads. No partial keys in IndexedDB.
export async function installModel(
  kind: ModelKind,
  signal: AbortSignal,
  update: Progress,
  verifiedBriaParts: Blob[],
) {
  const completed: Blob[] = kind === 'bria' ? verifiedBriaParts : []
  const list = kind === 'bria' ? briaParts : required.sam.fp16.map((name) => ({ name, ...fp16[name] }))
  let received = completed.reduce((sum, blob) => sum + blob.size, 0)
  for (let i = completed.length; i < list.length; i++) {
    signal.throwIfAborted()
    const item = list[i]
    const label = '下载 ' + (i + 1) + '/' + list.length + ' · ' + item.name
    update(label, received)
    let last = 0
    try {
      const part = await receive(
        mirror + sources[kind].path + item.name,
        item.size,
        AbortSignal.any([signal, AbortSignal.timeout(300000)]),
        (n) => {
          if (n === item.size || n - last >= 524288) {
            last = n
            update(label, received + n)
          }
        },
      )
      received += part.size
      signal.throwIfAborted()
      update('校验 SHA-256 · ' + item.name, received)
      await verify(item.name, new Uint8Array(await part.arrayBuffer()), item)
      signal.throwIfAborted()
      completed.push(part)
    } catch (e) {
      signal.throwIfAborted()
      const reason =
        e?.name === 'TimeoutError'
          ? '下载超时，请重试。'
          : e instanceof TypeError
            ? '请求失败，请检查网络和跨域设置。'
            : e?.message || '下载失败'
      throw Error(reason.includes(item.name) ? reason : item.name + ' · ' + reason)
    }
  }
  const entries: Entry[] = []
  try {
    if (received !== totalBytes(kind)) throw Error('总长度校验失败')
    if (kind === 'bria') {
      const name = required.bria.fp16[0]
      const model = new Blob(completed)
      update('校验整包 SHA-256 · ' + name, received)
      await check(name, model)
      entries.push([name, model])
    } else {
      list.forEach(({ name }, i) => entries.push([name, completed[i]]))
    }
  } catch (error) {
    completed.length = 0
    throw error
  }
  signal.throwIfAborted()
  update('正在保存到浏览器', received)
  await writeModels(entries, signal)
}

export async function importModels(files: File[], signal: AbortSignal) {
  if (
    new Set(files.map((f) => f.name)).size !== files.length ||
    files.some((f) => !modelNames.includes(f.name))
  )
    throw Error('文件名不匹配或重复，请按列表选择。')
  for (const file of files) {
    signal.throwIfAborted()
    await check(file.name, file)
  }
  await writeModels(
    files.map((f) => [f.name, f]),
    signal,
  )
}
