import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { guardLoopback, loopbackArgs } from './loopback.mjs'

const url = process.env.URL || 'http://127.0.0.1:8791/'
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'chrome', args: loopbackArgs })
const file = async (width) => ({
  name: 'synthetic-' + width + '.png',
  mimeType: 'image/png',
  buffer: await sharp({ create: { width, height: 120, channels: 3, background: '#c47134' } })
    .png()
    .toBuffer(),
})
try {
  for (const [width, height] of [
    [1440, 920],
    [390, 844],
  ]) {
    const context = await browser.newContext({ viewport: { width, height } })
    await guardLoopback(context, url)
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const chooserEvents = [],
      errors = []
    page.on('filechooser', (event) => chooserEvents.push(event))
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(url)
    const picker = page.getByRole('button', { name: '选择图片' })
    await picker.waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    const metrics = () =>
      picker.evaluate((b) => {
        const box = (o) => {
          const { x, y, width, height } = o.getBoundingClientRect()
          return [x, y, width, height]
        }
        const text = document.createRange()
        text.selectNodeContents(b.lastChild)
        const style = getComputedStyle(b)
        return {
          button: box(b),
          icon: box(b.querySelector('svg')),
          text: box(text),
          border: style.borderWidth,
          padding: style.padding,
        }
      })
    const normal = await metrics()
    const [x, y, w, h] = normal.button
    const check = async (selector) => {
      assert(await picker.evaluate((el, s) => el.matches(s), selector))
      assert.deepEqual(await metrics(), normal, selector)
    }
    const show = async (n) => {
      await page.waitForFunction((n) => document.querySelector('canvas')?.width === n, n)
      await page.locator('footer').getByText('预览就绪').waitFor()
      assert.deepEqual(
        await page
          .locator('canvas')
          .evaluate((c) => [c.height, ...c.getContext('2d').getImageData(0, 0, 1, 1).data]),
        [120, 196, 113, 52, 255],
      )
    }
    const choose = async (name, action, n) => {
      const before = chooserEvents.length
      const event = page.waitForEvent('filechooser')
      await action()
      const chooser = await event
      assert.equal(await chooser.element().getAttribute('aria-label'), '打开文件')
      // The intercepted native chooser returns no files on simulated cancellation.
      await chooser.setFiles(n ? await file(n) : [])
      if (n) await show(n)
      else await picker.waitFor()
      await page.evaluate(
        () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
      )
      assert.equal(chooserEvents.length - before, 1, name)
      console.log('PASS', width, name, 'filechooser=1', n || 'empty')
    }
    const hit = async (px) => {
      await page.mouse.move(1, 1)
      await page.mouse.move(px, y + h / 2)
      await check(':hover')
      assert(
        await picker.evaluate(
          (button, [x, y]) => button.contains(document.elementFromPoint(x, y)),
          [px, y + h / 2],
        ),
      )
      await page.mouse.down()
      await check(':active')
      await page.mouse.up()
    }
    await choose('icon', () => hit(normal.icon[0] + normal.icon[2] / 2))
    await page.mouse.move(1, 1)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await check(':focus-visible')
    for (const key of ['Space', 'Enter']) await choose(key, () => page.keyboard.press(key))
    await choose('text', () => hit(normal.text[0] + normal.text[2] / 2))
    await choose('left edge', () => hit(x + 3))
    await choose('right edge', () => hit(x + w - 3))
    await choose('padding', () => hit(x + 12), 190)
    assert.equal(await page.getByLabel('打开文件', { exact: true }).inputValue(), '')
    await choose('header', () => page.getByRole('button', { name: '打开图片' }).click(), 200)
    for (const [method, n] of [
      ['drop', 210],
      ['paste', 220],
    ]) {
      const payload = await file(n)
      await page.evaluate(
        ({ method, name, bytes }) => {
          const transfer = new DataTransfer()
          transfer.items.add(
            new File([Uint8Array.from(atob(bytes), (v) => v.charCodeAt(0))], name, { type: 'image/png' }),
          )
          const stage = document.querySelector('.stage')
          for (const type of method === 'drop' ? ['dragover', 'drop'] : ['paste']) {
            const opts = { bubbles: true, cancelable: true }
            const event =
              type === 'paste'
                ? new ClipboardEvent(type, { ...opts, clipboardData: transfer })
                : new DragEvent(type, { ...opts, dataTransfer: transfer })
            stage.dispatchEvent(event)
            if (!event.defaultPrevented) throw Error(type)
          }
        },
        { method, name: payload.name, bytes: payload.buffer.toString('base64') },
      )
      await show(n)
    }
    assert.equal(chooserEvents.length, 8)
    assert.deepEqual(errors, [])
    console.log('PASS', width, 'stable geometry, drop, paste', JSON.stringify(normal))
    await context.close()
  }
} finally {
  await browser.close()
}
