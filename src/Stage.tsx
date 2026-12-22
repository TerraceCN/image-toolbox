import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ZoomIn, ZoomOut, Maximize, Hand, FolderOpen } from 'lucide-react'
import { Button, fitRect, type Tool } from './controls'
import type { Step, Params } from './model'

type Point = [number, number]
type Props = {
  bitmap?: ImageBitmap
  tool: Tool
  node?: Step
  patch: (p: Params) => void
  activate: (t: Tool) => void
  brush: number
  open: () => void
  view: string
  setView: (v: string) => void
  source: string
}
const instructions = {
  crop: '拖出裁剪区域',
  horizontal: '沿水平参考线拖动',
  vertical: '沿垂直参考线拖动',
  drag: '拖动水印中心',
  pick: '点击画面取色',
  positive: '点击保留区域',
  negative: '点击排除区域',
  box: '拖出目标框',
  add: '涂抹保留',
  erase: '涂抹移除',
  pan: '拖动画布',
}
export default function Stage({
  bitmap,
  tool,
  node,
  patch,
  activate,
  brush,
  open,
  view,
  setView,
  source,
}: Props) {
  const el = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState([800, 600]),
    [zoom, setZoom] = useState<number | null>(null),
    [pan, setPan] = useState<Point>([0, 0])
  const [path, setPath] = useState<Point[]>([]),
    [space, setSpace] = useState(false)
  const gesture = useRef<{ start: Point; pan: Point; points: Point[]; tool: Tool }>(null)
  const w = bitmap?.width || 1,
    h = bitmap?.height || 1
  const scale = zoom ?? Math.max(0.001, Math.min((size[0] - 60) / w, (size[1] - 58) / h, 1))
  const p = node?.p || {}
  const fit = () => {
    setZoom(null)
    setPan([0, 0])
  }
  const change = (factor: number, x = 0, y = 0) => {
    const z = Math.min(32, Math.max(0.005, scale * factor))
    setPan(([a, b]) => [x - ((x - a) * z) / scale, y - ((y - b) * z) / scale])
    setZoom(z)
  }
  useEffect(() => {
    gesture.current = null
    setPath([])
    fit()
  }, [source])
  useEffect(() => {
    const o = new ResizeObserver(([entry]) => setSize([entry.contentRect.width, entry.contentRect.height]))
    o.observe(el.current)
    return () => o.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!bitmap || !canvas.current) return
    const c = canvas.current.getContext('2d', { willReadFrequently: true })
    c.globalCompositeOperation = 'copy'
    c.drawImage(bitmap, 0, 0)
  }, [bitmap])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName) ||
        document.querySelector('dialog')
      )
        return
      if (e.code === 'Space' && bitmap) {
        e.preventDefault()
        setSpace(true)
      }
      if (e.key === '0') fit()
      if (e.key === '1') {
        setZoom(1)
        setPan([0, 0])
      }
      if (e.key === '+' || e.key === '=') change(1.25)
      if (e.key === '-') change(0.8)
    }
    const up = () => setSpace(false)
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', up)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', up)
    }
  })
  const point = (e: React.PointerEvent): Point => {
    const r = el.current.getBoundingClientRect()
    return [
      Math.round(Math.max(0, Math.min(w - 1, (e.clientX - r.x - r.width / 2 - pan[0]) / scale + w / 2))),
      Math.round(Math.max(0, Math.min(h - 1, (e.clientY - r.y - r.height / 2 - pan[1]) / scale + h / 2))),
    ]
  }
  const down = (e: React.PointerEvent) => {
    if (!bitmap || gesture.current || !e.isPrimary) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const t = space || e.button === 1 || !node ? 'pan' : tool
    const a = point(e)
    gesture.current = { tool: t, start: [e.clientX, e.clientY], pan, points: [a] }
    setPath([a])
  }
  const move = (e: React.PointerEvent) => {
    const g = gesture.current
    if (!g || !e.isPrimary) return
    if (g.tool === 'pan') {
      setPan([g.pan[0] + e.clientX - g.start[0], g.pan[1] + e.clientY - g.start[1]])
      return
    }
    const q = point(e)
    if (g.tool === 'drag' && tool === 'drag' && (p.x !== q[0] || p.y !== q[1])) patch({ x: q[0], y: q[1] })
    if (g.tool === 'add' || g.tool === 'erase') g.points.push(q)
    else g.points[1] = q
    setPath([...g.points])
  }
  function crop(a: Point, b: Point) {
    return fitRect(
      {
        ...p,
        x: Math.min(a[0], b[0]),
        y: Math.min(a[1], b[1]),
        width: Math.abs(b[0] - a[0]) + 1,
        height: Math.abs(b[1] - a[1]) + 1,
      },
      w,
      h,
    )
  }
  const up = (e: React.PointerEvent) => {
    const g = gesture.current
    if (!g || !e.isPrimary) return
    gesture.current = null
    setPath([])
    const [x, y] = point(e),
      [a, b] = g.points[0]
    const t = g.tool
    if (t === 'pan') return
    if (t === 'drag' && tool === 'drag' && (p.x !== x || p.y !== y)) patch({ x, y })
    if (t === 'crop' && Math.abs(a - x) + Math.abs(b - y) > 3) patch({ ...crop([a, b], [x, y]), trim: false })
    if (t === 'horizontal' || t === 'vertical') {
      const deg = (Math.atan2(y - b, x - a) * 180) / Math.PI
      patch({ angle: +((((t === 'vertical' ? 90 : 0) - deg + 450) % 180) - 90).toFixed(2) })
      activate('crop')
    }
    if (t === 'pick') {
      const rgb = canvas.current.getContext('2d').getImageData(x, y, 1, 1).data
      patch({
        color:
          '#' +
          Array.from(rgb.slice(0, 3))
            .map((v) => v.toString(16).padStart(2, '0'))
            .join(''),
      })
      activate('pan')
    }
    if (t === 'add' || t === 'erase')
      patch({ strokes: [...p.strokes, { radius: brush, add: t === 'add', points: [...g.points, [x, y]] }] })
    if (t === 'positive' || t === 'negative')
      patch({ points: [...p.points, [x, y, t === 'positive' ? 1 : 0]] })
    if (t === 'box' && x !== a && y !== b)
      patch({ box: [Math.min(a, x), Math.min(b, y), Math.max(a, x), Math.max(b, y)] })
  }
  const drawing = path.length > 1 && gesture.current?.tool !== 'pan'
  const rect = tool === 'crop' && drawing ? crop(path[0], path[1]) : p
  const grid =
    p.grid === '三分线'
      ? [1 / 3, 2 / 3]
      : p.grid === '黄金分割'
        ? [0.382, 0.618]
        : p.grid === '中心线'
          ? [0.5]
          : []
  const cropping = ['crop', 'horizontal', 'vertical'].includes(tool) && node?.type === 'crop'
  const [bx, by, ex, ey] = tool === 'box' && drawing ? [...path[0], ...path[1]] : p.box || []
  const dot = 6 / scale
  return (
    <section className="workspace">
      <div className="viewbar">
        <div className="seg">
          {Object.entries({ original: '原图', before: '节点前', after: '节点后', final: '最终效果' }).map(
            ([v, title]) => (
              <button
                key={v}
                disabled={!bitmap || (!node && ['before', 'after'].includes(v))}
                className={view === v ? 'active' : ''}
                onClick={() => setView(v)}
              >
                {title}
              </button>
            ),
          )}
        </div>
        <span>{bitmap ? instructions[tool] : ''}</span>
      </div>
      <div
        ref={el}
        className={'stage ' + (!bitmap ? 'blank' : space || tool === 'pan' ? 'panning' : 'drawing')}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          gesture.current = null
          setPath([])
        }}
        onWheel={(e) => {
          if (!bitmap) return
          const r = el.current.getBoundingClientRect()
          change(
            Math.exp(-e.deltaY * 0.002),
            e.clientX - r.left - r.width / 2,
            e.clientY - r.top - r.height / 2,
          )
        }}
      >
        {!bitmap ? (
          <div
            className="dropzone"
            onDoubleClick={(e) => {
              if (!(e.target as Element).closest('button')) open()
            }}
          >
            <svg
              width="104"
              height="84"
              viewBox="0 0 104 84"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            >
              <g transform="rotate(-12 52 42)">
                <rect x="15" y="10" width="65" height="52" rx="5" fill="#303742" />
                <path d="M23 20h11m-11 6h6" />
              </g>
              <rect x="27" y="20" width="65" height="52" rx="5" fill="#24272c" />
              <circle cx="75" cy="34" r="5" />
              <path d="m28 59 20-21 18 19 8-9 17 17v3a4 4 0 0 1-4 4H32a4 4 0 0 1-5-4Z" fill="#465971" />
            </svg>
            <h2>拖入一张图片</h2>
            <p>或从剪贴板粘贴，支持 JPEG、PNG、WebP、AVIF、BMP</p>
            <Button icon={FolderOpen} label="选择图片" className="primary" onClick={open}>
              选择图片
            </Button>
          </div>
        ) : (
          <div
            className="art"
            style={{
              width: w * scale,
              height: h * scale,
              transform: 'translate(-50%,-50%) translate(' + pan[0] + 'px,' + pan[1] + 'px)',
            }}
          >
            <canvas
              ref={canvas}
              width={w}
              height={h}
              style={{ transform: cropping ? 'rotate(' + p.angle + 'deg)' : undefined }}
            />
            <svg
              className="overlay"
              viewBox={'0 0 ' + w + ' ' + h}
              stroke="white"
              strokeWidth={1.3 / scale}
              fill="none"
            >
              {cropping && !p.trim && (
                <>
                  <path
                    fill="#0a0b0e88"
                    fillRule="evenodd"
                    stroke="none"
                    d={`M0 0H${w}V${h}H0Z M${rect.x} ${rect.y}h${rect.width}v${rect.height}h-${rect.width}Z`}
                  />
                  <g transform={'translate(' + rect.x + ' ' + rect.y + ')'}>
                    <rect width={rect.width} height={rect.height} />
                    {grid.map((i) => (
                      <path
                        key={i}
                        d={
                          'M' +
                          rect.width * i +
                          ' 0V' +
                          rect.height +
                          'M0 ' +
                          rect.height * i +
                          'H' +
                          rect.width
                        }
                        opacity=".8"
                      />
                    ))}
                    {p.grid === '对角线' && (
                      <path
                        d={
                          'M0 0L' +
                          rect.width +
                          ' ' +
                          rect.height +
                          'M0 ' +
                          rect.height +
                          'L' +
                          rect.width +
                          ' 0'
                        }
                      />
                    )}
                  </g>
                </>
              )}
              {node?.type === 'sam' && ['positive', 'negative', 'box'].includes(tool) && (
                <>
                  {p.points.map(([x, y, l], i) => (
                    <circle key={i} cx={x} cy={y} r={dot} fill={l ? '#168568' : '#d45151'} />
                  ))}
                  {bx !== undefined && (
                    <rect
                      x={Math.min(bx, ex)}
                      y={Math.min(by, ey)}
                      width={Math.abs(ex - bx)}
                      height={Math.abs(ey - by)}
                      stroke="#a8ccff"
                      strokeWidth={2 / scale}
                    />
                  )}
                </>
              )}
              {drawing && ['horizontal', 'vertical', 'add', 'erase'].includes(tool) && (
                <polyline
                  points={path.map((q) => q.join(',')).join(' ')}
                  stroke={tool === 'erase' ? '#ec6f71' : '#9bc9ff'}
                  strokeWidth={['add', 'erase'].includes(tool) ? brush * 2 : 2 / scale}
                  strokeLinecap="round"
                  opacity=".75"
                />
              )}
              {drawing && tool === 'drag' && (
                <circle cx={path[1][0]} cy={path[1][1]} r={dot} fill="#a8ccff" />
              )}
            </svg>
          </div>
        )}
      </div>
      <div className="zoombar">
        {bitmap && (
          <>
            <Button
              label="平移 · 空格"
              icon={Hand}
              className={tool === 'pan' ? 'active' : ''}
              onClick={() => activate('pan')}
            />
            <i />
            <Button icon={ZoomOut} label="缩小" onClick={() => change(0.8)} />
            <code>{+(scale * 100).toFixed(1)}%</code>
            <Button icon={ZoomIn} label="放大" onClick={() => change(1.25)} />
            <Button icon={Maximize} label="适应画布 · 0" onClick={fit}>
              适应
            </Button>
            <Button
              label="原尺寸 · 1"
              onClick={() => {
                setZoom(1)
                setPan([0, 0])
              }}
            >
              1:1
            </Button>
            <span className="grow" />
            <code>
              {w} × {h} px
            </code>
          </>
        )}
      </div>
    </section>
  )
}
