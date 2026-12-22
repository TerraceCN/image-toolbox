import { fp16, modelNames, required, sources, totalBytes, verify } from './modelCatalog.ts'
import { writeModels } from './storage.ts'

const mirror = 'https://img-toolbox-cdn.terrace.ink/'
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
  if (response.status !== 200 || response.redirected || !response.body)
    throw Error('下载失败，HTTP ' + response.status)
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

export async function installSam(signal: AbortSignal, update: Progress) {
  const list = required.sam.fp16
  const entries: Entry[] = []
  let received = 0
  for (const [i, name] of list.entries()) {
    signal.throwIfAborted()
    const label = '下载 ' + (i + 1) + '/' + list.length + ' · ' + name
    update(label, received)
    const timeout = AbortSignal.timeout(300000)
    let last = 0
    const part = await receive(
      mirror + sources.sam.path + name,
      fp16[name].size,
      AbortSignal.any([signal, timeout]),
      (n) => {
        if (n === fp16[name].size || n - last >= 524288) {
          last = n
          update(label, received + n)
        }
      },
    )
    received += part.size
    signal.throwIfAborted()
    update('校验 SHA-256 · ' + name, received)
    await check(name, part)
    entries.push([name, part])
  }
  if (received !== totalBytes('sam')) throw Error('总长度校验失败')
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
