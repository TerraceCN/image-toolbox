import type { Preferences } from './modelFiles'
import type { Step } from './model'
import type { EncodeOptions } from '../wasm'

type Source = { key: string; file: File; date: string }
export type Request = Source & {
  models: Preferences
  nodes: Step[]
  end: number
  initial: boolean
  output?: EncodeOptions & { target: number; signature: string }
  mask: boolean
}
export type Job = Request & { seq: number }
type Task = {
  request: Request
  view: string
  receive: (data: any, intermediate: boolean) => void
}

// Only a live adjustment to the same watermark can use an intermediate render.
// A different source, dependency, mode, view or explicit output is a hard boundary.
function compatible(a: Task, b: Task) {
  const x = a.request,
    y = b.request
  if (
    x.models !== y.models ||
    x.key !== y.key ||
    x.end !== y.end ||
    a.view !== b.view ||
    x.output ||
    y.output ||
    x.mask ||
    y.mask
  )
    return false
  let changed = false
  for (let i = 0; i < x.end; i++) {
    const prev = x.nodes[i],
      next = y.nodes[i]
    if (prev === next) continue
    if (
      changed ||
      prev.type !== 'watermark' ||
      prev.id !== next.id ||
      !prev.enabled ||
      !next.enabled ||
      prev.p.mode !== next.p.mode ||
      prev.p.kind !== next.p.kind ||
      prev.p.imageId !== next.p.imageId ||
      prev.p.fontId !== next.p.fontId
    )
      return false
    changed = true
  }
  return changed
}

export class RenderQueue {
  private worker?: Worker
  private current?: Task
  private pending?: Task
  private serial = 0

  stop() {
    this.worker?.terminate()
    this.current = this.pending = this.worker = undefined
  }

  changeSource(nodes: Step[]) {
    // Recycling the worker drops the WASM high-water mark. Only an idle AI
    // pipeline benefits enough from a warm session to keep it across files.
    const keepModel = nodes.some((n) => n.enabled && (n.type === 'bria' || n.type === 'sam'))
    if (this.current || !keepModel) this.stop()
  }

  submit(task: Task) {
    if (this.current) {
      this.pending = task
      return
    }
    this.current = task
    const worker = (this.worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }))
    const seq = ++this.serial
    worker.onerror = (e) => {
      if (worker !== this.worker) return
      const latest = this.pending ?? task
      this.stop()
      latest.receive({ error: '处理线程中断　' + e.message }, false)
    }
    worker.onmessage = ({ data }) => {
      if (worker !== this.worker || data.seq !== seq || this.current !== task) {
        data.bitmap?.close()
        return
      }
      if (data.status || data.decoded || data.modelsChanged) {
        // Pending edits invalidate node progress. Source and storage notifications remain useful.
        if (!data.status || !this.pending) task.receive(data, true)
        return
      }
      const next = this.pending
      this.current = this.pending = undefined
      if (!next) task.receive(data, false)
      else {
        if (data.bitmap && compatible(task, next)) task.receive(data, true)
        else data.bitmap?.close()
        this.submit(next)
      }
    }
    worker.postMessage({ ...task.request, seq })
  }
}
