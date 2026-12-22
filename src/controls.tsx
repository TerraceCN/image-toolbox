import React, { useState } from 'react'
import { set } from './storage.ts'
import {
  SquareDashedMousePointer,
  Link,
  Unlink,
  RotateCcw,
  RotateCw,
  FlipHorizontal,
  FlipVertical,
  Upload,
  FolderOpen,
  X,
  Trash2,
  Plus,
  Check,
} from 'lucide-react'
import { type Step, type Params, type Size, masks, uid, autoTile } from './model'

export function Button({
  icon: Icon,
  label,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: any; label: string }) {
  return (
    <button type="button" title={label} aria-label={label} {...props}>
      {Icon && <Icon size={16} />}
      {children}
    </button>
  )
}
export function Num({
  label,
  value,
  on,
  min = -16384,
  max = 16384,
  step = 1,
  range = false,
}: {
  label: string
  value: number
  on: (value: number) => void
  min?: number
  max?: number
  step?: number
  range?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const clamp = (v: number) => Math.min(max, Math.max(min, step === 1 ? Math.round(v) : v))
  return (
    <label className={'field ' + (range ? 'range' : '')}>
      <span>{label}</span>
      {range && (
        <input
          type="range"
          aria-label={label + ' 滑块'}
          value={value}
          min={min}
          max={max}
          step={step}
          onChange={(e) => on(+e.target.value)}
        />
      )}
      <input
        type="number"
        aria-label={label}
        value={draft ?? value}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const t = e.target.value
          setDraft(t)
          if (t !== '' && +t >= min && +t <= max) on(clamp(+t))
        }}
        onBlur={() => {
          if (draft !== null && draft !== '') on(clamp(+draft))
          setDraft(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
      />
    </label>
  )
}
export function Select({
  label,
  options,
  value,
  on,
}: {
  label: string
  options: Record<string, string> | string[]
  value: string
  on: (s: string) => void
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <select aria-label={label} value={value} onChange={(e) => on(e.target.value)}>
        {(Array.isArray(options) ? options.map((o) => [o, o]) : Object.entries(options)).map(([a, b]) => (
          <option key={a} value={a}>
            {b}
          </option>
        ))}
      </select>
    </label>
  )
}
export const Toggle = ({ label, checked, on }) => (
  <label className="toggle">
    <input type="checkbox" checked={checked} onChange={(e) => on(e.target.checked)} />
    {label}
  </label>
)
export const Color = ({ label, value, on }) => (
  <label className="field">
    <span>{label}</span>
    <input type="color" value={value} onChange={(e) => on(e.target.value)} />
    <code>{value}</code>
  </label>
)
export function UploadFile({ label, accept, on, multiple = false, className = '' }) {
  return (
    <label
      className={'upload ' + className}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.currentTarget.querySelector('input')?.click()
      }}
    >
      <Upload size={15} />
      {label}
      <input
        type="file"
        hidden
        accept={accept}
        multiple={multiple}
        aria-label={label}
        onChange={(e) => {
          const files = Array.from(e.target.files || [])
          if (files.length) on(multiple ? files : files[0])
          e.target.value = ''
        }}
      />
    </label>
  )
}
export const formats = '.jpeg,.jpg,.png,.avif,.bmp,.webp'

// The browser receives pointer and keyboard activation on the file input itself.
export function ImagePicker({
  primary = false,
  inputRef,
  onOpen,
}: {
  primary?: boolean
  inputRef?: React.Ref<HTMLInputElement>
  onOpen: (files: File[]) => void
}) {
  return (
    <span className={'upload image-picker' + (primary ? ' primary' : '')}>
      <FolderOpen size={16} aria-hidden="true" />
      <span aria-hidden="true">{primary ? '选择图片' : '打开'}</span>
      <input
        ref={inputRef}
        type="file"
        aria-label={primary ? '选择图片' : '打开文件'}
        title={primary ? '选择图片' : '打开图片'}
        accept={formats}
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files || [])
          e.currentTarget.value = ''
          if (files.length) onOpen(files)
        }}
      />
    </span>
  )
}
export function fitRect(p: Params, w: number, h: number) {
  const ratio = p.ratio && p.ratio !== '自由' ? p.ratio.split(':').reduce((a, b) => +a / +b) : 0
  let width = Math.min(w, Math.max(1, p.width)),
    height = Math.min(h, Math.max(1, p.height))
  if (ratio) {
    width = Math.min(width, h * ratio)
    height = width / ratio
  }
  width = Math.max(1, Math.round(width))
  height = Math.max(1, Math.round(height))
  return {
    width,
    height,
    x: Math.max(0, Math.min(w - width, Math.round(p.x))),
    y: Math.max(0, Math.min(h - height, Math.round(p.y))),
  }
}
export type Tool =
  | 'pan'
  | 'crop'
  | 'horizontal'
  | 'vertical'
  | 'drag'
  | 'pick'
  | 'positive'
  | 'negative'
  | 'box'
  | 'add'
  | 'erase'
interface Props {
  node: Step
  input: Size & { meta?: Record<string, string> }
  patch: (p: Params) => void
  tool: Tool
  activate: (t: Tool) => void
  brush: number
  setBrush: (n: number) => void
  mask: (save: boolean) => void
  models: () => void
  warn: (s: string) => void
}
export function Properties({
  node,
  input,
  patch,
  tool,
  activate,
  brush,
  setBrush,
  mask,
  models,
  warn,
}: Props) {
  const { type: t, p } = node,
    { width: w, height: h } = input
  const num = (k: string, l: string, min = 1, max = 16384, step = 1, range = false) => (
    <Num label={l} value={p[k]} min={min} max={max} step={step} range={range} on={(v) => patch({ [k]: v })} />
  )
  const choice = (k: string, l: string, options: string[] | Record<string, string>) => (
    <Select label={l} value={p[k]} options={options} on={(v) => patch({ [k]: v })} />
  )
  const check = (k: string, l: string) => <Toggle label={l} checked={p[k]} on={(v) => patch({ [k]: v })} />
  const color = (k: string, l: string) => <Color label={l} value={p[k]} on={(v) => patch({ [k]: v })} />
  const action = (k: Tool, l: string) => (
    <button className={tool === k ? 'active' : ''} onClick={() => activate(k)}>
      {l}
    </button>
  )
  const file = (k: string, l: string) => (
    <div className="line">
      <UploadFile
        label={l}
        accept={k === 'font' ? '.ttf,.otf' : formats}
        on={async (f: File) => {
          try {
            if (f.size > 64 * 1024 * 1024) throw Error('资源文件超过 64 MB。')
            const id = uid()
            await set('asset:' + id, f)
            patch({ [k + 'Id']: id, [k + 'Name']: f.name })
          } catch (e) {
            warn(String(e))
          }
        }}
      />
      {p[k + 'Id'] && (
        <Button
          label={'移除' + l}
          icon={X}
          onClick={() => patch({ [k + 'Id']: undefined, [k + 'Name']: undefined })}
        >
          <small>{p[k + 'Name']}</small>
        </Button>
      )}
    </div>
  )
  const angle = num('angle', '角度 °', -180, 180, 0.1, true)
  const dims = (
    <div className="line">
      {num('width', '宽')}
      {num('height', '高')}
    </div>
  )
  const editCrop = (v: Params) => {
    const next = { ...p, ...v }
    if ('height' in v && p.ratio !== '自由') {
      const [a, b] = p.ratio.split(':').map(Number)
      next.width = (v.height * a) / b
    }
    patch({ ...v, ...fitRect(next, w, h) })
  }
  const [tag, setTag] = useState('Artist'),
    [value, setValue] = useState('')
  return (
    <div className="properties">
      {t === 'crop' && (
        <>
          <div className="line">
            {action('crop', '框选')}
            {action('horizontal', '拉水平线')}
            {action('vertical', '拉垂直线')}
          </div>
          <p>在图上拖出裁剪框，或沿画面中应当水平、垂直的边缘划线调平。</p>
          {check('trim', '自动裁边')}
          {!p.trim && (
            <>
              <Select
                label="比例"
                value={p.ratio}
                options={['自由', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '5:4']}
                on={(ratio) => editCrop({ ratio })}
              />
              <div className="line">
                <Num label="宽" value={p.width} min={1} max={w} on={(width) => editCrop({ width })} />
                <Num label="高" value={p.height} min={1} max={h} on={(height) => editCrop({ height })} />
              </div>
              <div className="line">
                <Num label="X" value={p.x} min={0} max={w - 1} on={(x) => editCrop({ x })} />
                <Num label="Y" value={p.y} min={0} max={h - 1} on={(y) => editCrop({ y })} />
              </div>
              {choice('grid', '构图线', ['无', '三分线', '黄金分割', '对角线', '中心线'])}
            </>
          )}
          {angle}
          <button className="primary" onClick={() => activate('pan')}>
            查看裁剪结果
          </button>
        </>
      )}
      {t === 'rotate' && (
        <>
          <div className="line">
            <Button
              icon={RotateCcw}
              label="左转 90°"
              onClick={() => patch({ angle: ((p.angle + 450) % 360) - 180 })}
            >
              左转
            </Button>
            <Button
              icon={RotateCw}
              label="右转 90°"
              onClick={() => patch({ angle: ((p.angle + 630) % 360) - 180 })}
            >
              右转
            </Button>
          </div>
          {angle}
          <div className="line">
            {[
              ['flipX', '水平翻转', FlipHorizontal],
              ['flipY', '垂直翻转', FlipVertical],
            ].map(([key, label, Icon]: any) => (
              <Button
                key={key}
                label={label}
                icon={Icon}
                className={p[key] ? 'active' : ''}
                onClick={() => patch({ [key]: !p[key] })}
              >
                {label}
              </Button>
            ))}
          </div>
        </>
      )}
      {t === 'canvas' && (
        <>
          {dims}
          <div className="field">
            <span>锚点</span>
            <div className="anchors">
              {Array.from({ length: 9 }, (_, i) => (
                <button
                  key={i}
                  aria-label={'锚点 ' + (i + 1)}
                  className={p.anchor === i ? 'active' : ''}
                  onClick={() => patch({ anchor: i })}
                >
                  {p.anchor === i ? '●' : '·'}
                </button>
              ))}
            </div>
          </div>
          <Toggle
            label="透明留白"
            checked={p.fill === 'transparent'}
            on={(v) => patch({ fill: v ? 'transparent' : '#ffffff' })}
          />
          {p.fill !== 'transparent' && color('fill', '填充')}
        </>
      )}
      {t === 'resize' && (
        <>
          {choice('unit', '单位', ['像素', '百分比'])}
          {p.unit === '百分比' ? (
            num('percent', '缩放 %', 0.1, 2000, 0.1)
          ) : (
            <div className="line">
              <Num
                label="宽"
                value={p.width}
                min={1}
                on={(width) =>
                  patch({ width, ...(p.locked ? { height: Math.max(1, Math.round((width * h) / w)) } : {}) })
                }
              />
              <Button
                label="锁定宽高比"
                icon={p.locked ? Link : Unlink}
                className={p.locked ? 'active' : ''}
                onClick={() =>
                  patch({
                    locked: !p.locked,
                    ...(!p.locked ? { height: Math.round((p.width * h) / w) } : {}),
                  })
                }
              />
              <Num
                label="高"
                value={p.height}
                min={1}
                on={(height) =>
                  patch({ height, ...(p.locked ? { width: Math.max(1, Math.round((height * w) / h)) } : {}) })
                }
              />
            </div>
          )}
          {choice('method', '重采样', { lanczos: 'Lanczos', bilinear: '双线性', nearest: '最近邻' })}
        </>
      )}
      {t === 'dpi' && (
        <>
          {num('dpi', 'DPI', 1, 12000)}
          {check('print', '按打印尺寸重采样')}
          {p.print ? (
            <>
              <div className="line">
                {num('cmW', '宽 cm', 0.01, 1000, 0.01)}
                {num('cmH', '高 cm', 0.01, 1000, 0.01)}
              </div>
              <p>
                输出 {Math.round((p.cmW * p.dpi) / 2.54)} × {Math.round((p.cmH * p.dpi) / 2.54)} px
              </p>
            </>
          ) : (
            <p>
              保持像素不变，打印尺寸为 {((w * 2.54) / p.dpi).toFixed(1)} × {((h * 2.54) / p.dpi).toFixed(1)}{' '}
              cm。导出时请保留元数据。
            </p>
          )}
        </>
      )}
      {t === 'watermark' && (
        <>
          <div className="line">
            {choice('kind', '类型', { text: '文字', image: '图片' })}
            {choice('mode', '排列', { single: '单个', tile: '满屏', stagger: '交错' })}
          </div>
          {p.kind === 'text' ? (
            <>
              <textarea
                aria-label="水印文字"
                rows={2}
                value={p.text}
                onChange={(e) => patch({ text: e.target.value })}
              />
              <div className="tokens">
                {['{name}', '{date}', '{width}', '{height}'].map((v) => (
                  <button key={v} onClick={() => patch({ text: p.text + v })}>
                    {v}
                  </button>
                ))}
              </div>
              <div className="line">
                {p.fontId ? (
                  <small>已用导入字体</small>
                ) : (
                  choice('font', '字体', { 'sans-serif': '思源黑体', serif: '思源宋体' })
                )}
                {num('size', '字号', 1, 2000)}
              </div>
              <div className="line">
                {check('bold', '粗体')}
                {check('italic', '斜体')}
                {color('color', '颜色')}
              </div>
              {file('font', '导入字体')}
            </>
          ) : (
            <>
              {file('image', '选择水印图')}
              {num('scale', '缩放倍数', 0.01, 20, 0.01)}
            </>
          )}
          {num('opacity', '不透明度', 0, 1, 0.01, true)}
          {angle}
          {p.mode !== 'single' && (
            <div className="line">
              {num('gapX', '横间距', 0)}
              {num('gapY', '纵间距', 0)}
            </div>
          )}
          {autoTile(node) ? (
            <p>横向沿文字行，纵向垂直于文字行。净间距按旋转前的排版框计算（px），整组随文字旋转。</p>
          ) : (
            <div className="line">
              {action('drag', '拖动定位')}
              {num('x', 'X', -16384)}
              {num('y', 'Y', -16384)}
            </div>
          )}
        </>
      )}
      {t === 'chroma' && (
        <>
          <div className="line">
            <button onClick={() => patch({ color: '#00ff00' })}>绿幕</button>
            <button onClick={() => patch({ color: '#0000ff' })}>蓝幕</button>
            {action('pick', '吸管')}
          </div>
          {color('color', '去除颜色')}
          {num('tolerance', '容差', 0, 100, 1, true)}
          {num('spill', '去溢色', 0, 100, 1, true)}
        </>
      )}
      {(t === 'sam' || t === 'bria') && (
        <>
          <div className="line">
            <strong className="model-title">
              {t === 'sam' && <SquareDashedMousePointer size={16} />}
              {t === 'sam' ? 'SAM 2.1 Tiny' : 'BRIA RMBG-2.0'}
            </strong>
            <button onClick={models}>管理模型</button>
          </div>
          {t === 'sam' ? (
            <>
              <div className="line">
                {action('positive', '正点')}
                {action('negative', '负点')}
                {action('box', '框选')}
                <button onClick={() => patch({ points: [], box: undefined })}>清空</button>
              </div>
              <p>
                点击保留或排除的区域，也可拖出目标框。已选 {p.points.length} 个点{p.box ? '、1 个框' : ''}。
              </p>
            </>
          ) : (
            <p>启用节点后自动在本机推理。需 WebGPU 和已授权的 BRIA 权重。仅限非商业用途，商用须另获授权。</p>
          )}
        </>
      )}
      {masks.includes(t) && (
        <>
          <div className="line">
            {action('add', '加笔')}
            {action('erase', '减笔')}
            <button onClick={() => patch({ strokes: [] })}>清除笔迹</button>
          </div>
          <Num label="笔刷半径" value={brush} on={setBrush} min={1} max={500} range />
          {num('feather', '羽化', 0, 64, 1, true)}
          {num('smooth', '平滑', 0, 32, 1, true)}
          {num('expand', '收缩 / 扩展', -64, 64, 1, true)}
          {check('invert', '反转蒙版')}
          {t === 'mask' && file('mask', '导入蒙版')}
          <div className="line">
            <button onClick={() => mask(false)}>预览蒙版</button>
            <button onClick={() => mask(true)}>导出蒙版</button>
          </div>
        </>
      )}
      {t === 'background' && (
        <>
          {choice('mode', '背景', {
            transparent: '透明',
            solid: '纯色',
            gradient: '渐变',
            image: '图片',
            blur: '模糊',
          })}
          {['solid', 'gradient'].includes(p.mode) && color('color', '颜色')}
          {p.mode === 'gradient' && (
            <>
              {color('color2', '终点')}
              {angle}
            </>
          )}
          {p.mode === 'image' && file('image', '选择背景图')}
          {p.mode === 'blur' && num('blur', '模糊半径', 1, 120, 1, true)}
        </>
      )}
      {t === 'exif' && (
        <>
          {check('privacy', '清除隐私信息')}
          <input aria-label="EXIF 字段" value={tag} list="fields" onChange={(e) => setTag(e.target.value)} />
          <datalist id="fields">
            {[
              'Artist',
              'Copyright',
              'ImageDescription',
              'Make',
              'Model',
              'Software',
              'DateTime',
              'DateTimeOriginal',
              'UserComment',
              'LensMake',
              'LensModel',
              'FNumber',
              'ExposureTime',
              'ISOSpeedRatings',
              'FocalLength',
              'WhiteBalance',
              'GPSLatitude',
              'GPSLatitudeRef',
              'GPSLongitude',
              'GPSLongitudeRef',
              'XPTitle',
              'XPSubject',
              'XPComment',
              'XPKeywords',
            ].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </datalist>
          <div className="line">
            <input
              aria-label="EXIF 值"
              placeholder="输入字段值"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <Button
              icon={Check}
              label="写入字段"
              disabled={!tag || !value}
              onClick={() => {
                patch({ set: { ...p.set, [tag]: value }, remove: p.remove.filter((k) => k !== tag) })
                setValue('')
              }}
            >
              写入
            </Button>
          </div>
          <p>选中已有字段即可修改，方向和尺寸随输出同步。</p>
          {Object.entries({ ...input.meta, ...p.set }).map(([k, v]) => (
            <div key={k} className={p.remove.includes(k) ? 'tag removed' : 'tag'}>
              <button
                onClick={() => {
                  setTag(k)
                  setValue(String(v))
                }}
              >
                <span>{k}</span>
                <small>{String(v)}</small>
              </button>
              <Button
                icon={p.remove.includes(k) ? Plus : Trash2}
                label={p.remove.includes(k) ? '恢复字段' : '删除字段'}
                onClick={() => {
                  const values = { ...p.set }
                  delete values[k]
                  patch({
                    set: values,
                    remove: p.remove.includes(k) ? p.remove.filter((x) => x !== k) : [...p.remove, k],
                  })
                }}
              />
            </div>
          ))}
        </>
      )}
    </div>
  )
}
