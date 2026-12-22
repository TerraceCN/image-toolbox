const worker = new Worker(new URL('./probe.ts', import.meta.url), { type: 'module' })
const pending = new Map<number, (message: unknown) => void>()
let next = 1
worker.onmessage = ({ data }) => {
  const resolve = pending.get(data.id)
  pending.delete(data.id)
  resolve?.(data)
}
worker.onerror = (e) => {
  for (const resolve of pending.values()) resolve({ ok: false, error: 'worker error: ' + e.message })
  pending.clear()
}
;(window as any).__run = (message: Record<string, unknown>) =>
  new Promise((resolve) => {
    const id = next++
    pending.set(id, resolve)
    worker.postMessage({ ...message, id })
  })
;(window as any).__ready = true
