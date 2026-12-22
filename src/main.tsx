import React, { useEffect, useLayoutEffect, useState, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { get, set } from './storage.ts'
import {
  FolderOpen,
  Workflow,
  Undo2,
  Redo2,
  Download,
  ChevronDown,
  ChevronRight,
  ArrowUp,
  ArrowDown,
  Eye,
  EyeOff,
  Copy,
  Trash2,
  Plus,
  RotateCcw,
  GripVertical,
  Layers,
  Keyboard,
  Box,
  X,
  AlertCircle,
  Image as ImageIcon,
  Pencil,
  PanelTopOpen,
  PanelBottomOpen,
  Check,
  ShieldCheck,
} from 'lucide-react'
import {
  type Kind,
  type Step,
  type Params,
  type Flow,
  labels,
  step,
  uid,
  clearSelections,
  autoTile,
} from './model'
import { Button, Properties, formats, type Tool } from './controls'
import { Dialog, Workflows, Picture, ExportPanel, download } from './dialogs'
import { Models } from './Models'
import { useModels } from './useModels'
import { availability } from './modelFiles'
import { RenderQueue } from './renderQueue'
import Stage from './Stage'
import './style.css'

import { Tools, useFolders, icons, type Leaf } from './Tools'
const focusTool: Partial<Record<Kind, Tool>> = {
  crop: 'crop',
  watermark: 'drag',
  sam: 'positive',
  mask: 'erase',
}
const fallback = { width: 1024, height: 1024, dpi: 96 }
const today = () => new Date().toLocaleDateString('sv-SE')

function brief(reason: string) {
  if (reason === 'unreachable') return '处理失败，请检查图片编码或参数'
  if (/WebGPU/.test(reason)) return reason.split('。')[0]
  if (/^请先在属性面板/.test(reason)) return '请先选择素材图片'
  if (/^尺寸超出/.test(reason)) return '图片尺寸超出限制'
  if (/校验失败/.test(reason)) return '模型校验失败，请重新获取'
  if (/onnx|session|protobuf/i.test(reason)) return '模型加载失败，请核对文件版本'
  const first = reason.split(/[。\n]/)[0]
  return first.length > 32 ? first.slice(0, 31) + '…' : first
}

function PrivacyHint() {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!button.current?.contains(e.target as Node)) setOpen(false)
    }
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation() // Close the hint before the editor handles Escape as cancel.
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', dismiss, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', dismiss, true)
    }
  }, [open])

  return (
    <div className="privacy">
      <button
        ref={button}
        aria-label="图片隐私说明"
        aria-describedby="privacy-tip"
        aria-expanded={open}
        aria-controls="privacy-tip"
        onPointerEnter={(e) => e.pointerType === 'mouse' && setOpen(true)}
        onPointerLeave={(e) => e.pointerType === 'mouse' && setOpen(false)}
        onFocus={(e) => e.currentTarget.matches(':focus-visible') && setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === ' ') e.stopPropagation()
        }}
        onClick={() => setOpen((visible) => !visible)}
      >
        <ShieldCheck size={15} aria-hidden="true" />
      </button>
      <div role="tooltip" id="privacy-tip" hidden={!open}>
        本机处理，图片不会上传
      </div>
    </div>
  )
}

function App() {
  const folders = useFolders()
  const [source, changeSource] = useState<{ file: File; key: string; date: string }>()
  const [nodes, update] = useState<Step[]>([]),
    [selected, select] = useState(''),
    [name, setName] = useState('')
  const [past, history] = useState<Step[][]>([]),
    [future, redoStack] = useState<Step[][]>([])
  const [view, preview] = useState('final'),
    [selectedTool, choose] = useState<Tool>('pan'),
    [brush, setBrush] = useState(24)
  const [bitmap, show] = useState<ImageBitmap>(),
    [temporary, setTemporary] = useState(false),
    [stages, stageInfo] = useState<any[]>([]),
    [stats, setStats] = useState('')
  const [busy, setBusy] = useState(''),
    [error, fail] = useState(''),
    [note, say] = useState('')
  const [modal, setModal] = useState(''),
    [result, output] = useState<any>(),
    [limit, setLimit] = useState(0)
  const [revision, refresh] = useState(0),
    [drag, highlight] = useState(false),
    [insert, position] = useState(0)
  const managing = modal === 'models'
  const { files, recheck, choices, change: chooseModels } = useModels(nodes, managing)
  const [activity, setActivity] = useState<Record<string, { label: string; failed: boolean }>>({})
  const [running, setRunning] = useState<{ id: string; label: string }>()
  const [failure, setFailure] = useState<{ id: string; reason: string; prefix: Step[] }>()
  // Only one step can stop a sequential render. Partial views cannot clear a later failure.
  useLayoutEffect(() => {
    if (
      failure?.prefix.some((prev, i) => {
        const n = nodes[i]
        return !n || prev.id !== n.id || prev.p !== n.p || prev.enabled !== n.enabled
      })
    )
      setFailure(undefined)
  }, [nodes, failure])
  const [ready, setReady] = useState(false)
  const input = useRef<HTMLInputElement>(null),
    queue = useRef(new RenderQueue()),
    cancelledExport = useRef(false),
    list = useRef<HTMLDivElement>(null),
    edit = useRef({ key: '', time: 0 })
  const index = nodes.findIndex((n) => n.id === selected),
    active = nodes[index],
    tool = selectedTool === 'drag' && autoTile(active) ? 'pan' : selectedTool
  const end =
    view === 'original'
      ? 0
      : view === 'before' && active
        ? index
        : view === 'after' && active
          ? index + 1
          : nodes.length
  const flow: Flow = { name, nodes, version: 1 }
  const dimensions = (i: number) => stages[i] || stages.at(-1) || fallback
  const title = source?.file.name || '未打开图片'
  const baseName = title.replace(/\.[^.]+$/, '')
  const open = () => input.current.click()
  function stop() {
    queue.current.stop()
    setRunning(undefined)
    setBusy('')
  }
  function reset() {
    stop()
    recheck()
    fail('')
    setFailure(undefined)
    refresh((i) => i + 1)
  }
  function cancel() {
    stop()
    if (modal === 'export') {
      cancelledExport.current = true
      output(undefined)
      setModal('')
    }
    fail('已取消处理，画布保留上一次预览。')
  }
  function render(target: number, kind = 'preview', opts?: any) {
    if (!source) return
    fail('')
    setRunning(undefined)
    setBusy('处理中')
    queue.current.submit({
      request: {
        ...source,
        models: choices,
        nodes,
        end: target,
        initial: !bitmap,
        output: opts,
        mask: kind === 'mask' || kind === 'saveMask',
      },
      view,
      receive(d, intermediate) {
        if (d.modelsChanged) return recheck()
        if (d.status) {
          setRunning(d.nodeId ? { id: d.nodeId, label: d.label } : undefined)
          setBusy(d.status)
          return
        }
        if (d.decoded) {
          stageInfo([d.decoded])
          setTemporary(true)
          show(d.bitmap)
          return
        }
        if (!intermediate) {
          setBusy('')
          setRunning(undefined)
          if (d.modelIssue && availability(d.modelIssue, files, choices[d.modelIssue]).state === 'ready')
            recheck()
          if (d.nodeId && d.error && !d.modelIssue) {
            const i = nodes.findIndex((n) => n.id === d.nodeId)
            if (i >= 0) setFailure({ id: d.nodeId, reason: d.reason, prefix: nodes.slice(0, i + 1) })
          } else if (!d.error || d.modelIssue) {
            setFailure((prev) => (prev && prev.prefix.length > target ? prev : undefined))
          }
        }
        if (d.error) {
          fail(d.error === 'unreachable' ? '处理失败，请检查图片编码和元数据是否完整。' : d.error)
          return
        }
        stageInfo((prev) => [...d.stages, ...prev.slice(d.stages.length)])
        setStats('命中 ' + d.hits + ' 步 · 缓存 ' + d.cacheMB + ' MB')
        if (d.bitmap) {
          setTemporary(false)
          show(d.bitmap)
        } else if (kind === 'saveMask') download(d.blob, baseName + '-mask.png')
        else {
          output(d)
          if (kind === 'mask') setModal('mask')
        }
      },
    })
  }
  useEffect(() => {
    get<Flow>('draft')
      .then((f) => {
        if (f?.version === 1) {
          update(f.nodes)
          setName(f.name)
          select(f.nodes.at(-1)?.id || '')
        }
      })
      .catch((e) => fail(String(e)))
      .finally(() => setReady(true))
    return stop
  }, [])
  useEffect(() => {
    if (!ready) return
    const timer = setTimeout(() => set('draft', flow).catch((e) => fail('本地保存失败　' + e.message)), 150)
    return () => clearTimeout(timer)
  }, [nodes, name, ready])
  useEffect(() => () => bitmap?.close(), [bitmap])
  useEffect(() => {
    if (note) {
      const id = setTimeout(() => say(''), 4200)
      return () => clearTimeout(id)
    }
  }, [note])
  const exporting = modal === 'export'
  useLayoutEffect(() => {
    if (cancelledExport.current) {
      cancelledExport.current = false
      return
    }
    if (source && ready && !exporting && !managing) render(end)
  }, [source, ready, nodes, end, view, revision, exporting, managing])
  useEffect(() => {
    list.current?.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  function commit(next: Step[], group = '') {
    if (next.length > 200) {
      fail('最多 200 个节点。')
      return
    }
    const { nodes: result, changed } = clearSelections(next, nodes)
    if (changed) say('坐标已改变，受影响的下游选区和蒙版已清除。')
    const now = Date.now()
    if (!group || edit.current.key !== group || now - edit.current.time > 550)
      history([...past.slice(-59), nodes])
    edit.current = { key: group, time: now }
    redoStack([])
    update(result)
  }
  function undo(forward = false) {
    const stack = forward ? future : past
    if (!stack.length) return
    const n = stack.at(-1)
    if (forward) {
      history([...past, nodes])
      redoStack(future.slice(0, -1))
    } else {
      redoStack([...future, nodes])
      history(past.slice(0, -1))
    }
    edit.current.key = ''
    update(n)
    if (!n.some((x) => x.id === selected)) select(n.at(-1)?.id || '')
    choose('pan')
    preview('final')
  }
  function setView(v: string) {
    choose('pan')
    preview(v)
  }
  function activate(t: Tool) {
    choose(t)
    preview(
      ['crop', 'horizontal', 'vertical', 'pick'].includes(t) ? 'before' : t === 'pan' ? 'final' : 'after',
    )
  }
  function focus(n?: Step) {
    select(n?.id || '')
    activate((n?.enabled && focusTool[n.type]) || 'pan')
  }
  function add(type: Kind, i = nodes.length, leaf?: Leaf) {
    const n = step(type, dimensions(i))
    if (leaf) {
      n.name = leaf.name
      if (leaf.image) n.p.kind = 'image'
    }
    const next = [...nodes]
    next.splice(i, 0, n)
    commit(next)
    focus(n)
    setModal('')
  }
  function change(i: number, v: Partial<Step>, group = '') {
    commit(
      nodes.map((n, j) => (i === j ? { ...n, ...v } : n)),
      group,
    )
  }
  function patch(p: Params) {
    if (!active) return
    change(
      index,
      {
        p: { ...active.p, ...p },
        ...(active.type === 'watermark' && p.kind && ['文字水印', '图片水印'].includes(active.name)
          ? { name: p.kind === 'image' ? '图片水印' : '文字水印' }
          : {}),
      },
      'strokes' in p || 'points' in p || 'box' in p ? '' : active.id + Object.keys(p).join(),
    )
    if (!['crop', 'horizontal', 'vertical', 'pick'].includes(tool) && view === 'before') preview('after')
  }
  function move(i: number, j: number) {
    if (i === j || j < 0 || j >= nodes.length || !nodes[i]) return
    const next = [...nodes]
    const [n] = next.splice(i, 1)
    next.splice(j, 0, n)
    commit(next)
    focus(n)
  }
  function duplicate() {
    const next = [...nodes],
      copy = { ...active, id: uid(), name: active.name + ' 副本' }
    next.splice(index + 1, 0, copy)
    commit(next)
    focus(copy)
  }
  function remove() {
    const next = nodes.filter((n) => n.id !== selected)
    commit(next)
    focus(next[index] || next[index - 1])
  }
  function load(f: Flow, save = false) {
    setName(f.name)
    if (save) {
      say('工作流已保存到本机。')
      return
    }
    setFailure(undefined)
    recheck()
    commit(f.nodes)
    select(f.nodes.at(-1)?.id || '')
    setView('final')
  }
  function openFile(files: File[]) {
    if (files.length !== 1) {
      fail('每次只能打开一张静态图片。')
      return
    }
    const file = files[0]
    if (
      !/\.(jpe?g|png|webp|avif|bmp)$/i.test(file.name) &&
      !/^image\/(jpeg|png|webp|avif|bmp)$/.test(file.type)
    ) {
      fail('请选择 JPEG、PNG、WebP、AVIF 或 BMP 静态图。')
      return
    }
    queue.current.changeSource(nodes)
    setFailure(undefined)
    recheck()
    edit.current.key = ''
    setBusy('正在解码')
    setTemporary(false)
    show(undefined)
    stageInfo([])
    setStats('')
    fail('')
    setModal('')
    output(undefined)
    const reset = source ? clearSelections(nodes) : { nodes, changed: false }
    if (reset.changed) {
      update(reset.nodes)
      say('已复用工作流，原图对应的选区和蒙版已清除。')
    }
    history([])
    redoStack([])
    choose('pan')
    changeSource({ file, key: uid(), date: today() })
  }
  function exportTo(i = nodes.length) {
    if (!source || !bitmap) return
    fail('')
    output(undefined)
    setLimit(i)
    setModal('export')
  }
  function close() {
    if (modal === 'export' && busy) return cancel()
    setModal('')
    output(undefined)
  }
  useEffect(() => {
    const paste = (e: ClipboardEvent) => {
      if (modal || /INPUT|TEXTAREA/.test((e.target as HTMLElement)?.tagName)) return
      const files = Array.from(e.clipboardData.files)
      if (files.length) {
        e.preventDefault()
        openFile(files)
      }
    }
    const key = (e: KeyboardEvent) => {
      if (modal || /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName)) return
      const k = e.key.toLowerCase()
      if (e.metaKey || e.ctrlKey) {
        const map = {
          o: open,
          z: () => undo(e.shiftKey),
          y: () => undo(true),
          s: () => setModal('flows'),
          e: () => exportTo(),
          d: () => active && duplicate(),
        }
        if (map[k]) {
          e.preventDefault()
          map[k]()
        }
      } else if (k === 'delete' || k === 'backspace') {
        if (active) {
          e.preventDefault()
          remove()
        }
      } else if (k === 'escape') {
        if (busy) cancel()
        else setView('final')
      } else if (k === '?') setModal('keys')
      else if (k === 'o') setView(view === 'original' ? 'final' : 'original')
    }
    window.addEventListener('paste', paste)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('paste', paste)
      window.removeEventListener('keydown', key)
    }
  })
  const actions = (
    <div className="actions">
      <Button icon={ArrowUp} label="上移" disabled={index === 0} onClick={() => move(index, index - 1)} />
      <Button
        icon={ArrowDown}
        label="下移"
        disabled={index === nodes.length - 1}
        onClick={() => move(index, index + 1)}
      />
      <Button
        icon={PanelTopOpen}
        label="在上方插入"
        onClick={() => {
          position(index)
          setModal('add')
        }}
      />
      <Button
        icon={PanelBottomOpen}
        label="在下方插入"
        onClick={() => {
          position(index + 1)
          setModal('add')
        }}
      />
      <Button icon={Copy} label="复制节点" onClick={duplicate} />
      <Button
        icon={Pencil}
        label="重命名"
        onClick={() => {
          const s = prompt('节点名称', active.name)?.trim()
          if (s) change(index, { name: s })
        }}
      />
      <Button icon={Download} label="导出至此节点" disabled={!bitmap} onClick={() => exportTo(index + 1)} />
      <Button icon={Trash2} label="删除节点" onClick={remove} />
    </div>
  )
  return (
    <main
      className={drag ? 'dragging' : ''}
      onDragOver={(e) => {
        e.preventDefault()
        if (e.dataTransfer.types.includes('Files')) highlight(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) highlight(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        highlight(false)
        if (e.dataTransfer.files.length) openFile(Array.from(e.dataTransfer.files))
      }}
    >
      <header>
        <div className="brand">
          <svg
            width="30"
            height="30"
            viewBox="0 0 32 32"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinejoin="round"
          >
            <path d="M3 10 16 3l13 7-13 7z" fill="currentColor" />
            <path d="m3 16 13 7 13-7M3 22l13 7 13-7" />
          </svg>
          <h1>影栈</h1>
        </div>
        <i />
        <input
          ref={input}
          type="file"
          accept={formats}
          aria-label="打开文件"
          hidden
          onChange={(e) => {
            if (e.target.files.length) openFile(Array.from(e.target.files))
            e.target.value = ''
          }}
        />
        <Button icon={FolderOpen} label="打开图片" onClick={open}>
          <span>打开</span>
        </Button>
        <Button icon={Workflow} label="工作流" onClick={() => setModal('flows')}>
          <span>工作流</span>
        </Button>
        <div className="filename">
          {source && <ImageIcon size={14} />}
          <small>{title}</small>
        </div>
        <Button icon={Undo2} label="撤销" disabled={!past.length} onClick={() => undo()} />
        <Button icon={Redo2} label="重做" disabled={!future.length} onClick={() => undo(true)} />
        <i />
        <Button icon={Box} label="模型管理" onClick={() => setModal('models')} />
        <Button icon={Keyboard} className="key" label="快捷键" onClick={() => setModal('keys')} />
        <Button
          icon={Download}
          label="导出图片"
          className="primary"
          disabled={!bitmap}
          onClick={() => exportTo()}
        >
          导出
        </Button>
      </header>
      <nav aria-label="图片工具">
        <div className="title">
          <strong>工具箱</strong>
        </div>
        <Tools
          {...folders}
          current={active?.type}
          image={active?.p.kind === 'image'}
          enabled={!!bitmap}
          add={(leaf) => add(leaf.type, nodes.length, leaf)}
        />
      </nav>
      <button
        className="mobileTools"
        onClick={() => {
          position(nodes.length)
          setModal('add')
        }}
      >
        <FolderOpen size={16} />
        工具箱
        <ChevronRight size={14} />
        <small>{title}</small>
      </button>
      <Stage
        bitmap={bitmap}
        source={source?.key}
        node={active}
        patch={patch}
        tool={tool}
        activate={activate}
        brush={brush}
        open={open}
        view={view}
        setView={setView}
      />
      <aside>
        <section className="stack">
          <div className="title">
            <Layers size={16} />
            <strong>{name || '节点栈'}</strong>
            <code>{nodes.length}</code>
            <span className="grow" />
            <Button
              icon={Plus}
              label="添加节点"
              disabled={!bitmap}
              onClick={() => {
                position(nodes.length)
                setModal('add')
              }}
            >
              添加
            </Button>
          </div>
          <div className="list" ref={list}>
            <button
              className={'source ' + (view === 'original' ? 'highlight' : '')}
              disabled={!bitmap}
              onClick={() => setView('original')}
            >
              <ImageIcon size={15} />
              原图<code>{stages[0] ? stages[0].width + ' × ' + stages[0].height : '—'}</code>
            </button>
            {!nodes.length && (
              <div className="hint">
                <Layers size={25} />
                <strong>还没有节点</strong>
                <p>从工具栏添加操作，按从上到下的顺序处理图片。</p>
              </div>
            )}
            {nodes.map((n, i) => {
              const Icon = icons[n.type]
              const model =
                n.enabled && (n.type === 'sam' || n.type === 'bria')
                  ? availability(n.type, files, choices[n.type])
                  : undefined
              const reason = n.enabled && failure?.id === n.id ? failure.reason : ''
              const transfer = model && activity[n.type]
              const transferring = transfer?.label && !transfer.failed
              const invalid =
                !transferring &&
                (!!reason ||
                  (transfer?.failed && model.state !== 'ready') ||
                  model?.state === 'missing' ||
                  model?.state === 'invalid')
              const waiting = n.type === 'sam' && !n.p.points?.length && !n.p.box
              let status = model && model.precision.toUpperCase() + ' · ' + model.text
              if (model?.state === 'ready' && waiting) status += ' · 等待点选'
              if (model && !waiting && running?.id === n.id) status = running.label
              if (reason) status = brief(reason)
              if (transfer?.label && (model.state !== 'ready' || !transfer.failed))
                status = transfer.failed ? brief(transfer.label) : transfer.label
              return (
                <div
                  key={n.id}
                  data-node-id={n.id}
                  data-state={transferring ? 'loading' : invalid ? 'error' : model?.state}
                  className={'node ' + (n.id === selected ? 'chosen ' : '') + (!n.enabled ? 'muted' : '')}
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/x-step', n.id)}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (e.dataTransfer.types.includes('application/x-step'))
                      e.currentTarget.classList.add('over')
                  }}
                  onDragLeave={(e) => e.currentTarget.classList.remove('over')}
                  onDrop={(e) => {
                    e.currentTarget.classList.remove('over')
                    if (e.dataTransfer.types.includes('application/x-step')) {
                      e.stopPropagation()
                      e.preventDefault()
                      const id = e.dataTransfer.getData('application/x-step')
                      move(
                        nodes.findIndex((item) => item.id === id),
                        i,
                      )
                    }
                  }}
                >
                  <div className="row">
                    <GripVertical size={13} />
                    <code>{String(i + 1).padStart(2, '0')}</code>
                    <button
                      className="nodename"
                      title={n.name}
                      aria-describedby={status ? 'state-' + n.id : undefined}
                      onClick={() => focus(n)}
                    >
                      <Icon size={16} />
                      <small>{n.name}</small>
                    </button>
                    <Button
                      icon={n.enabled ? Eye : EyeOff}
                      label={n.enabled ? '旁路' : '启用'}
                      onClick={() => {
                        change(i, { enabled: !n.enabled })
                        select(n.id)
                        setView('final')
                      }}
                    />
                    <Button
                      icon={n.collapsed ? ChevronRight : ChevronDown}
                      label={n.collapsed ? '展开' : '折叠'}
                      onClick={() => {
                        change(i, { collapsed: !n.collapsed })
                        select(n.id)
                        setView('final')
                      }}
                    />
                  </div>
                  {status && (
                    <div
                      className="node-status"
                      id={'state-' + n.id}
                      title={transfer?.label || reason || model?.missing?.join('、') || status}
                    >
                      {invalid && <AlertCircle size={13} />}
                      <span>{status}</span>
                      {model && model.state !== 'checking' && (invalid || model.state === 'unknown') && (
                        <button aria-label={'管理模型 ' + n.name} onClick={() => setModal('models')}>
                          管理
                        </button>
                      )}
                    </div>
                  )}
                  {n.id === selected && !n.collapsed && actions}
                </div>
              )
            })}
          </div>
        </section>
        <section className="inspector">
          <div className="title">
            <strong>属性</strong>
            {active && (
              <>
                <small>{labels[active.type]}</small>
                <span className="grow" />
                <Button
                  label="重置参数"
                  icon={RotateCcw}
                  onClick={() => {
                    const p = step(active.type, dimensions(index)).p
                    if (active.type === 'watermark') p.kind = active.p.kind
                    change(index, { p })
                  }}
                >
                  重置
                </Button>
              </>
            )}
          </div>
          {active ? (
            <Properties
              key={active.id}
              node={active}
              input={dimensions(index)}
              patch={patch}
              tool={tool}
              activate={activate}
              brush={brush}
              setBrush={setBrush}
              mask={(save) => render(index + 1, save ? 'saveMask' : 'mask')}
              models={() => setModal('models')}
              warn={fail}
            />
          ) : (
            <div className="hint">
              {stages[0] ? (
                <>
                  <strong>{title}</strong>
                  <code>
                    {stages[0].width} × {stages[0].height} px · {stages[0].dpi} DPI
                  </code>
                  <button onClick={() => add('exif')}>查看 EXIF</button>
                </>
              ) : (
                <p>选中节点后，在这里调整参数。</p>
              )}
            </div>
          )}
        </section>
      </aside>
      <footer>
        <span className="light" />
        {busy ? (
          <button className="cancel" onClick={cancel}>
            <span>
              {temporary && view !== 'original' ? '原图预览 · ' : ''}
              {busy}
            </span>
            · 取消
          </button>
        ) : (
          <span>{temporary ? '当前显示原图' : error ? '处理未完成' : bitmap ? '预览就绪' : '本地模式'}</span>
        )}
        <span className="grow" />
        <span className="cache">{stats}</span>
        <PrivacyHint />
      </footer>
      {drag && <div className="drop">松开以打开图片</div>}
      {(error || note) && !modal && (
        <div className={'notice ' + (error ? 'bad' : '')} role="status">
          {error ? <AlertCircle size={18} /> : <Check size={18} />}
          <span>{error || note}</span>
          {error && source && <button onClick={reset}>重试</button>}
          <Button
            label="关闭提示"
            icon={X}
            onClick={() => {
              fail('')
              say('')
            }}
          />
        </div>
      )}
      {modal && (
        <Dialog
          title={
            {
              flows: '工作流',
              models: '模型管理',
              export: '导出图片',
              mask: '蒙版预览',
              add: '添加节点',
              keys: '快捷键',
            }[modal]
          }
          close={close}
          wide={modal === 'export'}
        >
          {modal === 'flows' && <Workflows flow={flow} load={load} warn={fail} close={close} />}
          {modal === 'models' && (
            <Models
              files={files}
              stop={stop}
              refresh={reset}
              choices={choices}
              change={chooseModels}
              activity={(kind, label, failed) =>
                setActivity((prev) => ({ ...prev, [kind]: { label, failed } }))
              }
            />
          )}
          {modal === 'mask' && <Picture blob={result?.blob} />}
          {modal === 'export' && (
            <ExportPanel
              result={result}
              busy={busy}
              run={(opts) => render(limit, 'export', opts)}
              name={baseName}
              nodeTitle={limit ? '至第 ' + limit + ' 步 · ' + nodes[limit - 1].name : '原图'}
              error={error}
              cancel={cancel}
            />
          )}
          {modal === 'add' && (
            <Tools {...folders} enabled={!!bitmap} insert add={(leaf) => add(leaf.type, insert, leaf)} />
          )}
          {modal === 'keys' && (
            <div className="body">
              {Object.entries({
                '⌘ / Ctrl + O': '打开图片',
                '⌘ / Ctrl + V': '粘贴',
                '⌘ / Ctrl + Z': '撤销',
                '⌘ / Ctrl + Shift + Z': '重做',
                '⌘ / Ctrl + D': '复制节点',
                '⌘ / Ctrl + S': '工作流',
                '⌘ / Ctrl + E': '导出图片',
                Delete: '删除节点',
                '空格 + 拖动': '平移画布',
                '滚轮 / + / −': '缩放',
                '0 / 1': '适应 / 原尺寸',
                O: '原图与最终效果',
                Esc: '停止任务或退出工具',
              }).map(([k, v]) => (
                <div className="model" key={k}>
                  <span>{v}</span>
                  <code>{k}</code>
                </div>
              ))}
            </div>
          )}
          {error && modal !== 'export' && <p className="danger">{error}</p>}
        </Dialog>
      )}
    </main>
  )
}
createRoot(document.getElementById('root')).render(<App />)
if (import.meta.env.PROD && 'serviceWorker' in navigator)
  navigator.serviceWorker
    .register(import.meta.env.BASE_URL + 'sw.js', { scope: import.meta.env.BASE_URL })
    .catch((e) => console.warn('离线缓存未启用', e))
