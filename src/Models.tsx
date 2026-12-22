import React, { useEffect, useRef, useState } from 'react'
import { Download, RotateCw, SquareDashedMousePointer, Trash2 } from 'lucide-react'
import { Button, UploadFile } from './controls'
import { del, localRoot } from './storage.ts'
import { availability, type Files, type Preferences } from './modelFiles'
import { briaParts, kinds, mirror, required, sources, totalBytes, type ModelKind } from './modelCatalog'
import { importModels, installModel } from './modelInstall'

const mib = (n: number) => (n / 1048576).toFixed(1) + ' MiB'
const labels = {
  mounted: '本机挂载',
  missing: '未导入',
  unknown: '状态未知',
  invalid: '长度校验失败',
  badMount: '挂载长度异常',
}
type Update = { kind?: ModelKind; label: string; bytes?: number; error?: boolean }
type Props = {
  files: Files
  choices: Preferences
  change: (choices: Preferences) => void
  stop: () => void
  refresh: () => void
  activity: (kind: ModelKind, label: string, failed: boolean) => void
}
function Source({ kind }: { kind: ModelKind }) {
  const { repo, revision, path } = sources[kind]
  return (
    <>
      <p>
        <a target="_blank" rel="noreferrer" href={'https://huggingface.co/' + repo + '/tree/' + revision}>
          {repo}
        </a>
        {' · '}版本 <code>{revision.slice(0, 8)}</code>
        {' · '}
        {kind === 'sam' ? (
          <a target="_blank" rel="noreferrer" href="https://www.apache.org/licenses/LICENSE-2.0">
            Apache-2.0
          </a>
        ) : (
          <a target="_blank" rel="noreferrer" href="https://creativecommons.org/licenses/by-nc/4.0/">
            CC BY-NC 4.0
          </a>
        )}
      </p>
      {kind === 'bria' && (
        <>
          <p id="bria-terms">
            <strong>BRIA AI · 仅限非商业用途，商用须另获授权。</strong>
            下载分为 6 片，校验后按顺序还原原始权重。推理时仅在内存中调整模型以兼容 WebGPU。
          </p>
          <p>
            <a href={'https://huggingface.co/' + repo} target="_blank" rel="noreferrer">
              模型主页
            </a>
            {' · '}
            <a href={mirror + path + 'NOTICE.md'} target="_blank" rel="noreferrer">
              署名与说明
            </a>
            {' · '}
            <a href={mirror + path + 'LICENSE.txt'} target="_blank" rel="noreferrer">
              许可全文
            </a>
          </p>
        </>
      )}
    </>
  )
}

export function Models({ files, choices, change, stop, refresh, activity }: Props) {
  const [gpu, say] = useState('正在检测 WebGPU')
  const [saving, setSaving] = useState(false)
  const [update, setUpdate] = useState<Update>()
  const controller = useRef<AbortController>(null)
  const verifiedBriaParts = useRef<Blob[]>([])
  useEffect(() => {
    ;(async () => {
      try {
        const a = await (navigator as any).gpu?.requestAdapter()
        say(
          a
            ? 'WebGPU 可用　' + (a.info?.vendor || '')
            : isSecureContext
              ? '未找到 WebGPU 适配器，请开启硬件加速。'
              : 'WebGPU 需要 HTTPS 或 localhost。',
        )
      } catch (e) {
        say(String(e))
      }
    })()
    return () => controller.current?.abort()
  }, [])
  const run = async (
    kind: ModelKind | undefined,
    label: string,
    task: (signal: AbortSignal) => Promise<void>,
  ) => {
    if (controller.current) return
    if (kind !== 'bria' || update?.kind !== 'bria' || !update.error) verifiedBriaParts.current = []
    const current = new AbortController()
    controller.current = current
    setSaving(true)
    setUpdate({ kind, label })
    stop()
    if (kind) activity(kind, '正在下载 FP16…', false)
    try {
      await task(current.signal)
      verifiedBriaParts.current = []
      setUpdate({ kind, label: '模型缓存已更新' })
      if (!kind) for (const k of kinds) activity(k, '', false)
      if (kind) activity(kind, '', false)
    } catch (e) {
      const cancelled = current.signal.aborted
      const msg = cancelled
        ? '已取消，原有缓存未变。'
        : e?.name === 'QuotaExceededError'
          ? '浏览器空间不足，请清理存储后重试。'
          : e instanceof TypeError
            ? '请求失败，请检查网络和跨域设置。'
            : e?.message || '模型更新失败。'
      if (cancelled) verifiedBriaParts.current = []
      const saved = verifiedBriaParts.current.length
      const hint = saved ? ' 已校验 ' + saved + '/' + briaParts.length + ' 片，在本窗口重试可复用。' : ''
      setUpdate({ kind, label: msg + hint, error: !cancelled })
      // Keep file names on the card so a transport error is not classified as an ONNX load failure.
      if (kind) activity(kind, cancelled ? '' : msg.split(' · ').at(-1), !cancelled)
    } finally {
      controller.current = null
      setSaving(false)
      refresh()
    }
  }
  const download = (kind: ModelKind) =>
    run(kind, '准备下载 FP16', (signal) =>
      installModel(
        kind,
        signal,
        (label, bytes) => {
          setUpdate({ kind, label, bytes })
          activity(
            kind,
            label.startsWith('下载') ? '正在下载 FP16…' : label.startsWith('校验') ? '正在校验模型…' : label,
            false,
          )
        },
        verifiedBriaParts.current,
      ),
    )
  const notice = (kind?: ModelKind) =>
    update &&
    update.kind === kind && (
      <div className="model-notice" role={update.error ? 'alert' : 'status'}>
        <span className={update.error ? 'danger' : ''}>{update.label}</span>
        {saving && kind && update.bytes != null && (
          <>
            <progress
              aria-label={sources[kind].title + ' 下载进度'}
              value={update.bytes}
              max={totalBytes(kind)}
            />
            <span>
              {mib(update.bytes)} / {mib(totalBytes(kind))}
            </span>
          </>
        )}
        {saving && <button onClick={() => controller.current?.abort()}>取消{kind ? '下载' : '更新'}</button>}
      </div>
    )
  return (
    <div className="body model-manager">
      <div className="model">
        <strong>{gpu}</strong>
        <Button
          icon={RotateCw}
          label="重新检查模型"
          disabled={saving}
          onClick={() => {
            verifiedBriaParts.current = []
            setUpdate(undefined)
            for (const k of kinds) activity(k, '', false)
            refresh()
          }}
        >
          重新检查
        </Button>
      </div>
      <p>
        自动模式优先使用完整的 FP16，缺失时使用整套 FP32。{localRoot ? '缓存优先于本机只读挂载。' : ''}
        仅点击下载才获取权重，关闭窗口会取消下载。
      </p>
      {kinds.map((kind) => {
        const { title } = sources[kind]
        const state = availability(kind, files, choices[kind])
        const retry = update?.kind === kind && update.error
        const names = [
          ...required[kind].fp16,
          ...required[kind].fp32,
          ...(kind === 'bria' ? ['model.onnx_data'] : []),
        ]
        return (
          <section className="model-card" key={kind} data-model={kind}>
            <div className="model">
              <strong className="model-title">
                {kind === 'sam' ? <SquareDashedMousePointer size={16} /> : 'BRIA '}
                {title}
              </strong>
              <select
                aria-label={title + ' 精度'}
                value={choices[kind]}
                disabled={saving}
                onChange={(e) => {
                  change({ ...choices, [kind]: e.target.value })
                  activity(kind, '', false)
                  refresh()
                }}
              >
                <option value="auto">自动</option>
                <option value="fp16">FP16</option>
                <option value="fp32">FP32</option>
              </select>
            </div>
            <Source kind={kind} />
            <small>下载来源 · {new URL(mirror).hostname}</small>
            <div className="model model-action">
              <span>FP16 · {mib(totalBytes(kind))}</span>
              <button
                disabled={saving}
                aria-label={(retry ? '重试下载 ' : '下载 ') + title + ' FP16'}
                aria-describedby={kind === 'bria' ? 'bria-terms' : undefined}
                onClick={() => download(kind)}
              >
                <Download size={14} />
                {retry
                  ? '重试下载'
                  : availability(kind, files, 'fp16').text === '已缓存'
                    ? '重新下载'
                    : '下载模型'}
              </button>
            </div>
            {notice(kind)}
            <details>
              <summary>
                {state.precision.toUpperCase()} · {state.text} · 文件与缓存
              </summary>
              {names.map((name) => (
                <div className="model model-file" key={name}>
                  <code>{name}</code>
                  {files[name] === 'cached' || files[name] === 'invalid' ? (
                    <Button
                      label={'移除缓存 ' + name}
                      icon={Trash2}
                      disabled={saving}
                      onClick={() => run(undefined, '移除缓存', () => del('model:' + name))}
                    >
                      {files[name] === 'invalid' ? '校验失败' : '已缓存'}
                    </Button>
                  ) : (
                    <small>
                      {name === 'model.onnx_data' ? '可选 · ' : ''}
                      {labels[files[name]] || '检查中'}
                    </small>
                  )}
                </div>
              ))}
            </details>
          </section>
        )
      })}
      {notice()}
      {!saving && (
        <UploadFile
          label="导入模型文件"
          multiple
          accept=".onnx,.onnx_data"
          on={(input: File[]) => run(undefined, '正在校验导入文件…', (signal) => importModels(input, signal))}
        />
      )}
      <p>仅导入已获授权的原始文件。FP16 按版本校验，FP32 可继续使用旧文件和缓存。模型仅保存在此浏览器中。</p>
    </div>
  )
}
