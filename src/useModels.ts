import { useEffect, useState } from 'react'
import { inspectFiles, namesFor, type Files, type Preferences } from './modelFiles'
import { foldedKey } from './storage.ts'
import type { Step } from './model'

const optional = ['model.onnx_data']
const allSam = namesFor('sam', 'auto')
const allBria = namesFor('bria', 'auto')
const key = foldedKey + ':model-precision'
function preferences(): Preferences {
  const result: Preferences = { sam: 'auto', bria: 'auto' }
  try {
    const saved = JSON.parse(localStorage.getItem(key))
    for (const k of ['sam', 'bria'] as const)
      if (saved?.[k] === 'fp16' || saved?.[k] === 'fp32') result[k] = saved[k]
  } catch {}
  return result
}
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
  const [choices, choose] = useState(preferences)
  const change = (value: Preferences) => {
    choose(value)
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {}
  }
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
  const sam = useFiles(allSam, managing || nodes.some((n) => n.enabled && n.type === 'sam'), revision)
  const bria = useFiles(allBria, managing || nodes.some((n) => n.enabled && n.type === 'bria'), revision)
  const extra = useFiles(optional, managing, revision)
  return { files: { ...sam, ...bria, ...extra }, recheck, choices, change }
}
