import { get, set } from './storage.ts'
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'
export const labels = {
  crop: '裁剪',
  rotate: '旋转与翻转',
  canvas: '画布扩边',
  resize: '缩放尺寸',
  dpi: '打印与 DPI',
  watermark: '水印',
  chroma: '色相抠图',
  sam: '交互抠图',
  bria: '自动抠图',
  mask: '手绘蒙版',
  background: '背景',
  exif: 'EXIF 信息',
}
export type Kind = keyof typeof labels
export type Params = Record<string, any>
export type Step = { id: string; type: Kind; name: string; enabled: boolean; collapsed: boolean; p: Params }
export type Size = { width: number; height: number; dpi: number }
export type Flow = { version: 1; name: string; nodes: Step[] }
export const uid = () => crypto.randomUUID()
export const geometry: Kind[] = ['crop', 'rotate', 'resize', 'canvas', 'dpi']
export const masks: Kind[] = ['chroma', 'sam', 'bria', 'mask']
export const maskDefaults = { strokes: [], feather: 0, smooth: 0, expand: 0, invert: false }
export const defaults = (s: Size): Record<Kind, Params> => {
  const { width: w, height: h } = s
  return {
    crop: { x: 0, y: 0, width: w, height: h, angle: 0, trim: false, ratio: '自由', grid: '三分线' },
    rotate: { angle: 90, flipX: false, flipY: false },
    canvas: { width: w + 100, height: h + 100, anchor: 4, fill: 'transparent' },
    resize: { width: w, height: h, method: 'lanczos', unit: '像素', percent: 100, locked: true },
    dpi: { dpi: 300, print: false, cmW: +((w * 2.54) / 300).toFixed(2), cmH: +((h * 2.54) / 300).toFixed(2) },
    watermark: {
      kind: 'text',
      mode: 'single',
      x: Math.round(w / 2),
      y: Math.round(h / 2),
      angle: 0,
      opacity: 0.7,
      gapX: 80,
      gapY: 80,
      text: '© {name}',
      font: 'sans-serif',
      size: Math.max(12, Math.round(w / 24)),
      bold: false,
      italic: false,
      color: '#ffffff',
      scale: 1,
    },
    chroma: { ...maskDefaults, color: '#00ff00', tolerance: 30, spill: 50 },
    sam: { ...maskDefaults, points: [] },
    bria: { ...maskDefaults },
    mask: { ...maskDefaults },
    background: { mode: 'solid', color: '#ffffff', color2: '#a8ccff', angle: 90, blur: 24 },
    exif: { set: {}, remove: [], privacy: false },
  }
}
export const step = (type: Kind, s: Size): Step => ({
  id: uid(),
  type,
  name: labels[type],
  enabled: true,
  collapsed: false,
  p: defaults(s)[type],
})
export const autoTile = (n?: Step) =>
  n?.type === 'watermark' && n.p.kind === 'text' && (n.p.mode === 'tile' || n.p.mode === 'stagger')

export function resolve(n: Step, s: Size, file: string, date: string) {
  const p = { ...n.p }
  if (n.type === 'resize' && p.unit === '百分比') {
    p.width = Math.max(1, Math.round((s.width * p.percent) / 100))
    p.height = Math.max(1, Math.round((s.height * p.percent) / 100))
  }
  if (n.type === 'dpi') {
    delete p.width
    delete p.height
    if (p.print) {
      p.width = Math.max(1, Math.round((p.cmW * p.dpi) / 2.54))
      p.height = Math.max(1, Math.round((p.cmH * p.dpi) / 2.54))
    }
  }
  if (n.type === 'watermark') {
    p.text = p.text
      .replaceAll('{name}', file.replace(/\.[^.]+$/, ''))
      .replaceAll('{date}', date)
      .replaceAll('{width}', String(s.width))
      .replaceAll('{height}', String(s.height))
    if (autoTile(n)) {
      // Keep single-mode coordinates in the workflow, outside the rendering parameters.
      const { kind, mode, text, font, fontId, size, bold, italic, color, opacity, angle, gapX, gapY } = p
      return { kind, mode, text, font, fontId, size, bold, italic, color, opacity, angle, gapX, gapY }
    }
  }
  return p
}
export const clearSelections = (nodes: Step[], old?: Step[]) => {
  const keys = (list: Step[]) => {
    let chain = ''
    return new Map(
      list.map((n) => {
        const key = chain
        if (n.enabled && geometry.includes(n.type) && !(n.type === 'dpi' && !n.p.print)) {
          const { grid, ratio, locked, ...relevant } = n.p
          chain += JSON.stringify([n.type, relevant])
        }
        return [n.id, key]
      }),
    )
  }
  const before = keys(old || []),
    after = keys(nodes)
  let changed = false
  const result = nodes.map((n) => {
    if (!masks.includes(n.type) || (old && (!before.has(n.id) || before.get(n.id) === after.get(n.id))))
      return n
    if (!(n.p.points?.length || n.p.box || n.p.strokes?.length || n.p.maskId)) return n
    changed = true
    return {
      ...n,
      p: { ...n.p, points: [], box: undefined, strokes: [], maskId: undefined, maskName: undefined },
    }
  })
  return { nodes: result, changed }
}
export const resources = (nodes: Step[]) =>
  Array.from(new Set<string>(nodes.flatMap((n) => [n.p.imageId, n.p.maskId, n.p.fontId]).filter(Boolean)))
export async function pack(flow: Flow) {
  const entries: Record<string, Uint8Array> = { 'workflow.json': strToU8(JSON.stringify(flow)) }
  for (const id of resources(flow.nodes)) {
    const b = await get<Blob>('asset:' + id)
    if (!b) throw Error('找不到资源，请重新选择水印、字体或蒙版文件。')
    entries['assets/' + id] = new Uint8Array(await b.arrayBuffer())
  }
  return new Blob([new Uint8Array(zipSync(entries, { level: 0 }))], { type: 'application/zip' })
}
export async function unpack(file: File): Promise<Flow> {
  if (file.size > 150 * 1024 * 1024) throw Error('工作流文件超过 150 MB。')
  let bytes = 0
  const entries: Record<string, Uint8Array> = file.name.toLowerCase().endsWith('.json')
    ? { 'workflow.json': new Uint8Array(await file.arrayBuffer()) }
    : unzipSync(new Uint8Array(await file.arrayBuffer()), {
        filter: (f) => {
          bytes += f.originalSize
          if (bytes > 150 * 1024 * 1024) throw Error('工作流解压后超过 150 MB。')
          return f.name === 'workflow.json' || /^assets\/[\w-]+$/.test(f.name)
        },
      })
  if (!entries['workflow.json'] || entries['workflow.json'].length > 8 * 1024 * 1024)
    throw Error('缺少有效的 workflow.json。')
  const flow: Flow = JSON.parse(strFromU8(entries['workflow.json']))
  if (
    flow.version !== 1 ||
    !Array.isArray(flow.nodes) ||
    flow.nodes.length > 200 ||
    typeof flow.name !== 'string'
  )
    throw Error('仅支持第 1 版工作流，最多 200 个节点。')
  flow.nodes = flow.nodes.map((n) => {
    if (
      !Object.hasOwn(labels, n.type) ||
      !n.p ||
      typeof n.name !== 'string' ||
      typeof n.enabled !== 'boolean' ||
      typeof n.p !== 'object'
    )
      throw Error('工作流节点格式无效。')
    const base = defaults({ width: 1024, height: 1024, dpi: 96 })[n.type]
    const p = { ...base, ...n.p }
    for (const [k, v] of Object.entries(base))
      if (typeof p[k] !== typeof v || p[k] === null || Array.isArray(p[k]) !== Array.isArray(v))
        throw Error('参数格式无效 ' + k)
    if (p.strokes?.some((s) => !s || !Array.isArray(s.points)) || p.points?.some((q) => !Array.isArray(q)))
      throw Error('选区格式无效')
    return { ...n, p, id: uid() }
  })
  for (const id of resources(flow.nodes)) {
    if (typeof id !== 'string' || !/^[-\w]+$/.test(id)) throw Error('无效的资源引用。')
    const b = entries['assets/' + id]
    if (!b) {
      if (!(await get('asset:' + id))) throw Error('本地缺少引用的资源，请导入包含资源的工作流包。')
      continue
    }
    const next = uid()
    await set('asset:' + next, new Blob([new Uint8Array(b)]))
    for (const n of flow.nodes)
      for (const k of ['imageId', 'fontId', 'maskId']) if (n.p[k] === id) n.p[k] = next
  }
  return flow
}
