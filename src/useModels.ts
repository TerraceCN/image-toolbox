import { useEffect, useState } from 'react'
import { inspectFiles, required, type Files } from './modelFiles'
import type { Step } from './model'

const optional = ['model.onnx_data']
function useFiles(names: string[], enabled: boolean, revision: number) {
  const [files, setFiles] = useState<Files>({})
  useEffect(() => {
    setFiles({})
    if (!enabled) return
    const controller = new AbortController()
    inspectFiles(names, controller.signal).then((result) => {
      if (!controller.signal.aborted) setFiles(result)
    })
    return () => controller.abort()
  }, [names, enabled, revision])
  return files
}

// One independent check per model, even for a restored graph without an image.
export function useModels(nodes: Step[], managing: boolean) {
  const [revision, setRevision] = useState(0)
  const recheck = () => setRevision((i) => i + 1)
  useEffect(() => {
    window.addEventListener('online', recheck)
    window.addEventListener('offline', recheck)
    return () => {
      window.removeEventListener('online', recheck)
      window.removeEventListener('offline', recheck)
    }
  }, [])
  const sam = useFiles(required.sam, managing || nodes.some((n) => n.enabled && n.type === 'sam'), revision)
  const bria = useFiles(
    required.bria,
    managing || nodes.some((n) => n.enabled && n.type === 'bria'),
    revision,
  )
  const extra = useFiles(optional, managing, revision)
  return { files: { ...sam, ...bria, ...extra }, recheck }
}
