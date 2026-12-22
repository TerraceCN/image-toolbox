import './fixtures.mjs'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import piexif from 'piexifjs'
import { chromium } from 'playwright'
import { readFileSync, existsSync } from 'node:fs'
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome' })
const page = await browser.newPage({ viewport: { width: 1400, height: 940 } })
page.setDefaultTimeout(20000)
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const wait = async () => {
  await page.waitForTimeout(220)
  await page.waitForFunction(
    () => document.querySelector('.bad') || document.querySelector('footer span:nth-child(2)'),
  )
  assert(!(await page.locator('.bad').count()), (await page.locator('.bad').allTextContents()).join())
}
const act = async (name) => {
  await click(name)
  await wait()
}
const clear = async () => {
  await click('工作流')
  await act('清空节点')
}
const file = async (name) => {
  await field('打开文件').setInputFiles('scratch/' + name)
  await wait()
}
const size = async () => page.locator('canvas').evaluate((c) => [c.width, c.height])
const pixel = async () =>
  page.locator('canvas').evaluate((c) => Array.from(c.getContext('2d').getImageData(1, 1, 1, 1).data))
const output = async (name, format = 'jpeg', target = 0) => {
  await field('格式').selectOption(format)
  if (target) await field('目标 KB').fill(String(target))
  await page.waitForTimeout(650)
  const d = page.waitForEvent('download')
  await click('下载图片')
  await (await d).saveAs('scratch/' + name)
  await act('关闭')
  return readFileSync('scratch/' + name)
}
const drag = async (a, b) => {
  const r = await page.locator('.art').boundingBox()
  await page.mouse.move(r.x + a[0] * r.width, r.y + a[1] * r.height)
  await page.mouse.down()
  await page.mouse.move(r.x + b[0] * r.width, r.y + b[1] * r.height, { steps: 8 })
  await page.mouse.up()
  await wait()
}
try {
  await page.goto(process.env.URL || 'http://127.0.0.1:8791')
  await page.locator('.dropzone').waitFor()
  for (const method of ['drop', 'paste']) {
    const name = method === 'drop' ? 'coast.png' : 'circle.png'
    await page.evaluate(
      ({ method, name, data }) => {
        const transfer = new DataTransfer()
        transfer.items.add(
          new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type: 'image/png' }),
        )
        const event =
          method === 'drop'
            ? new DragEvent('drop', { bubbles: true, dataTransfer: transfer })
            : new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer })
        document.querySelector('.stage').dispatchEvent(event)
      },
      { method, name, data: readFileSync('scratch/' + name).toString('base64') },
    )
    await wait()
    assert.equal((await size())[0], method === 'drop' ? 1200 : 512)
  }
  await page.keyboard.press('1')
  assert.equal(await page.locator('.zoombar code').first().textContent(), '100%')
  await page.keyboard.press('Equal')
  await wait()
  assert.equal(await page.locator('.zoombar code').first().textContent(), '125%')
  const x = (await page.locator('.art').boundingBox()).x
  await drag([0.3, 0.3], [0.5, 0.3])
  assert((await page.locator('.art').boundingBox()).x > x)
  await page.keyboard.press('0')
  console.log('PASS · drop/paste events, zoom, pan, fit')
  await act('添加裁剪')
  await click('拉水平线')
  await drag([0.3, 0.3], [0.6, 0.4])
  assert(Math.abs(+(await field('角度 °').inputValue())) > 15)
  await click('拉垂直线')
  await drag([0.3, 0.3], [0.4, 0.65])
  assert(+(await field('角度 °').inputValue()) > 10)
  await field('比例').selectOption('16:9')
  await act('查看裁剪结果')
  assert.deepEqual(await size(), [512, 288])
  await clear()
  await act('添加色相抠图')
  await act('吸管')
  await drag([0.02, 0.02], [0.02, 0.02])
  assert.equal((await pixel())[3], 0)
  await act('添加背景')
  assert.equal((await pixel())[3], 255)
  await field('背景').selectOption('gradient')
  await wait()
  await act('添加画布扩边')
  assert.deepEqual(await size(), [612, 612])
  assert.equal((await pixel())[3], 0)
  await act('锚点 1')
  assert.equal((await pixel())[3], 255)
  await clear()
  await act('添加打印与 DPI')
  await field('按打印尺寸重采样').check()
  await field('宽 cm').fill('2.54')
  await field('高 cm').fill('5.08')
  await wait()
  assert.deepEqual(await size(), [300, 600])
  console.log('PASS · two leveling tools, ratio crop, sampled key, background, canvas anchors, print size')
  await clear()
  if (!process.env.SKIP_ORIENTED) {
    if (!existsSync('scratch/oriented.jpg'))
      await sharp('scratch/coast.png')
        .withIccProfile('srgb')
        .withMetadata({ orientation: 6, density: 150 })
        .withExif({
          IFD0: { Artist: 'Private Name' },
          IFD2: { PixelXDimension: '1200', PixelYDimension: '800' },
        })
        .jpeg()
        .toFile('scratch/oriented.jpg')
    const icc = (await sharp('scratch/oriented.jpg').metadata()).icc
    assert(icc?.length)
    await file('oriented.jpg')
    assert.deepEqual(await size(), [800, 1200])
    await act('添加EXIF 信息')
    await field('清除隐私信息').check()
    await wait()
    await act('添加缩放尺寸')
    await field('宽').fill('400')
    await wait()
    await act('添加文字水印')
    await field('水印文字').fill('中文水印')
    await field('排列').selectOption('stagger')
    await field('字体').selectOption('serif')
    await wait()
    await page.locator('.node .nodename').nth(1).click()
    await click('导出至此节点')
    const jpeg = await output('private.jpeg', 'jpeg', 18)
    const tags = piexif.load(jpeg.toString('binary'))
    assert.equal(tags['0th'][315], undefined)
    assert.equal(tags['0th'][274], undefined)
    const meta = await sharp(jpeg).metadata()
    assert.deepEqual([meta.width, meta.height], [400, 600])
    assert.deepEqual(meta.icc, icc)
    assert(jpeg.length <= 18 * 1024)
    console.log(
      'PASS · oriented JPEG, privacy, exact ICC, node export with target 18KB',
      jpeg.length,
      meta.density,
      tags.Exif,
    )
    await click('导出图片')
    const png = await output('marked.png', 'png')
    assert.deepEqual((await sharp(png).metadata()).icc, icc)
    await clear()
  }
  await act('添加文字水印')
  await file('circle.png')
  assert.equal(await page.locator('.node').count(), 1)
  assert.deepEqual(await size(), [512, 512])
  await clear()
  if (!existsSync('models/model.onnx') && !existsSync('models/model_fp16.onnx')) {
    await click('添加RMBG-2.0')
    await page.locator('.notice.bad').waitFor()
    assert((await page.locator('.bad').innerText()).includes('model_fp16.onnx'))
    await page.screenshot({ path: 'out/bria-unavailable.png' })
    await act('旁路')
  }
  console.log('PASS · PNG ICC, workflow on another image, explicit missing BRIA weights')
  await clear()
  await file('large.jpg')
  await click('添加缩放尺寸')
  await wait()
  await field('宽').fill('5400')
  await page.locator('footer .cancel').click({ timeout: 4000 })
  await page.locator('.bad').waitFor()
  assert((await page.locator('.bad').innerText()).includes('已取消'))
  await act('重试')
  assert.deepEqual(await size(), [5400, 4050])
  console.log('PASS · cancel and retry 21.87 MP resize')
} catch (e) {
  await page.screenshot({ path: 'scratch/extra-failure.png' })
  console.log((await page.locator('body').innerText()).slice(-400))
  throw e
} finally {
  await browser.close()
}
