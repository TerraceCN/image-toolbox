import { foldedKey } from './storage.ts'
import React, { useState } from 'react'
import {
  Crop,
  RotateCw,
  Frame,
  Scaling,
  Printer,
  Type,
  ImagePlus,
  Pipette,
  SquareDashedMousePointer,
  Scissors,
  Brush,
  Wallpaper,
  FileSliders,
  Folder,
  FolderOpen,
  ChevronDown,
  ChevronRight,
} from 'lucide-react'
import { type Kind } from './model'
export const icons = {
  crop: Crop,
  rotate: RotateCw,
  canvas: Frame,
  resize: Scaling,
  dpi: Printer,
  watermark: Type,
  chroma: Pipette,
  sam: SquareDashedMousePointer,
  bria: Scissors,
  mask: Brush,
  background: Wallpaper,
  exif: FileSliders,
}
export type Leaf = { name: string; type: Kind; image?: boolean }
type Group = { name: string; children: (Group | Leaf)[] }
const groups: Group[] = [
  {
    name: '几何变换',
    children: [
      { name: '裁剪', type: 'crop' },
      { name: '旋转与翻转', type: 'rotate' },
      { name: '画布扩边', type: 'canvas' },
    ],
  },
  {
    name: '尺寸与打印',
    children: [
      { name: '缩放尺寸', type: 'resize' },
      { name: '打印与 DPI', type: 'dpi' },
    ],
  },
  {
    name: '水印',
    children: [
      { name: '文字水印', type: 'watermark' },
      { name: '图片水印', type: 'watermark', image: true },
    ],
  },
  {
    name: '抠图与背景',
    children: [
      {
        name: 'AI 抠图',
        children: [
          { name: 'SAM 2.1 Tiny', type: 'sam' },
          { name: 'RMBG-2.0', type: 'bria' },
        ],
      },
      { name: '色相抠图', type: 'chroma' },
      { name: '手绘蒙版', type: 'mask' },
      { name: '背景', type: 'background' },
    ],
  },
  { name: '信息与隐私', children: [{ name: 'EXIF 信息', type: 'exif' }] },
]
export function useFolders() {
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(foldedKey) || '[]')
    } catch {
      return []
    }
  })
  const toggle = (name: string) => {
    const next = folded.includes(name) ? folded.filter((k) => k !== name) : [...folded, name]
    setFolded(next)
    try {
      localStorage.setItem(foldedKey, JSON.stringify(next))
    } catch {}
  }
  return { folded, toggle }
}
type Props = ReturnType<typeof useFolders> & {
  enabled: boolean
  current?: Kind
  image?: boolean
  add: (leaf: Leaf) => void
  insert?: boolean
}
export function Tools({ folded, toggle, current, enabled, add, image, insert }: Props) {
  function key(e: React.KeyboardEvent) {
    const target = e.target as HTMLButtonElement
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const i = buttons.indexOf(target)
    const expanded = target.getAttribute('aria-expanded')
    let dest: HTMLButtonElement
    switch (e.key) {
      case 'ArrowDown':
        dest = buttons[i + 1]
        break
      case 'ArrowUp':
        dest = buttons[i - 1]
        break
      case 'Home':
        dest = buttons[0]
        break
      case 'End':
        dest = buttons.at(-1)
        break
      case 'ArrowRight':
        if (expanded === 'false') target.click()
        else if (expanded === 'true') dest = buttons[i + 1]
        break
      case 'ArrowLeft':
        if (expanded === 'true') target.click()
        else dest = target.closest('ul')?.previousElementSibling as HTMLButtonElement
        break
      default:
        return
    }
    e.preventDefault()
    dest?.focus()
  }
  function branch(items: (Leaf | Group)[], depth = 0) {
    return (
      <ul>
        {items.map((item) => {
          const open = !folded.includes(item.name)
          const style = { paddingLeft: 10 + depth * 15 }
          if ('children' in item) {
            const FolderIcon = open ? FolderOpen : Folder,
              Chevron = open ? ChevronDown : ChevronRight
            return (
              <li key={item.name}>
                <button
                  className="folder"
                  style={style}
                  aria-expanded={open}
                  onClick={() => toggle(item.name)}
                >
                  <Chevron size={13} />
                  <FolderIcon size={16} />
                  {item.name}
                </button>
                {open && branch(item.children, depth + 1)}
              </li>
            )
          }
          const Icon = item.image ? ImagePlus : icons[item.type]
          const active = current === item.type && (current !== 'watermark' || !!image === !!item.image)
          return (
            <li key={item.name}>
              <button
                className={'leaf ' + (active ? 'current' : '')}
                disabled={!enabled}
                aria-label={(insert ? '' : '添加') + item.name}
                style={{ paddingLeft: style.paddingLeft + 19 }}
                onClick={() => add(item)}
              >
                <Icon size={15} />
                {item.name}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }
  return (
    <div className="tools" onKeyDown={key}>
      {branch(groups)}
    </div>
  )
}
