import { guardLoopback, loopbackArgs } from './loopback.mjs'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const url = process.env.URL || 'http://127.0.0.1:8791/'
const local = new URL(url).hostname === '127.0.0.1'
const mounted = process.argv.includes('--mounted')
const simulate = process.argv.includes('--simulate')
assert(!(mounted || simulate || process.env.LOCAL_MODELS) || local)
const out = process.env.SHOTS
if (out) mkdirSync(out, { recursive: true })
const browser = await chromium.launch({
  channel: process.env.CHANNEL ?? 'chrome',
  args: local ? loopbackArgs : [],
})
const desktop = { width: 1440, height: 960 },
  narrow = { width: 390, height: 844 }
const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN' })
if (local) await guardLoopback(context, url)
const page = await context.newPage()
page.setDefaultTimeout(local ? 10000 : 45000)
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const nodes = page.locator('.node')
const state = (node, text) => node.locator('.node-status').filter({ hasText: text }).waitFor()
const shot = async (name) => {
  if (!out) return
  await page.mouse.move(0, 0)
  await page.screenshot({ path: out + '/' + name + '.png' })
}
const names = [
  'vision_encoder.onnx',
  'vision_encoder.onnx_data',
  'prompt_encoder_mask_decoder.onnx',
  'prompt_encoder_mask_decoder.onnx_data',
  'model.onnx',
]
const files = (list) =>
  list.map((name) =>
    process.env.LOCAL_MODELS
      ? resolve(process.env.LOCAL_MODELS, name)
      : { name, mimeType: 'application/octet-stream', buffer: Buffer.from('presence check only') },
  )
const icon = '.lucide-square-dashed-mouse-pointer'
const errors = [],
  requests = []
page.on('pageerror', (e) => errors.push(e.message))
context.on('request', (r) => {
  if (/\/models\/|\.onnx/.test(r.url())) requests.push([r.method(), new URL(r.url()).pathname])
})
const picture = await sharp(
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640">
<defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#32648f"/><stop offset=".74" stop-color="#ffb779"/></linearGradient>
<linearGradient id="sea" x2="0" y2="1"><stop stop-color="#518899"/><stop offset="1" stop-color="#133956"/></linearGradient></defs>
<rect width="960" height="640" fill="url(#sky)"/><circle cx="650" cy="295" r="115" fill="#ffe4a6"/>
<path d="M0 270L240 201L611 414L797 279L960 225V430H0Z" fill="#786283"/>
<path d="M0 318L95 260L360 392L455 340L669 413L960 312V440H0Z" fill="#383d61"/>
<rect y="408" width="960" height="232" fill="url(#sea)"/>
${Array.from({ length: 27 }, (_, i) => '<path d="M' + (570 + Math.sin(i * 2.4) * 40 + i * 2) + ' ' + (414 + i * 7) + 'h' + (154 - i * 4) + '" stroke="#ffcd86" stroke-opacity="' + (0.8 - i * 0.026) + '" stroke-width="3"/>').join('')}
<path d="M0 340L130 372L301 455L0 536ZM960 361L787 429L960 481Z" fill="#192a4a"/>
<path d="M330 526H510L488 549H359Z" fill="#131d42"/><path d="M426 340V516H328Z" fill="#ffecce"/><path d="M433 369V516H506Z" fill="#f7a46e"/>
</svg>`),
)
  .png()
  .toBuffer()
const open = (name) => field('打开文件').setInputFiles({ name, mimeType: 'image/png', buffer: picture })
const ready = () => page.locator('footer').getByText('预览就绪').waitFor()
const flow = async (list) => {
  await click('工作流')
  await field('导入').setInputFiles({
    name: 'flow.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        name: '',
        version: 1,
        nodes: list.map(([type, name, p = {}]) => ({ type, name, p, enabled: true })),
      }),
    ),
  })
  await page.locator('dialog').waitFor({ state: 'detached' })
}
const pair = [
  ['bria', 'RMBG-2.0'],
  ['sam', 'SAM 2.1 Tiny'],
]
const models = async (text) => {
  await state(nodes.first(), text)
  await state(nodes.last(), text)
}
let response = 'html'
if (simulate)
  await context.route('**/models/*', async (route) => {
    if (response === 'unknown') return route.fulfill({ status: 503 })
    if (response === 'missing') return route.fulfill({ status: 404 })
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html', 'content-length': '8102' } })
  })
try {
  if (local)
    await page.addInitScript(() => {
      window.Worker = class extends Worker {
        set onmessage(fn) {
          super.onmessage = (e) => {
            if (e.data.reason && window.hold) {
              window.hold = false
              window.releaseError = () => fn(e)
            } else fn(e)
          }
        }
      }
    })
  const res = await page.goto(url)
  assert.equal(res.status(), 200)
  assert.equal(res.url(), url)
  console.log(browser.version(), url, await page.locator('script[type=module]').getAttribute('src'))
  await page.locator('nav ' + icon).waitFor()
  await flow(pair)
  const missing = '模型未下载或未导入'
  await models(mounted ? '本机挂载' : missing)
  await state(nodes.last(), mounted ? '等待点选' : missing)
  assert.equal(await page.locator('.node[data-state=error]').count(), mounted ? 0 : 2)
  const ids = await nodes.evaluateAll((list) => list.map((n) => n.dataset.nodeId))
  assert.equal(new Set(ids).size, 2)
  assert.equal(requests.length, mounted || simulate ? 10 : 0)
  await shot('before-image')
  await page.waitForTimeout(250)
  await page.reload()
  await models(mounted ? '本机挂载' : missing)
  assert.deepEqual(await nodes.evaluateAll((list) => list.map((n) => n.dataset.nodeId)), ids)
  if (mounted) {
    await page.setViewportSize(narrow)
    await nodes.last().locator(icon).waitFor()
    await shot('mounted-narrow')
    await page.setViewportSize(desktop)
    await click('模型管理')
    await page.locator('dialog ' + icon).waitFor()
    assert.equal(await page.locator('dialog .model small').filter({ hasText: '本机挂载' }).count(), 10)
    await shot('mounted')
    await click('关闭')
    console.log('PASS two mounted models, no source, no GET')
  } else {
    if (simulate) {
      // Hold ten old mount checks past a newer result, even if they were aborted.
      await page.evaluate(() => {
        const original = window.fetch
        window.probes = []
        window.fetch = (url, options) => {
          if (options?.method !== 'HEAD' || probes.length >= 10) return original(url, options)
          return new Promise((resolve) =>
            probes.push(() => resolve(new Response(null, { headers: { 'content-length': '100' } }))),
          )
        }
        window.dispatchEvent(new Event('online'))
      })
      await page.waitForFunction(() => probes.length === 10)
      await models('检查模型中')
      response = 'unknown'
      await page.evaluate(() => window.dispatchEvent(new Event('offline')))
      await models('状态未知')
      await page.evaluate(() => probes.forEach((fn) => fn()))
      await page.waitForTimeout(100)
      await models('状态未知')
      assert.equal(await page.locator('.node[data-state=error]').count(), 0)
      await shot('unknown')
      response = 'missing'
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await models(missing)
      console.log('PASS HTML fallback, checking, late mount probe, 503 unknown, 404 missing')
    }
    await open('sea.png')
    await page.locator('.notice.bad').filter({ hasText: 'model_fp16.onnx' }).waitFor()
    await click('关闭提示')
    await models(missing)
    for (const [name, size] of [
      ['desktop', desktop],
      ['narrow', narrow],
    ]) {
      await page.setViewportSize(size)
      await nodes.last().locator(icon).waitFor()
      await page.locator('.inspector ' + icon).waitFor()
      const dimensions = await nodes.evaluateAll((list) =>
        list.map((n) => {
          const t = n.querySelector('.nodename small')
          return [
            getComputedStyle(t).color,
            n.scrollWidth <= n.clientWidth + 1,
            t.scrollWidth <= t.clientWidth + 1,
          ]
        }),
      )
      for (const d of dimensions) assert.deepEqual(d, ['rgb(255, 170, 166)', true, true])
      await shot(name)
    }
    await page.locator('.mobileTools').click()
    await page.locator('dialog ' + icon).waitFor()
    await shot('drawer')
    await click('关闭')
    await nodes.last().getByLabel('折叠').click()
    await nodes.last().getByLabel('展开').waitFor()
    await state(nodes.last(), missing)
    await nodes.last().locator(icon).waitFor()
    await shot('collapsed')
    await nodes.last().getByLabel('展开').click()
    await page.setViewportSize(desktop)
    await click('重试')
    await page.locator('.notice.bad').filter({ hasText: 'model_fp16.onnx' }).waitFor()
    await models(missing)
    console.log('PASS restored IDs, blocked downstream missing, selected, collapsed, mobile, icons and retry')
    if (local) {
      await click('管理模型 SAM 2.1 Tiny')
      await page.locator('dialog ' + icon).waitFor()
      if (simulate) {
        await page.evaluate(() => {
          const put = IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put = function (value, key) {
            if (String(key).startsWith('model:')) {
              IDBObjectStore.prototype.put = put
              throw new DOMException('空间不足', 'QuotaExceededError')
            }
            return put.apply(this, arguments)
          }
        })
        await field('导入模型文件').setInputFiles(files(names.slice(0, 1)))
        await page.locator('dialog .danger').filter({ hasText: '空间不足' }).waitFor()
        await models(missing)
        console.log('PASS failed model import retains its error and leaves status intact')
      }
      await page.locator('[data-model=sam] summary').click()
      await field('导入模型文件').setInputFiles(files(names.slice(0, 3)))
      await state(nodes.last(), '缺 1 个文件')
      await field('移除缓存 ' + names[0]).waitFor()
      await field('导入模型文件').setInputFiles(files(names.slice(3, 4)))
      await state(nodes.last(), '已缓存 · 等待点选')
      await click('关闭')
      await page.locator('.notice.bad').waitFor()
      await click('关闭提示')
      await state(nodes.first(), missing)
      await shot('recovery')
      await page.setViewportSize(narrow)
      await shot('recovery-narrow')
      await page.setViewportSize(desktop)
      await click('模型管理')
      await page.locator('[data-model=sam] summary').click()
      await click('移除缓存 ' + names[1])
      await state(nodes.last(), '缺 1 个文件')
      await field('导入模型文件').setInputFiles(files([names[1]]))
      await state(nodes.last(), '已缓存')
      await click('关闭')
      console.log('PASS partial, SAM-only recovery, deletion, re-import')
    }
    await nodes.first().getByLabel('旁路').click()
    await ready()
    assert.equal(await nodes.first().locator('.node-status').count(), 0)
    await nodes.last().locator('.nodename').click()
    await click('复制节点')
    await state(nodes.nth(2), local ? '已缓存' : missing)
    await nodes.nth(2).getByLabel('旁路').click()
    const copy = await nodes.nth(2).getAttribute('data-node-id')
    await nodes.nth(2).dragTo(nodes.nth(1))
    await nodes.nth(1).getByLabel('启用').waitFor()
    assert.equal(await nodes.nth(1).getAttribute('data-node-id'), copy)
    await state(nodes.nth(2), local ? '已缓存' : missing)
    await click('删除节点')
    await ready()
    await flow([
      ['watermark', '图标 A', { kind: 'image' }],
      ['watermark', '图标 B', { kind: 'image' }],
      ...pair,
    ])
    const reason = '请先选择素材图片'
    await state(nodes.first(), reason)
    await state(nodes.nth(2), missing)
    await state(nodes.last(), local ? '已缓存' : missing)
    await nodes.first().getByLabel('旁路').click()
    await state(nodes.nth(1), reason)
    assert.equal(await nodes.first().locator('.node-status').count(), 0)
    await shot('ordinary')
    await page.setViewportSize(narrow)
    await nodes.nth(1).locator('.nodename').click()
    await state(nodes.nth(1), reason)
    await shot('ordinary-narrow')
    await field('选择水印图').setInputFiles({
      name: 'mark.png',
      mimeType: 'image/png',
      buffer: await sharp(picture).resize(96).png().toBuffer(),
    })
    await ready()
    assert.equal(await nodes.nth(1).locator('.node-status').count(), 0)
    await shot('ordinary-recovery-narrow')
    await page.setViewportSize(desktop)
    await shot('ordinary-recovery')
    if (local) {
      await page.evaluate(() => (window.hold = true))
      await nodes.first().getByLabel('启用').click()
      await page.waitForFunction(() => window.releaseError)
      await nodes.first().getByLabel('旁路').click()
      await open('new.png')
      await page.locator('.notice.bad').filter({ hasText: 'model_fp16.onnx' }).waitFor()
      await page.evaluate(() => window.releaseError())
      await page.waitForTimeout(100)
      assert.equal(await nodes.first().locator('.node-status').count(), 0)
      assert.equal(await nodes.nth(1).locator('.node-status').count(), 0)
      await state(nodes.nth(2), missing)
      console.log('PASS delayed real Worker error after bypass and source swap')
    }
    console.log('PASS duplicate IDs distinct, drag, bypass, restore, image watermark error and repair')
  }
  assert(!requests.some(([method]) => method !== 'HEAD'))
  if (!mounted && !simulate) assert.equal(requests.length, 0)
  assert.deepEqual(errors, [])
  console.log('PASS', requests.length, 'model HEAD requests, no model GET, no page exceptions')
} catch (e) {
  console.error((await page.locator('body').innerText()).slice(-550), errors, requests.slice(-6))
  await shot('failure')
  throw e
} finally {
  await browser.close()
}
