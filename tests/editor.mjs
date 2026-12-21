import './fixtures.mjs'
import { chromium } from 'playwright'
import sharp from 'sharp'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import piexif from 'piexifjs'
import { unzipSync } from 'fflate'
const host = process.env.URL || 'http://127.0.0.1:8791'
const browser = await chromium.launch({
  channel: process.env.CHANNEL || 'chrome',
  headless: true,
  args: ['--enable-gpu', '--enable-unsafe-webgpu'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, acceptDownloads: true })
const page = await context.newPage()
page.setDefaultTimeout(35000)
const errors = [],
  external = []
page.on('pageerror', (e) => {
  errors.push(e.message)
  console.log('pageerror', e.message)
})
context.on('request', (r) => {
  if (/^https?:/.test(r.url()) && !r.url().startsWith(host + '/')) external.push(r.url())
})
page.on('console', (m) => {
  if (['error', 'warning'].includes(m.type())) console.log(m.text().slice(0, 350))
})
const byName = (name) => page.getByRole('button', { name, exact: true })
const click = async (name) => byName(name).first().click()
const field = (name) => page.getByLabel(name, { exact: true }).first()
const wait = (ms) => page.waitForTimeout(ms)
const output = async (file) => page.screenshot({ path: 'out/' + file + '.png' })
const check = async () => {
  await wait(275)
  await page.waitForFunction(
    () => !!document.querySelector('.bad') || !!document.querySelector('footer span:nth-child(2)'),
  )
  const msg = await page
    .locator('.bad')
    .textContent({ timeout: 100 })
    .catch(() => '')
  assert(!msg, msg)
  assert.equal(await page.locator('canvas').count(), 1)
}
const add = async (name) => {
  await click('添加' + name)
  await check()
}
const open = async (file = 'coast.png') => {
  await field('打开文件').setInputFiles('scratch/' + file)
  await check()
}
const pixel = (x, y) =>
  page
    .locator('canvas')
    .evaluate((canvas, [x, y]) => Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data), [x, y])
const drag = async (a, b) => {
  const r = await page.locator('.art').boundingBox()
  await page.mouse.move(r.x + a[0] * r.width, r.y + a[1] * r.height)
  await page.mouse.down()
  await page.mouse.move(r.x + b[0] * r.width, r.y + b[1] * r.height, { steps: 10 })
  await page.mouse.up()
  await check()
}
const save = async (name, path) => {
  const dl = page.waitForEvent('download')
  await click(name)
  await (await dl).saveAs('scratch/' + path)
}
const ready = async () => {
  await wait(500)
  await page.waitForFunction(
    () =>
      document.querySelector('dialog .danger') ||
      !document.querySelector('[aria-label="下载图片"]')?.disabled,
  )
  const err = await page.locator('dialog .danger').allTextContents()
  assert.equal(err.length, 0, err.join(' '))
  await page.locator('.preview').evaluate((img) => img.decode())
}
const clear = async () => {
  await click('工作流')
  await click('清空节点')
  await check()
}
const prepare = async () => {
  await page.goto(host)
  await page.locator('.dropzone').waitFor()
  if (!process.env.DEV) {
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.waitForFunction(() => navigator.serviceWorker.controller)
    const wasm = await page.evaluate(async () => {
      const files = await (
        await caches.open((await caches.keys()).find((k) => k.startsWith('yingzhan-')))
      ).keys()
      return Promise.all(
        files
          .filter((f) => f.url.endsWith('.wasm'))
          .map(async (f) => [f.url.split('/').pop(), (await caches.match(f)).headers.get('content-type')]),
      )
    })
    console.log('offline cached WASM', wasm)
    assert(wasm.length >= 4 && wasm.every(([, t]) => t === 'application/wasm'))
  }
  assert(await page.evaluate(() => crossOriginIsolated))
  await output('home')
}
try {
  await prepare()
  if (!process.env.AI_ONLY) {
    await open()
    const reference = await pixel(810, 240)
    await add('裁剪')
    await drag([0.05, 0.05], [0.95, 0.95])
    await output('crop')
    await click('查看裁剪结果')
    await check()
    await add('缩放尺寸')
    await field('宽').fill('900')
    await field('宽').press('Enter')
    await check()
    assert.equal(await page.locator('canvas').getAttribute('width'), '900')
    await add('文字水印')
    await field('水印文字').fill('海岸线  /  36° N\nLIGHTHOUSE')
    await drag([0.5, 0.5], [0.69, 0.78])
    await output('editor')
    const marked = await page.locator('canvas').evaluate((c) => c.toDataURL())
    await page.locator('.node').last().getByLabel('旁路').click()
    await check()
    await click('启用')
    await check()
    await page.locator('.node').last().getByLabel('旁路').click()
    await check()
    assert.notEqual(marked, await page.locator('canvas').evaluate((c) => c.toDataURL()))
    await click('启用')
    await check()
    assert.equal(marked, await page.locator('canvas').evaluate((c) => c.toDataURL()))
    await click('复制节点')
    await check()
    await click('上移')
    await check()
    await click('下移')
    await check()
    await click('删除节点')
    await check()
    await click('撤销')
    await check()
    assert.equal(await page.locator('.node').count(), 4)
    await click('重做')
    await check()
    assert.equal(await page.locator('.node').count(), 3)
    await click('在上方插入')
    await click('打印与 DPI')
    await check()
    await page.locator('.node').last().dragTo(page.locator('.node').nth(2))
    await check()
    assert.equal(await page.locator('.node .nodename').nth(2).textContent(), '文字水印')
    await click('原图')
    await check()
    assert.deepEqual(await pixel(810, 240), reference)
    await click('最终效果')
    await check()
    console.log('crop, locked resize, watermark pixels, bypass, undo/redo, insertion and reorder passed')
    await click('工作流')
    await field('工作流名称').fill('海岸样张')
    await click('保存')
    await check()
    await click('工作流')
    await save('导出 JSON', 'flow.json')
    assert.equal(JSON.parse(readFileSync('scratch/flow.json')).version, 1)
    await click('清空节点')
    await check()
    await click('工作流')
    await field('导入').setInputFiles('scratch/flow.json')
    await check()
    assert.equal(await page.locator('.node').count(), 4)
    await click('工作流')
    await click('加载 海岸样张')
    await check()
    await click('添加图片水印')
    await field('选择水印图').setInputFiles('scratch/circle.png')
    await check()
    await click('工作流')
    await save('导出资源包', 'flow.zip')
    assert(Object.keys(unzipSync(readFileSync('scratch/flow.zip'))).some((k) => k.startsWith('assets/')))
    await click('清空节点')
    await check()
    await click('工作流')
    await field('导入').setInputFiles('scratch/flow.zip')
    await check()
    assert.equal(await page.locator('.node').count(), 5)
    await click('删除节点')
    await check()
    console.log('workflow persistence, JSON and ZIP asset roundtrip passed')
    await add('EXIF 信息')
    await field('EXIF 值').fill('Local Studio')
    await click('写入字段')
    await check()
    await page.setViewportSize({ width: 390, height: 844 })
    await wait(200)
    await output('mobile')
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.setViewportSize({ width: 1440, height: 920 })
    await click('导出图片')
    await ready()
    for (const fmt of ['jpeg', 'png', 'webp', 'avif', 'bmp']) {
      await field('格式').selectOption(fmt)
      await ready()
      if (fmt === 'jpeg') await output('export')
      await save('下载图片', 'result.' + fmt)
      const bytes = readFileSync('scratch/result.' + fmt)
      if (fmt === 'jpeg') {
        const exif = piexif.load(bytes.toString('binary'))
        assert.equal(exif['0th'][315], 'Local Studio')
        assert.deepEqual(exif['0th'][282], [300, 1])
        assert.deepEqual(exif['0th'][283], [300, 1])
        assert.equal(exif['0th'][296], 2)
        console.log('JPEG metadata readback', JSON.stringify(exif['0th']).slice(0, 250))
      }
      if (fmt === 'bmp') assert.equal(bytes.toString('ascii', 0, 2), 'BM')
      else assert.equal((await sharp(bytes).metadata()).width, 900)
      console.log('export', fmt, bytes.length)
    }
    await click('关闭')
    await clear()
    for (const fmt of ['jpeg', 'png', 'webp', 'avif', 'bmp']) {
      await open('result.' + fmt)
      assert.equal(await page.locator('canvas').getAttribute('width'), '900')
    }
    console.log('five formats re-opened')
    await open('circle.png')
    await add('手绘蒙版')
    await drag([0.2, 0.2], [0.8, 0.8])
    assert.equal((await pixel(256, 256))[3], 0)
    await save('导出蒙版', 'mask.png')
    await check()
    await click('清除笔迹')
    await check()
    assert.equal((await pixel(256, 256))[3], 255)
    await field('导入蒙版').setInputFiles('scratch/mask.png')
    await check()
    assert.equal((await pixel(256, 256))[3], 0)
    await click('预览蒙版')
    await page.locator('img.preview').waitFor()
    await click('关闭')
    await click('在上方插入')
    await click('旋转与翻转')
    await check()
    assert.equal((await pixel(256, 256))[3], 255)
    console.log('brush, mask PNG, geometry invalidation passed')
    await clear()
    await open('large.jpg')
    await add('旋转与翻转')
    await check()
    console.log(
      '12MP rendered',
      await page.locator('footer').innerText(),
      await page.evaluate(() => performance.memory?.usedJSHeapSize),
    )
    await clear()
    await field('打开文件').setInputFiles('scratch/over.jpg')
    await page.locator('.bad').waitFor()
    console.log('24.6MP rejected', await page.locator('.bad').innerText())
    await open('circle.png')
  }
  if (process.env.SAM) {
    await open('circle.png')
    await add('SAM 2.1 Tiny')
    await drag([0.45, 0.5], [0.45, 0.5])
    await click('负点')
    await drag([0.93, 0.94], [0.93, 0.94])
    assert((await pixel(237, 253))[3] > 230)
    assert((await pixel(0, 0))[3] < 10)
    console.log('SAM points', await pixel(237, 253), await pixel(0, 0))
    await click('清空')
    await check()
    await click('框选')
    await drag([0.18, 0.2], [0.74, 0.79])
    assert((await pixel(237, 253))[3] > 230)
    assert((await pixel(0, 0))[3] < 10)
    console.log('SAM box', await pixel(237, 253), await pixel(0, 0))
    await output('sam')
    await clear()
  }
  if (!process.env.DEV) {
    await wait(450)
    await context.setOffline(true)
    await page.reload()
    await page.locator('.dropzone').waitFor()
    await open('coast.png')
    await add('文字水印')
    await click('导出图片')
    await ready()
    await save('下载图片', 'offline.png')
    assert.equal((await sharp('scratch/offline.png').metadata()).width, 1200)
    await click('关闭')
    await clear()
    if (process.env.SAM) {
      await open('circle.png')
      await add('SAM 2.1 Tiny')
      await drag([0.45, 0.5], [0.45, 0.5])
      assert((await pixel(237, 253))[3] > 230)
      assert((await pixel(0, 0))[3] < 10)
      console.log('SAM offline inference passed')
    }
    console.log('Caddy offline reload, text and PNG export passed')
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log('PASS. No cross-origin requests.')
} catch (e) {
  console.log((await page.locator('body').innerText()).slice(-700))
  await page.screenshot({ path: 'scratch/failure.png' })
  throw e
} finally {
  await browser.close()
}
