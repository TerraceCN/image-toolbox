import './fixtures.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import sharp from 'sharp'

const width = 1200,
  height = 800
const png = async (width, height, background) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer()
const upload = (buffer, name = 'probe.png') => ({ name, mimeType: 'image/png', buffer })
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome' })
const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } })
page.setDefaultTimeout(15000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const number = async (name, value) => {
  await field(name).fill(String(value))
  await field(name).press('Enter')
}
const mode = (value) => field('排列').selectOption(value)
const canvas = page.locator('canvas')
const ready = async () => {
  await page.waitForTimeout(180) // after the editor's debounced preview request
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.deepEqual(await page.locator('.bad').allTextContents(), [])
}
const preview = async () => {
  await ready()
  const url = await canvas.evaluate((c) => c.toDataURL())
  return sharp(Buffer.from(url.split(',')[1], 'base64'))
    .removeAlpha()
    .raw()
    .toBuffer()
}
const download = async (name) => {
  const event = page.waitForEvent('download')
  await click(name)
  return readFile(await (await event).path())
}
const exportPNG = async (expected) => {
  await click('导出图片')
  await field('格式').selectOption('png')
  const file = await download('下载图片')
  await click('关闭')
  const actual = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([actual.info.width, actual.info.height], [width, height])
  assert(actual.data.equals(expected), 'PNG pixels differ from zoomed preview backing canvas')
}
const drag = async () => {
  const r = await canvas.boundingBox()
  await page.mouse.move(r.x + 0.5 * r.width, r.y + 0.5 * r.height)
  await page.mouse.down()
  await page.mouse.move(r.x + 0.75 * r.width, r.y + 0.75 * r.height, { steps: 4 })
  await page.mouse.up()
}
const position = async () => Promise.all(['X', 'Y'].map(async (key) => Number(await field(key).inputValue())))
const noPosition = async () => {
  assert.equal(await page.locator('.properties [aria-label="X"], .properties [aria-label="Y"]').count(), 0)
  assert.doesNotMatch(await page.locator('.properties').innerText(), /位置|定位|坐标|锚点|偏移|边距/)
  assert.match(await page.locator('.properties').innerText(), /横向沿文字行，纵向垂直于文字行/)
  assert.equal(await page.getByText('拖动水印中心').count(), 0)
  assert(await page.locator('.stage').evaluate((el) => el.classList.contains('panning')))
}

// Project the pixel mask back onto the two text axes. Consecutive runs of ink
// give the repeat period independently of the grid origin or a clipped last row.
function measure(rgb, degrees, stagger) {
  const a = (degrees * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a)
  const cols = new Set(),
    rows = new Set()
  const edges = [0, 0, 0, 0],
    corners = [0, 0, 0, 0]
  // Exclude the subpixel canvas boundary where the CSS checkerboard can blend in.
  for (let y = 4; y < height - 4; y++)
    for (let x = 4; x < width - 4; x++) {
      if (rgb[3 * (y * width + x)] < 100) continue
      const u = (x - width / 2) * c + (y - height / 2) * s
      const v = -(x - width / 2) * s + (y - height / 2) * c
      // Compensate only odd rows. Incorrect stagger or grid origin breaks the projected bands.
      const shift = stagger && Math.round(v / stagger[1]) % 2 ? stagger[0] / 2 : 0
      cols.add(Math.round(u - shift))
      rows.add(Math.round(v))
      if (x < 64) edges[0]++
      if (x >= width - 64) edges[1]++
      if (y < 64) edges[2]++
      if (y >= height - 64) edges[3]++
      if (Math.min(x, width - 1 - x) < 120 && Math.min(y, height - 1 - y) < 120)
        corners[Number(x >= width / 2) + 2 * Number(y >= height / 2)]++
    }
  assert(
    [...edges, ...corners].every((n) => n > 50),
    JSON.stringify({ degrees, edges, corners }),
  )
  const period = (bins) => {
    const values = [...bins].sort((a, b) => a - b)
    const starts = values.filter((v, i) => i && v - values[i - 1] > 14).slice(1, -1)
    assert(starts.length >= 4, 'missing parallel bands at ' + degrees)
    const mean = (starts.at(-1) - starts[0]) / (starts.length - 1)
    starts.forEach((v, i) => assert(Math.abs(v - starts[0] - mean * i) < 2, 'irregular lattice'))
    return +mean.toFixed(2)
  }
  return { periods: [period(cols), period(rows)], edges, corners }
}

async function geometry() {
  let base
  for (const layout of ['tile', 'stagger']) {
    await mode(layout)
    await noPosition()
    for (const [angle, gapX, gapY] of [
      [0, 32, 24],
      [30, 32, 24],
      [-30, 32, 24],
      [-30, 60, 24],
      [-30, 32, 44],
      [90, 32, 24],
    ]) {
      await number('角度 °', angle)
      await number('横间距', gapX)
      await number('纵间距', gapY)
      const pixels = await preview()
      // Derive both pitches from the measured 0° grid and the requested changes.
      base ??= measure(pixels, angle).periods
      const expected = [base[0] + gapX - 32, base[1] + gapY - 24]
      const stagger = layout === 'stagger' ? expected : undefined
      const metrics = measure(pixels, angle, stagger)
      assert(metrics.periods.every((v, i) => Math.abs(v - expected[i]) < 1))
      const screen = await sharp(await canvas.screenshot({ path: 'scratch/watermark-screen.png' }))
        .resize(width, height, { fit: 'fill' })
        .removeAlpha()
        .raw()
        .toBuffer()
      const screenPeriods = measure(screen, angle, stagger).periods
      console.log(
        JSON.stringify({
          layout,
          angle,
          gapX,
          gapY,
          oddRowShift: stagger ? expected[0] / 2 : 0,
          ...metrics,
          screenPeriods,
        }),
      )
      assert(screenPeriods.every((v, i) => Math.abs(v - metrics.periods[i]) < 1))
      await exportPNG(pixels)
    }
    console.log(
      'PASS ·',
      layout,
      'four angles, independent gaps, edges and corners, six decoded PNGs match preview',
    )
  }
  await number('横间距', 0)
  await number('纵间距', 0)
  await number('角度 °', -30)
  const dense = await preview()
  await exportPNG(dense)
  await mode('tile')
  const grid = await preview()
  assert(!grid.equals(dense) && grid.some((v) => v > 100) && dense.some((v) => v > 100))
  await exportPNG(grid)
  console.log('PASS · stagger half pitch at four angles and zero gap in both modes')
}

try {
  await page.goto(process.env.URL || 'http://127.0.0.1:8791')
  await field('打开文件').setInputFiles(upload(await png(width, height, 'black')))
  await canvas.waitFor()
  await click('添加文字水印')
  await field('水印文字').fill('田田')
  await number('字号', 40)
  await number('角度 °', -30)
  await drag()
  const xy = await position()
  assert(Math.abs(xy[0] - 900) < 3 && Math.abs(xy[1] - 600) < 3)
  const single = await preview()
  await mode('tile')
  await noPosition()
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.locator('.properties').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page.setViewportSize({ width: 1600, height: 1040 })
  await number('横间距', 32)
  await number('纵间距', 24)
  const tile = await preview()
  await mode('stagger')
  await noPosition()
  const stagger = await preview()
  await drag()
  assert(stagger.equals(await preview()))
  await click('适应画布 · 0')
  await mode('tile')
  await drag()
  assert(tile.equals(await preview()))
  await click('适应画布 · 0')
  await mode('single')
  assert.deepEqual(await position(), xy)
  assert(single.equals(await preview()))
  await mode('tile')
  await click('工作流')
  const flow = JSON.parse(await download('导出 JSON'))
  await click('关闭')
  Object.assign(flow.nodes[0].p, { x: -9300, y: 7300, anchor: 2, margin: 1900, offsetX: 88, offsetY: -420 })
  await click('工作流')
  await field('导入').setInputFiles({
    name: 'v1.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(flow)),
  })
  await page.locator('dialog').waitFor({ state: 'hidden' })
  await page.locator('.nodename').last().click()
  await noPosition()
  assert(tile.equals(await preview()))
  await mode('stagger')
  assert(stagger.equals(await preview()))
  await mode('single')
  assert.deepEqual(await position(), [-9300, 7300])
  await mode('tile')
  await click('缩小')
  const zoom = await page.locator('.zoombar code').first().innerText()
  assert((await canvas.boundingBox()).width < width)
  assert(tile.equals(await preview()))
  await exportPNG(tile)
  console.log('PASS · drag guard, restored single, v1 import, zoom', zoom, 'PNG 1200×800 exact RGB match')
  if (!process.env.UI_ONLY) await geometry()

  await click('删除节点')
  await click('添加图片水印')
  await field('选择水印图').setInputFiles(upload(await png(48, 24, 'red'), 'logo.png'))
  const logo = await preview()
  const red = (data, x, y) => data[3 * (y * width + x)]
  assert(red(logo, 600, 400) > 100)
  await mode('tile')
  await drag()
  const [x, y] = await position()
  assert(Math.abs(x - 900) < 3 && Math.abs(y - 600) < 3)
  const repeated = await preview()
  assert(!red(repeated, 600, 400) && red(repeated, x, y) > 100 && red(repeated, x + 128, y) > 100)
  await exportPNG(repeated)
  console.log('PASS · image single and tiled positioning, repeat and export')
  if (!process.env.UI_ONLY) {
    await click('删除节点')
    await field('打开文件').setInputFiles('scratch/coast.png')
    await ready()
    await click('添加文字水印')
    await mode('tile')
    await field('水印文字').fill('影栈 · 样片')
    await number('字号', 32)
    await number('不透明度', 0.55)
    await number('角度 °', -30)
    await number('横间距', 74)
    await number('纵间距', 52)
    await ready()
    await page.mouse.move(0, 0)
    await page.screenshot({ path: 'out/watermark-tilted.png' })
    await page.locator('.properties').screenshot({ path: 'out/watermark-settings.png' })
    await exportPNG(await preview())
    await mode('stagger')
    await ready()
    await page.screenshot({ path: 'out/watermark-stagger.png' })
    await exportPNG(await preview())
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
