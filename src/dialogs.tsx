import React, { useEffect, useState, useRef } from 'react'
import { get, set, del, setMany, localRoot } from './storage.ts'
import { modelNames, required } from './modelFiles'
import { SquareDashedMousePointer, X, Download, Save, Trash2, FolderOpen, Copy, RotateCw } from 'lucide-react'
import { Button, Color, Toggle, Num, Select, UploadFile } from './controls'
import { pack, unpack, type Flow } from './model'
export const download = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
export function Picture({ blob }: { blob: Blob }) {
  const preview = useRef<HTMLImageElement>(null)
  useEffect(() => {
    if (!blob) return
    const u = URL.createObjectURL(blob)
    preview.current.src = u
    return () => URL.revokeObjectURL(u)
  }, [blob])
  return blob ? <img ref={preview} alt="输出预览" className="preview" /> : null
}
export function Dialog({ title, close, children, wide = false }) {
  const el = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    el.current?.showModal()
  }, [])
  return (
    <dialog ref={el} className={wide ? 'wide' : ''} onCancel={close}>
      <div className="title">
        <strong>{title}</strong>
        <Button label="关闭" icon={X} onClick={close} />
      </div>
      {children}
    </dialog>
  )
}
export function Workflows({ flow, load, warn, close }) {
  const [list, setList] = useState<Flow[]>([]),
    [name, rename] = useState(flow.name)
  useEffect(() => {
    get('flows')
      .then((v) => setList(v || []))
      .catch((e) => warn(String(e)))
  }, [])
  const run = async (fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (e) {
      warn(e.message)
    }
  }
  const current = { ...flow, name: name.trim() || '未命名工作流' }
  const save = (as: boolean) =>
    run(async () => {
      const target = as ? prompt('另存为', current.name + ' 副本')?.trim() : current.name
      if (!target) return
      const stored: Flow[] = (await get('flows')) || []
      if (
        stored.some((x) => x.name === target) &&
        (as || target !== flow.name) &&
        !confirm('覆盖同名工作流？')
      )
        return
      const next = { ...flow, name: target }
      await set('flows', [next, ...stored.filter((x) => x.name !== target)])
      load(next, true)
      close()
    })
  return (
    <div className="body">
      <input
        aria-label="工作流名称"
        value={name}
        onChange={(e) => rename(e.target.value)}
        placeholder="工作流名称"
      />
      <div className="line">
        <Button label="保存" icon={Save} className="primary" onClick={() => save(false)}>
          保存
        </Button>
        <Button label="另存为" icon={Copy} onClick={() => save(true)}>
          另存为
        </Button>
        <button
          onClick={() => {
            load({ name: '', nodes: [], version: 1 })
            close()
          }}
        >
          清空节点
        </button>
      </div>
      <div className="line">
        <button
          onClick={() =>
            download(
              new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' }),
              current.name + '.json',
            )
          }
        >
          导出 JSON
        </button>
        <button onClick={() => run(async () => download(await pack(current), current.name + '.zip'))}>
          导出资源包
        </button>
        <UploadFile
          label="导入"
          accept=".zip,.json"
          on={(file) =>
            run(async () => {
              load(await unpack(file))
              close()
            })
          }
        />
      </div>
      <p>JSON 引用本机资源。ZIP 包含水印、字体、背景图和蒙版，可换设备使用。工作流不包含原图和 AI 权重。</p>
      <h4>此浏览器中的工作流</h4>
      {!list.length && <p>尚未保存工作流。</p>}
      {list.map((item) => (
        <div className="line saved" key={item.name}>
          <Button
            label={'加载 ' + item.name}
            icon={FolderOpen}
            onClick={() => {
              load(item)
              close()
            }}
          >
            {item.name}
          </Button>
          <small>{item.nodes.length} 步</small>
          <Button
            label={'删除 ' + item.name}
            icon={Trash2}
            onClick={() =>
              run(async () => {
                if (!confirm('删除「' + item.name + '」？')) return
                const next = list.filter((i) => i.name !== item.name)
                await set('flows', next)
                setList(next)
              })
            }
          />
        </div>
      ))}
    </div>
  )
}
export function Models({ files, stop, refresh, warn }) {
  const [gpu, say] = useState('正在检测 WebGPU')
  const [saving, setSaving] = useState(false)
  const changeFiles = async (fn: () => Promise<void>) => {
    if (saving) return
    setSaving(true)
    stop()
    let error: string
    try {
      await fn()
    } catch (e) {
      error = '模型更新失败　' + e.message
    }
    refresh()
    if (error) warn(error)
    setSaving(false)
  }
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
  }, [])
  return (
    <div className="body">
      <div className="model">
        <strong>{gpu}</strong>
        <Button icon={RotateCw} label="重新检查模型" disabled={saving} onClick={refresh}>
          重新检查
        </Button>
      </div>
      <p>
        {localRoot
          ? '仅加载本地授权权重。首次使用会从同源 /models 目录读取并缓存，手动导入的文件优先。'
          : '本站不提供权重。请选择已获授权的本地模型文件，文件仅保存在此浏览器中。'}
      </p>
      {modelNames.map((name, i) => (
        <React.Fragment key={name}>
          {i === 0 && (
            <h4 className="model-title">
              <SquareDashedMousePointer size={16} />
              SAM 2.1 Tiny · ONNX Community
            </h4>
          )}
          {i === required.sam.length && <h4>BRIA RMBG-2.0 · 需自行取得授权</h4>}
          <div className="model">
            <code>{name}</code>
            {files[name] === 'cached' ? (
              <Button
                label={'移除缓存 ' + name}
                icon={Trash2}
                disabled={saving}
                onClick={() => changeFiles(() => del('model:' + name))}
              >
                已缓存
              </Button>
            ) : (
              <small>
                {name === 'model.onnx_data' ? '可选 · ' : ''}
                {{ mounted: '本机挂载', missing: '未导入', unknown: '状态未知' }[files[name]] || '检查中'}
              </small>
            )}
          </div>
        </React.Fragment>
      ))}
      {saving ? (
        <p>正在更新本机缓存…</p>
      ) : (
        <UploadFile
          label="导入模型文件"
          multiple
          accept=".onnx,.onnx_data"
          on={(files: File[]) => {
            if (files.some((f) => !modelNames.includes(f.name)))
              return warn('文件名不匹配，请按上方列表选择。')
            if (files.some((f) => !f.size || f.type.includes('html'))) return warn('请选择非空模型文件。')
            return changeFiles(() => setMany(files.map((f) => ['model:' + f.name, f])))
          }}
        />
      )}
    </div>
  )
}
export const exportDefaults = {
  format: 'png',
  quality: 88,
  compression: 6,
  lossless: false,
  fill: '#ffffff',
  metadata: true,
  icc: true,
  target: 0,
}
export function ExportPanel({ result, busy, run, name, nodeTitle, error, cancel }) {
  const [opts, change] = useState(exportDefaults)
  const update = (p: any) => change({ ...opts, ...p })
  const { format, quality, compression, lossless, fill, metadata, icc, target } = opts
  const solid = ['jpeg', 'bmp'].includes(format),
    limited = ['bmp', 'avif'].includes(format)
  const lossy = format === 'jpeg' || (['webp', 'avif'].includes(format) && !lossless)
  useEffect(() => {
    const id = setTimeout(
      () =>
        run({
          ...opts,
          metadata: metadata && format !== 'avif',
          icc: icc && !limited,
          lossless: !lossy,
          target: lossy ? target : 0,
          signature: JSON.stringify(opts),
        }),
      300,
    )
    return () => clearTimeout(id)
  }, [opts])
  const dirty = result?.signature !== JSON.stringify(opts)
  return (
    <div className="export">
      <section className="output">
        <Picture blob={dirty ? undefined : result?.blob} />
        {busy && <button onClick={cancel}>{busy} · 取消</button>}
      </section>
      <div className="body">
        <strong>{nodeTitle}</strong>
        <Select
          label="格式"
          value={format}
          options={{ jpeg: 'JPEG', png: 'PNG', webp: 'WebP', avif: 'AVIF', bmp: 'BMP' }}
          on={(format) => update({ format })}
        />
        {['webp', 'avif'].includes(format) && (
          <Toggle label="无损压缩" checked={lossless} on={(lossless) => update({ lossless })} />
        )}
        {lossy && (
          <>
            <Num label="质量" value={quality} min={1} max={100} range on={(quality) => update({ quality })} />
            <Num label="目标 KB" value={target} min={0} max={120000} on={(target) => update({ target })} />
            <p>填 0 不限大小。以所选质量为上限尝试压缩。</p>
          </>
        )}
        {format === 'png' && (
          <Num
            label="压缩"
            value={compression}
            min={0}
            max={9}
            range
            on={(compression) => update({ compression })}
          />
        )}
        {solid && <Color label="透明底色" value={fill} on={(fill) => update({ fill })} />}
        {!limited ? (
          <>
            <Toggle label="保留 EXIF 和 DPI" checked={metadata} on={(metadata) => update({ metadata })} />
            <Toggle label="保留 ICC" checked={icc} on={(icc) => update({ icc })} />
          </>
        ) : format === 'bmp' ? (
          <>
            <Toggle label="保留 DPI" checked={metadata} on={(metadata) => update({ metadata })} />
            <p>BMP 不写入 EXIF 和 ICC。</p>
          </>
        ) : (
          <p>AVIF 不写入 EXIF、DPI 和 ICC。</p>
        )}
        {error && <p className="danger">{error}</p>}
        {result && !dirty && (
          <>
            <code>
              {(result.blob.size / 1024).toFixed(1)} KB {lossy ? ' · 质量 ' + result.quality : ''}
            </code>
            {lossy && !!target && result.blob.size > target * 1024 && (
              <p className="danger">已尝试降质，仍超过目标大小。</p>
            )}
          </>
        )}
        <div className="line">
          <Button icon={RotateCw} label="刷新预览" onClick={() => change({ ...opts })} />
          <Button
            icon={Download}
            className="primary"
            label="下载图片"
            disabled={dirty || !result || !!busy || !!error}
            onClick={() => download(result.blob, name + '-edited.' + (format === 'jpeg' ? 'jpg' : format))}
          >
            下载图片
          </Button>
        </div>
      </div>
    </div>
  )
}
