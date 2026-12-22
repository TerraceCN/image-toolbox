import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { guardLoopback, loopbackArgs } from './loopback.mjs'
import { readFile } from 'node:fs/promises'

const url = process.env.URL || 'http://127.0.0.1:8791/'
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'chrome', args: loopbackArgs })
const out = process.env.SHOTS
const pathFor = (id, label) => (out ? out + '/' + id + '-' + label + '.png' : undefined)
const W = 3072,
  H = 4096
const buffer = await sharp(
  Buffer.from(
    '<svg width="3072" height="4096"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#f2a674"/><stop offset="1" stop-color="#83cded"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><rect x="420" y="680" width="150" height="66" fill="#9ce6ba"/></svg>',
  ),
)
  .png()
  .toBuffer()
try {
  for (const [id, width, height] of [
    ['desktop', 1472, 748],
    ['narrow', 390, 844],
  ]) {
    const context = await browser.newContext({ viewport: { width, height } })
    await guardLoopback(context, url)
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
    const field = (name) => page.getByLabel(name, { exact: true }).first()
    const art = page.locator('.art')
    const ready = async () => {
      await page.locator('footer').getByText('预览就绪').waitFor()
      assert.deepEqual(await page.locator('.bad').allTextContents(), [])
    }
    const values = () =>
      Promise.all(['X', 'Y', '宽', '高'].map(async (s) => Number(await field(s).inputValue())))
    const drag = async (from, to) => {
      const box = await art.boundingBox()
      const pt = ([x, y]) => [box.x + (x / W) * box.width, box.y + (y / H) * box.height]
      await page.mouse.move(...pt(from))
      await page.mouse.down()
      await page.mouse.move(...pt(to), { steps: 9 })
      await page.mouse.up()
      await ready()
    }
    const shot = async (label) => {
      await page.mouse.move(1, 1)
      const box = await art.boundingBox()
      const [x, y, w, h] = await values()
      const path = pathFor(id, label)
      const pixels = async (opts) =>
        sharp(await page.screenshot(opts))
          .removeAlpha()
          .raw()
          .toBuffer()
      // Compare each visible image pixel with the same frame without the overlay.
      // Skip antialiasing along image edges, the crop border and thirds.
      const actual = await pixels({ path }),
        ref = await pixels({ style: '.art .overlay { visibility: hidden !important }' })
      const sx = box.width / W,
        sy = box.height / H
      const L = box.x + x * sx,
        R = L + w * sx,
        T = box.y + y * sy,
        B = T + h * sy
      const stage = await page.locator('.stage').boundingBox()
      const left = Math.ceil(Math.max(stage.x, box.x)) + 2,
        right = Math.floor(Math.min(stage.x + stage.width, box.x + box.width)) - 2
      const top = Math.ceil(Math.max(stage.y, box.y)) + 2,
        bottom = Math.floor(Math.min(stage.y + stage.height, box.y + box.height)) - 2
      let clear = 0,
        shade = 0,
        bad = 0,
        badIn = 0
      for (let i = top; i < bottom; i++)
        for (let j = left; j < right; j++) {
          const outer = j < L - 2 || j > R + 2 || i < T - 2 || i > B + 2
          if (
            !outer &&
            [0, 1 / 3, 2 / 3, 1].some(
              (t) => Math.abs(j - L - t * w * sx) < 2.5 || Math.abs(i - T - t * h * sy) < 2.5,
            )
          )
            continue
          const idx = 3 * (i * width + j)
          const match = [10, 11, 14].every(
            (color, k) =>
              Math.abs(actual[idx + k] - (outer ? (ref[idx + k] * 119 + color * 136) / 255 : ref[idx + k])) <=
              3,
          )
          if (outer) {
            shade++
            if (!match) bad++
          } else {
            clear++
            if (!match) badIn++
          }
        }
      console.log(id, label, JSON.stringify({ box, params: [x, y, w, h], clear, shade, bad, badIn }))
      assert(shade > 1000 && clear > 0)
      assert.equal(bad + badIn, 0, 'outside mask or clear interior mismatched')
    }
    await page.goto(url)
    const chooser = page.waitForEvent('filechooser')
    await click('选择图片')
    await (await chooser).setFiles({ name: 'portrait.png', mimeType: 'image/png', buffer })
    await art.waitFor()
    await ready()
    await click('添加节点')
    await click('裁剪')
    await field('宽').waitFor()
    await ready()
    assert.equal(await field('比例').inputValue(), '自由')
    const scale = await page.locator('.zoombar code').first().innerText()
    if (id === 'desktop') assert.equal(scale, '13.2%')
    console.log(id, scale, 'free crop')
    await drag([200, 300], [2800, 3700])
    assert.deepEqual(await values(), [200, 300, 2601, 3401])
    await shot('large')
    await drag([2500, 3300], [1400, 2100])
    assert.deepEqual(await values(), [1400, 2100, 1101, 1201])
    await shot('reverse')
    const previous = await values()
    // The editor groups consecutive edits within 550 ms.
    await page.waitForTimeout(600)
    await drag([324, 560], [644, 848])
    console.log(id, 'drag', await values())
    assert.deepEqual(await values(), [324, 560, 321, 289])
    await ready()
    await shot('crop')

    await click('撤销')
    await click('框选')
    await page.waitForFunction(() => document.querySelector('canvas')?.width === 3072)
    await ready()
    assert.deepEqual(await values(), previous)
    await shot('undo')
    await click('重做')
    await click('框选')
    await page.waitForFunction(() => document.querySelector('canvas')?.width === 3072)
    await ready()
    assert.deepEqual(await values(), [324, 560, 321, 289])
    await shot('redo')
    const box = await art.boundingBox()
    await click('放大')
    const zoomed = await art.boundingBox()
    assert(zoomed.width > box.width)
    await page.mouse.move(zoomed.x + zoomed.width / 2, zoomed.y + zoomed.height / 2)
    await page.mouse.down({ button: 'middle' })
    await page.mouse.move(zoomed.x + zoomed.width / 2 + 14, zoomed.y + zoomed.height / 2 + 16, { steps: 4 })
    await page.mouse.up({ button: 'middle' })
    assert.equal((await art.boundingBox()).x - zoomed.x, 14)
    await shot('pan')
    await click('适应画布 · 0')
    await shot('fit')
    await click('节点后')
    await page.waitForFunction(() => document.querySelector('canvas')?.width === 321)
    await ready()
    const canvas = page.locator('canvas')
    const preview = Buffer.from(await canvas.evaluate((c) => c.toDataURL().split(',')[1]), 'base64')
    assert.deepEqual(await canvas.evaluate((c) => [c.width, c.height]), [321, 289])
    const raw = (b) => sharp(b).ensureAlpha().raw().toBuffer()
    const expected = await sharp(buffer)
      .extract({ left: 324, top: 560, width: 321, height: 289 })
      .ensureAlpha()
      .raw()
      .toBuffer()
    assert(expected.equals(await raw(preview)), 'node output differs from source crop')
    await page.screenshot({ path: pathFor(id, 'result') })
    await click('导出图片')
    await field('格式').selectOption('png')
    const event = page.waitForEvent('download')
    await click('下载图片')
    const download = await event
    if (out) await download.saveAs(pathFor(id, 'export'))
    const exported = await readFile(await download.path())
    const info = await sharp(exported).metadata()
    assert.deepEqual([info.width, info.height], [321, 289])
    assert(expected.equals(await raw(exported)), 'export differs from source crop')
    await click('关闭')
    console.log('PASS', id, 'node preview and exported PNG equal exact source crop')
    await click('添加节点')
    await click('旋转与翻转')
    const rotation = async (angle, x, y) => {
      assert.equal(Number(await field('角度 °').inputValue()), angle)
      for (const [name, flip] of [
        ['水平翻转', x],
        ['垂直翻转', y],
      ])
        assert.equal(await field(name).evaluate((el) => el.classList.contains('active')), flip)
    }
    await rotation(0, false, false)
    await ready()
    await page.screenshot({ path: pathFor(id, 'rotate') })
    await click('右转 90°')
    await click('水平翻转')
    await click('垂直翻转')
    await rotation(90, true, true)
    await click('重置参数')
    await rotation(0, false, false)
    await ready()
    const reset = Buffer.from(await canvas.evaluate((c) => c.toDataURL().split(',')[1]), 'base64')
    assert(expected.equals(await raw(reset)))
    await click('工作流')
    await field('导入').setInputFiles({
      name: 'old.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          version: 1,
          name: 'old',
          nodes: [
            {
              name: '旋转与翻转',
              type: 'rotate',
              enabled: true,
              p: { angle: -90, flipX: true, flipY: false },
            },
          ],
        }),
      ),
    })
    await page.locator('dialog').waitFor({ state: 'detached' })
    await rotation(-90, true, false)
    await page.waitForFunction(() => document.querySelector('canvas')?.width === 4096)
    await ready()
    assert.deepEqual(await canvas.evaluate((c) => [c.width, c.height]), [4096, 3072])
    await page.screenshot({ path: pathFor(id, 'legacy') })
    console.log('PASS', id, 'identity rotate, reset and explicit legacy angle + flips')
    await context.close()
  }
} finally {
  await browser.close()
}
