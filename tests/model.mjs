import assert from 'node:assert/strict'
import { clearSelections, step, resolve, defaults, unpack } from '../src/model.ts'
const input = { width: 960, height: 540, dpi: 96 }
assert.deepEqual(step('rotate', input).p, { angle: 0, flipX: false, flipY: false })
const rotations = [
  { angle: 90, flipX: false, flipY: true },
  { angle: -45, flipX: true, flipY: false },
]
const workflow = await unpack(
  new File(
    [
      JSON.stringify({
        version: 1,
        name: 'existing',
        nodes: rotations.map((p) => ({ type: 'rotate', name: 'rotate', p, enabled: true })),
      }),
    ],
    'existing.json',
  ),
)
assert.deepEqual(
  workflow.nodes.map((n) => n.p),
  rotations,
)
console.log('PASS · new rotation is neutral, explicit workflow rotations preserved')
const resized = step('resize', input)
resized.p.unit = '百分比'
resized.p.percent = 25
const mark = step('watermark', input)
mark.p.text = '{name} {width} × {height} {date}'
const dpi = step('dpi', input)
const mask = step('sam', input)
mask.p.points = [[300, 150, 1]]
mask.p.maskId = 'example'
const nodes = [resized, mark, dpi, mask]
const params = (n) => resolve(n, input, '测试.图.png', '2026-12-21')
assert.equal(params(resized).width, 240)
assert.equal(params(resized).height, 135)
assert.equal(params(mark).text, '测试.图 960 × 540 2026-12-21')
const oldMark = {
  ...mark,
  p: {
    ...mark.p,
    mode: 'tile',
    x: -902,
    y: 530,
    anchor: 7,
    offsetX: 200,
    offsetY: 11,
    margin: 36,
    angle: -31.5,
    size: 29,
    gapX: 41,
    gapY: 67,
    fontId: 'custom',
  },
}
const tiled = params(oldMark)
assert.deepEqual(params({ ...oldMark, p: { ...oldMark.p, mode: 'stagger' } }), { ...tiled, mode: 'stagger' })
for (const key of ['x', 'y', 'anchor', 'offsetX', 'offsetY', 'margin']) assert(!(key in tiled))
for (const key of ['size', 'gapX', 'gapY', 'angle', 'fontId', 'opacity'])
  assert.equal(tiled[key], oldMark.p[key])
assert.equal(tiled.text, params(mark).text)
for (const variant of [{ mode: 'single' }, { kind: 'image' }]) {
  const restored = params({ ...oldMark, p: { ...oldMark.p, ...variant } })
  assert.deepEqual([restored.x, restored.y], [-902, 530])
}
console.log('PASS · auto tile ignores legacy placement, preserves units, font and single/image coordinates')
assert.equal(params(dpi).width, undefined)
assert.equal(params({ ...dpi, p: { dpi: 300, cmW: 2.54, cmH: 5.08, print: true } }).height, 600)
assert.deepEqual(clearSelections(nodes, nodes).nodes, nodes)
assert(!clearSelections([resized, mask], nodes).changed)
assert(!clearSelections([resized, { ...mark, enabled: false }, dpi, mask], nodes).changed)
for (const variant of [
  [mask, resized],
  [{ ...resized, enabled: false }, mask],
  [{ ...resized, p: { ...resized.p, percent: 75 } }, mask],
  [step('crop', input), resized, mask],
]) {
  const { changed, nodes: out } = clearSelections(variant, nodes)
  const item = out.find((x) => x.type === 'sam')
  assert(changed)
  assert.deepEqual(item.p.points, [])
  assert.equal(item.p.maskId, undefined)
}
assert.deepEqual(clearSelections(nodes, []).nodes, nodes)
assert(clearSelections(nodes).changed)
assert.equal(Object.keys(defaults(input)).length, 12)
console.log(
  'PASS · percentage scaling, print DPI, variables, selection invalidation, workflow load and 12 node defaults',
)
