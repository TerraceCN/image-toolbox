import { guardLoopback, loopbackArgs } from './loopback.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import sharp from 'sharp'

const host = process.env.URL || 'http://127.0.0.1:8791'
const local = new URL(host).hostname === '127.0.0.1'
const browser = await chromium.launch({
  channel: process.env.CHANNEL ?? 'chrome',
  args: local ? loopbackArgs : [],
})
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
if (local) await guardLoopback(page.context(), host)
page.setDefaultTimeout(15000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const canvas = page.locator('canvas')
const upload = (buffer, name = 'photo.png', mimeType = 'image/png') => ({ buffer, name, mimeType })
const png = (width, height, background) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer()
const open = (file) => field('打开文件').setInputFiles(file)
const ready = async () => {
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.deepEqual(await page.locator('.bad').allTextContents(), [])
}
const dimensions = () => canvas.evaluate((c) => [c.width, c.height])
const pixel = (x, y) =>
  canvas.evaluate((c, [x, y]) => [...c.getContext('2d').getImageData(x, y, 1, 1).data], [x, y])
const hold = (which = 'result') => page.evaluate((k) => (window.hold = k), which)
const held = () => page.waitForFunction(() => window.held.length > 0)
const release = () => page.evaluate(() => window.held.shift()())
const shot = (name) =>
  page.screenshot({ path: (process.env.URL ? 'scratch/' : 'out/preview/') + name + '.png' })
const download = async () => {
  const event = page.waitForEvent('download')
  await click('下载图片')
  const pixels = await sharp(await readFile(await (await event).path()))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  await click('关闭')
  return pixels
}
const compare = async ({ data, info }) => {
  await ready()
  assert.deepEqual(await dimensions(), [info.width, info.height])
  const image = await canvas.evaluate((c) => c.toDataURL().split(',')[1])
  const preview = await sharp(Buffer.from(image, 'base64')).removeAlpha().raw().toBuffer()
  assert(data.equals(preview), 'export differs from settled full resolution canvas')
}

try {
  // Deliver actual Worker messages out of order, even after terminate(), to
  // exercise stale handlers without making network or model speed assumptions.
  await page.addInitScript(() => {
    window.held = []
    window.jobs = []
    window.Worker = class extends Worker {
      postMessage(m, ...a) {
        if (m.nodes) jobs.push({ seq: m.seq, output: !!m.output, key: m.key })
        super.postMessage(m, ...a)
      }
      set onmessage(fn) {
        super.onmessage = (e) => {
          const d = e.data
          if (window.hold && (window.hold === 'decode' ? d.decoded : d.bitmap && !d.decoded)) {
            window.hold = ''
            held.push(() => fn(e))
          } else fn(e)
        }
      }
    }
  })
  await page.goto(host)
  const shield = page.getByRole('button', { name: '图片隐私说明' })
  const tip = page.getByRole('tooltip')
  await shield.waitFor()
  assert(await tip.isHidden())
  await shield.hover()
  assert.equal(await tip.innerText(), '本机处理，图片不会上传')
  await page.mouse.move(0, 0)
  await tip.waitFor({ state: 'hidden' })

  const jpeg = await sharp({ create: { width: 480, height: 320, channels: 3, background: 'blue' } })
    .composite([{ input: await png(240, 320, 'red'), left: 0, top: 0 }])
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer()
  const oriented = upload(jpeg, 'oriented.jpg', 'image/jpeg'),
    green = upload(await png(500, 280, 'lime'))
  await click('工作流')
  await field('导入').setInputFiles(
    upload(
      Buffer.from(
        JSON.stringify({
          name: '方向测试',
          version: 1,
          nodes: [{ type: 'rotate', name: '旋转', enabled: true, p: { angle: 90 } }],
        }),
      ),
      'rotate.json',
      'application/json',
    ),
  )
  await page.locator('.nodename').waitFor()
  await hold()
  await open(oriented)
  await held()
  await canvas.waitFor()
  assert.deepEqual(await dimensions(), [320, 480])
  assert((await pixel(14, 14))[0] > 240 && (await pixel(14, 440))[2] > 240)
  await click('放大')
  await shot('oriented-first')
  await click('原图')
  await release()
  await ready()
  assert.deepEqual(await dimensions(), [320, 480])
  await open(green)
  await ready()
  assert.deepEqual(await dimensions(), [500, 280])
  assert.deepEqual(await pixel(10, 10), [0, 255, 0, 255])
  await click('最终效果')
  await ready()
  assert.deepEqual(await dimensions(), [280, 500])
  console.log('PASS orientation, zoom during processing, manual original and workflow on switch')

  await hold('decode')
  await open(oriented)
  await held()
  await open(green)
  await ready()
  await release()
  await page.waitForTimeout(80)
  assert.deepEqual(await dimensions(), [280, 500])

  await hold()
  await open(oriented)
  await held()
  await open(green)
  await ready()
  await release()
  await page.waitForTimeout(100)
  assert.deepEqual(await dimensions(), [280, 500])
  assert.deepEqual(await pixel(10, 10), [0, 255, 0, 255])
  await hold()
  await open(oriented)
  await held()
  const cancel = page.locator('footer .cancel')
  await cancel.focus()
  await page.keyboard.press('Tab')
  await tip.waitFor()
  await page.keyboard.press('Escape')
  await tip.waitFor({ state: 'hidden' })
  await cancel.click()
  await release()
  await page.locator('.notice.bad').waitFor()
  assert.deepEqual(await dimensions(), [320, 480])
  await click('重试')
  await ready()
  assert.deepEqual(await dimensions(), [480, 320])
  await hold()
  await open(green)
  await held()
  await click('导出图片')
  const sent = await page.evaluate(() => jobs.length)
  await page.locator('dialog .output button').click()
  await release()
  await page.waitForTimeout(450)
  assert.equal(await page.evaluate(() => jobs.length), sent)
  assert.deepEqual(await dimensions(), [500, 280])
  await open(upload(Buffer.from('broken'), 'broken.png'))
  await page.locator('.bad').waitFor()
  assert.equal(await canvas.count(), 0)
  assert(await field('导出图片').isDisabled())
  await open(green)
  await ready()
  console.log('PASS late result after replacement/cancellation, retry, invalid input and recovery')

  await hold()
  await open(oriented)
  await held()
  await click('导出图片')
  await page.waitForTimeout(400)
  assert(await field('下载图片').isDisabled())
  await release()
  const rotated = await download()
  assert.deepEqual([rotated.info.width, rotated.info.height], [480, 320])
  await compare(rotated)
  await click('删除节点')
  await ready()
  await click('添加图片水印')
  await page.locator('.bad').waitFor()
  await open(green)
  await page.locator('.bad').waitFor()
  assert.deepEqual(await pixel(10, 10), [0, 255, 0, 255])
  await click('导出图片')
  await page.locator('dialog .danger').waitFor()
  assert(await field('下载图片').isDisabled())
  await click('关闭')
  await field('选择水印图').setInputFiles(upload(await png(52, 34, 'red'), 'red.png'))
  await ready()
  await field('X').fill('250')
  await field('Y').fill('140')
  await field('不透明度').fill('1')
  await ready()
  assert.deepEqual(await pixel(250, 140), [255, 0, 0, 255])
  await field('选择水印图').setInputFiles(upload(await png(52, 34, 'blue'), 'blue.png'))
  await page.waitForFunction(
    () => document.querySelector('canvas').getContext('2d').getImageData(250, 140, 1, 1).data[2] === 255,
  )
  await click('导出图片')
  await compare(await download())
  console.log(
    'PASS immediate export excludes provisional frame, failure blocks download, image asset invalidation',
  )

  await click('删除节点')
  await ready()
  if (process.env.LARGE) {
    const large = await png(4096, 3072, '#163547')
    await open(upload(large, 'large.png'))
    await ready()
  }
  await click('添加文字水印')
  await field('排列').selectOption('stagger')
  await ready()
  // Keep the old work in flight while pushing 32 updates, then export before
  // the next preview gets a chance to display.
  await hold()
  await field('横间距').fill('51')
  await held()
  const before = await page.evaluate(() => jobs.length)
  await field('角度 ° 滑块').evaluate(async (el) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    for (let i = 0; i < 32; i++) {
      await new Promise(requestAnimationFrame)
      set.call(el, String(-70 + i))
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await field('纵间距').fill('42')
  await field('不透明度').fill('0.92')
  await click('导出图片')
  await page.waitForTimeout(400)
  assert.equal(await page.evaluate(() => jobs.length), before)
  await release()
  const final = await download()
  await compare(final)
  assert.equal(await field('角度 °').inputValue(), '-39')
  assert.equal(await field('不透明度').inputValue(), '0.92')
  assert.equal(await field('纵间距').inputValue(), '42')
  assert(final.data.some((v, i) => i % 3 === 0 && v > 205))
  assert.equal(await page.evaluate((i) => jobs[i].output, before), true)
  await shot('latest')
  if (!process.env.URL) {
    // A fresh profile has cached the app, but has never requested model weights.
    await click('删除节点')
    await ready()
    await open(green)
    await ready()
    await page.waitForFunction(() => navigator.serviceWorker.controller)
    await page.context().setOffline(true)
    await click('添加RMBG-2.0')
    await page.locator('.bad').filter({ hasText: 'model_fp16.onnx' }).waitFor()
    await open(oriented)
    await page.locator('.bad').filter({ hasText: 'model_fp16.onnx' }).waitFor()
    assert.deepEqual(await dimensions(), [320, 480])
    assert((await pixel(14, 14))[0] > 240)
    await shot('offline-missing')
    await click('导出图片')
    await page.locator('dialog .danger').filter({ hasText: 'model_fp16.onnx' }).waitFor()
    assert(await field('下载图片').isDisabled())
    await click('关闭')
    await click('旁路')
    await ready()
    assert.deepEqual(await dimensions(), [320, 480])
    console.log('PASS missing offline model preserves new source, blocks incorrect downloads, allows bypass')
  }
  assert.deepEqual(errors, [])
  console.log(
    'PASS bounded queue and immediate latest PNG equals settled RGB',
    final.info.width,
    final.info.height,
  )
} catch (e) {
  console.error((await page.locator('body').innerText()).slice(-450), errors)
  await page.screenshot({ path: 'scratch/preview-failure.png' })
  throw e
} finally {
  await browser.close()
}
