import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { guardLoopback, loopbackArgs } from './loopback.mjs'

// Hit testing is independent of the macOS Open sheet. Release outside the
// control so this check neither opens nor intercepts a native file dialog.
export async function checkImagePickers(page) {
  await page.getByLabel('选择图片', { exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => true))
  for (const name of ['打开文件', '选择图片']) {
    const input = page.getByLabel(name, { exact: true })
    const metrics = () =>
      input.evaluate((el) => {
        const wrapper = el.closest('.image-picker')
        const box = (node) => {
          const { x, y, width, height } = node.getBoundingClientRect()
          return [x, y, width, height]
        }
        const style = getComputedStyle(wrapper)
        return {
          type: el.type,
          hidden: el.hidden,
          tabIndex: el.tabIndex,
          input: box(el),
          control: box(wrapper),
          icon: box(wrapper.querySelector('svg')),
          text: box(wrapper.querySelector('span')),
          border: style.borderWidth,
          padding: style.padding,
        }
      })
    const normal = await metrics()
    assert.equal(normal.type, 'file')
    assert.equal(normal.hidden, false)
    assert.equal(normal.tabIndex, 0)
    assert.deepEqual(normal.input, normal.control)
    const [x, y, w, h] = normal.input
    if (name === '选择图片') {
      assert.equal(normal.padding, '6px 22px')
      assert(h >= 36 && w >= 96)
    }
    const points = [x + 3, x + 12, normal.icon[0] + normal.icon[2] / 2, x + w - 3]
    if (normal.text[2]) points.push(normal.text[0] + normal.text[2] / 2)
    for (const px of points) {
      await page.mouse.move(px, y + h / 2)
      assert(await input.evaluate((el, [x, y]) => el === document.elementFromPoint(x, y), [px, y + h / 2]))
      assert.deepEqual(await metrics(), normal)
    }
    await page.mouse.down()
    assert(await input.evaluate((el) => el.matches(':active')))
    assert.deepEqual(await metrics(), normal)
    await page.mouse.move(1, 1)
    await page.mouse.up()
    await input.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    assert(await input.evaluate((el) => el.matches(':focus-visible')))
    assert.deepEqual(await metrics(), normal)
    console.log('PASS native hit areas, stable geometry and keyboard focus', name, normal.input)
  }
}

export async function deliverImage(page, method, name, buffer) {
  await page.evaluate(
    ({ method, name, bytes }) => {
      const transfer = new DataTransfer()
      transfer.items.add(
        new File([Uint8Array.from(atob(bytes), (v) => v.charCodeAt(0))], name, { type: 'image/png' }),
      )
      const target = method === 'paste' ? document.activeElement : document.querySelector('.stage')
      for (const type of method === 'drop' ? ['dragover', 'drop'] : ['paste']) {
        const opts = { bubbles: true, cancelable: true }
        const event =
          type === 'paste'
            ? new ClipboardEvent(type, { ...opts, clipboardData: transfer })
            : new DragEvent(type, { ...opts, dataTransfer: transfer })
        target.dispatchEvent(event)
        if (!event.defaultPrevented) throw Error(type)
      }
    },
    { method, name, bytes: buffer.toString('base64') },
  )
}

// Headless Chrome cancels file selection automatically. This checks repeated
// trusted activation, not whether the operating system displayed a panel.
async function checkCancellation(page) {
  for (const name of ['打开文件', '选择图片']) {
    const picker = page.getByLabel(name, { exact: true })
    for (const action of ['click', 'click', 'Space', 'Enter']) {
      await picker.evaluate((el) => {
        const events = []
        const record = (event) => events.push([event.type, event.isTrusted])
        el.addEventListener('click', record)
        el.addEventListener('cancel', record, { once: true })
        el.addEventListener('cancel', () => el.removeEventListener('click', record), { once: true })
        window.pickerEvents = events
      })
      if (action === 'click') await picker.click()
      else await picker.press(action)
      await page.waitForFunction(() => window.pickerEvents.some(([type]) => type === 'cancel'))
      assert.deepEqual(await page.evaluate(() => window.pickerEvents), [
        ['click', true],
        ['cancel', true],
      ])
      assert.equal(await picker.inputValue(), '')
      assert.equal(await page.locator('canvas').count(), 0)
    }
    console.log('PASS repeated headless cancellation, Space and Enter', name)
  }
}

export async function checkTransfers(page) {
  for (const [method, width] of [
    ['paste', 220],
    ['drop', 210],
  ]) {
    const buffer = await sharp({ create: { width, height: 120, channels: 3, background: '#c47134' } })
      .png()
      .toBuffer()
    await deliverImage(page, method, 'synthetic-' + width + '.png', buffer)
    await page.waitForFunction((n) => document.querySelector('canvas')?.width === n, width)
    await page.locator('footer').getByText('预览就绪').waitFor()
    assert.deepEqual(
      await page
        .locator('canvas')
        .evaluate((c) => [c.height, ...c.getContext('2d').getImageData(0, 0, 1, 1).data]),
      [120, 196, 113, 52, 255],
    )
    console.log('PASS', method, width)
  }
}

if (import.meta.main) {
  const url = process.env.URL || 'http://127.0.0.1:8791/'
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.CHANNEL ?? 'chrome',
    args: loopbackArgs,
  })
  try {
    for (const [width, height] of [
      [1440, 920],
      [390, 844],
    ]) {
      const context = await browser.newContext({ viewport: { width, height } })
      await guardLoopback(context, url)
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(url)
      await checkImagePickers(page)
      await checkCancellation(page)
      await checkTransfers(page)
      assert.deepEqual(errors, [])
      await context.close()
    }
  } finally {
    await browser.close()
  }
}
