import { guardLoopback, loopbackArgs } from './loopback.mjs'
import { setupMirror, exerciseDownload } from './rmbg-download.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'
import sharp from 'sharp'

const samples = [
  {
    id: 'mug',
    w: 900,
    h: 700,
    fg: [400, 380],
    bg: [678, 322],
    svg: `<defs>
      <linearGradient id="b" x2="0.3" y2="1"><stop stop-color="#f6f1dd"/><stop offset="1" stop-color="#e3cbac"/></linearGradient>
      <linearGradient id="g"><stop stop-color="#103440"/><stop offset=".27" stop-color="#23818a"/><stop offset=".66" stop-color="#145966"/><stop offset="1" stop-color="#092433"/></linearGradient>
      </defs><rect width="900" height="700" fill="url(#b)"/>
      <path d="M538 235 C790 112 822 464 570 462" fill="none" stroke="#113d47" stroke-width="47"/>
      <path d="M202 163 L222 507 C228 614 561 614 583 507 L606 163Z" fill="url(#g)"/>
      <ellipse cx="404" cy="163" rx="202" ry="68" fill="#98b7b1"/>
      <ellipse cx="404" cy="163" rx="192" ry="59" fill="#152c32"/>
      <ellipse cx="404" cy="175" rx="181" ry="46" fill="#502818"/>
      <ellipse cx="404" cy="175" rx="165" ry="40" fill="#b46b3d"/>
      <path d="M403 201Q281 161 362 157 Q388 154 405 167 Q423 153 450 158 Q527 167 403 201" fill="#fff2d3"/>
      <circle cx="404" cy="384" r="69" fill="#ecd7a8"/>
      <path d="M343 414l47-75 28 45 17-28 33 58Z" fill="#20505a"/>`,
  },
  {
    id: 'headphones',
    w: 800,
    h: 800,
    fg: [193, 497],
    bg: [401, 437],
    svg: `<defs>
      <linearGradient id="b" x2="0.3" y2="1"><stop stop-color="#fce1a4"/><stop offset="1" stop-color="#eaa13e"/></linearGradient>
      <linearGradient id="g"><stop stop-color="#121623"/><stop offset=".35" stop-color="#49495a"/><stop offset="1" stop-color="#10111d"/></linearGradient>
      <linearGradient id="h"><stop stop-color="#a23727"/><stop offset=".64" stop-color="#fa6540"/><stop offset="1" stop-color="#e04121"/></linearGradient>
      </defs><rect width="800" height="800" fill="url(#b)"/>
      <path d="M150 503 C-15 -12 815 -12 650 503" fill="none" stroke="#22212b" stroke-width="46"/>
      <path d="M168 225 C262 61 538 61 632 225" fill="none" stroke="#34323b" stroke-width="76" stroke-linecap="round"/>
      <g id="ear" transform="rotate(-17 194 500)">
      <rect x="107" y="384" width="152" height="252" rx="70" fill="url(#h)"/>
      <rect x="180" y="359" width="108" height="300" rx="54" fill="url(#g)"/>
      <rect x="183" y="399" width="9" height="222" rx="4" fill="#444354"/>
      <rect x="104" y="447" width="32" height="124" rx="16" fill="#af3629"/>
      </g><use href="#ear" transform="translate(800 0) scale(-1 1)"/>`,
  },
]
const host = process.env.RMBG_PAGES ? 'https://img-toolbox.terrace.ink' : 'http://127.0.0.1:8791'
const mock = process.argv.includes('--mock')
assert(!mock || (!process.env.RMBG_PAGES && !process.env.RMBG_IMPORT))
const outputDir = mock
  ? (process.env.MODEL_OUTPUT || 'out/rmbg-download/') + 'mock/'
  : (process.env.MODEL_OUTPUT || 'out/model-manager/') + (process.env.RMBG_PAGES ? 'live' : 'local') + '/'
const manual = !!process.env.RMBG_PAGES || !!process.env.RMBG_IMPORT
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--enable-unsafe-webgpu', ...(process.env.RMBG_PAGES ? [] : loopbackArgs)],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 920 } })
if (!process.env.RMBG_PAGES) await guardLoopback(context, host)
const mirror = mock ? await setupMirror(context, host) : undefined
const page = await context.newPage()
page.setDefaultTimeout(120000)
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const ready = async () => {
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.deepEqual(await page.locator('.bad').allTextContents(), [])
}
const requests = [],
  errors = []
context.on('request', (r) => {
  if (
    process.env.RMBG_PAGES &&
    (r.url().startsWith(host + '/cdn-cgi/') || r.url().startsWith('https://static.cloudflareinsights.com/'))
  ) {
    console.log('edge', r.method(), new URL(r.url()).pathname.slice(0, 32))
    return
  }
  if (mock && r.url().startsWith(mirror.base)) return
  if (!['GET', 'HEAD'].includes(r.method())) errors.push(r.method())
  if (r.url().startsWith('http') && !r.url().startsWith(host + '/')) errors.push(r.url())
  if (r.url().includes('/models/')) requests.push(r.method() + ' ' + r.url())
})
page.on('response', (r) => {
  if (r.url().includes('/models/')) console.log('response', r.status(), r.url())
})
page.on('requestfailed', (r) => console.log('request failed', r.url(), r.failure().errorText))
page.on('console', (m) => {
  if (['error', 'warning'].includes(m.type())) console.log(m.text().slice(0, 450))
})
page.on('pageerror', (e) => errors.push(e.message))

// Instrument the production image worker in this isolated test context only.
// Call through to native methods and count completed calls, including the actual device.
function probe() {
  const stats = (self.stats = { dispatches: 0, submits: 0, devices: [], progress: [] })
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await request.apply(this, args)
    const { vendor, architecture, isFallbackAdapter } = device.adapterInfo
    stats.devices.push({
      vendor,
      architecture,
      isFallbackAdapter,
      maxBuffers: device.limits.maxStorageBuffersPerShaderStage,
    })
    self.gpuQueue = device.queue
    return device
  }
  for (const [proto, name, key] of [
    [GPUComputePassEncoder.prototype, 'dispatchWorkgroups', 'dispatches'],
    [GPUQueue.prototype, 'submit', 'submits'],
  ]) {
    const original = proto[name]
    proto[name] = function (...args) {
      const result = original.apply(this, args)
      stats[key]++
      return result
    }
  }
  const send = self.postMessage
  self.postMessage = function (message, ...args) {
    if (message.status || message.bitmap)
      stats.progress.push([
        message.status || 'bitmap',
        Math.round(performance.now()),
        stats.dispatches,
        stats.submits,
      ])
    return send.call(this, message, ...args)
  }
}

async function run({ id, w, h, fg, bg }, offline) {
  const workerReady = page.waitForEvent('worker')
  await page.getByLabel('打开文件', { exact: true }).setInputFiles('scratch/rmbg-' + id + '.png')
  const worker = await workerReady
  await page.locator('canvas').waitFor()
  await ready()
  await worker.evaluate(probe)
  const start = performance.now()
  await click('添加RMBG-2.0')
  await page.locator('footer .cancel,.bad').first().waitFor()
  await ready()
  const elapsed = Math.round(performance.now() - start)
  const stats = await worker.evaluate(async () => {
    await self.gpuQueue?.onSubmittedWorkDone()
    return self.stats
  })
  console.log(JSON.stringify({ id, offline, elapsed, stats }))
  assert(
    stats.dispatches > 0 && stats.submits > 0 && stats.devices.some((d) => d.vendor && !d.isFallbackAdapter),
  )
  await page.mouse.move(0, 0)
  await page.screenshot({ path: outputDir + 'rmbg-' + id + '-editor.png' })
  const output = outputDir + 'rmbg-' + id + '.png'
  const begin = performance.now()
  await click('导出图片')
  await page.getByLabel('格式', { exact: true }).selectOption('png')
  const event = page.waitForEvent('download')
  await click('下载图片')
  await (await event).saveAs(output)
  const exportMs = Math.round(performance.now() - begin)
  await click('关闭')
  const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, info.channels], [w, h, 4])
  const pixel = ([x, y]) => [...data.subarray(4 * (y * w + x), 4 * (y * w + x + 1))]
  let opaque = 0,
    transparent = 0
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 255) opaque++
    if (data[i] === 0) transparent++
  }
  console.log(
    JSON.stringify({
      id,
      w,
      h,
      exportMs,
      fg,
      foreground: pixel(fg),
      bg,
      background: pixel(bg),
      corner: pixel([0, 0]),
      opaque,
      transparent,
      partial: w * h - opaque - transparent,
    }),
  )
  assert(
    pixel(fg)[3] > 230 && pixel([0, 0])[3] < 10 && pixel(bg)[3] < 20 && opaque > 10000 && transparent > 10000,
  )
}

try {
  await mkdir(outputDir, { recursive: true })
  await mkdir('scratch', { recursive: true })
  for (const { id, w, h, svg } of samples) {
    await sharp(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${svg}</svg>`),
    )
      .png()
      .toFile('scratch/rmbg-' + id + '.png')
  }
  console.log('Chrome', browser.version())
  await page.goto(host)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  console.log(
    host,
    await page.locator('script[type=module]').getAttribute('src'),
    await page.evaluate(() => caches.keys()),
  )
  if (mock) await exerciseDownload(page, mirror, outputDir)
  if (manual) {
    await click('模型管理')
    const card = page.locator('[data-model=bria]')
    assert.match(await card.innerText(), /BRIA AI RMBG-2.0/)
    await page.getByLabel('下载 RMBG-2.0 FP16', { exact: true }).waitFor()
    await page.getByLabel('导入模型文件').setInputFiles('models/model_fp16.onnx')
    await card.locator('summary').filter({ hasText: 'FP16 · 已缓存' }).waitFor()
    console.log('PASS authorized manual import')
    await click('关闭')
  }
  await run(samples[0], false)
  if (manual || mock)
    assert.deepEqual(
      requests.filter((r) => r.startsWith('GET ')),
      [],
    )
  const bytes = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open(location.protocol === 'https:' ? 'yingzhan:/' : 'keyval-store')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    const r = db.transaction('keyval').objectStore('keyval').get('model:model_fp16.onnx')
    return new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result?.size)
      r.onerror = () => reject(r.error)
    })
  })
  console.log('IndexedDB model bytes', bytes)
  assert.equal(bytes, 513576499)
  await click('模型管理')
  await page.locator('[data-model=bria] summary').click()
  await page.getByLabel('移除缓存 model_fp16.onnx', { exact: true }).waitFor()
  await page.screenshot({ path: outputDir + 'rmbg-cache.png' })
  await click('关闭')
  await click('删除节点')
  await ready()
  await page.waitForTimeout(400)
  requests.length = 0
  await context.setOffline(true)
  const pageResponse = await page.reload()
  assert(pageResponse.fromServiceWorker())
  assert.equal(await page.evaluate(() => navigator.onLine), false)
  console.log('Reload offline from Service Worker')
  await run(samples[1], true)
  // Switch with the existing node, then pin the original during a real inference.
  await ready()
  const worker = page.workers().at(-1)
  const calls = () =>
    worker.evaluate(() => ({
      dispatches: self.stats.dispatches,
      runs: self.stats.progress.filter(([s]) => s.startsWith('BRIA RMBG-2.0')).length,
      decodes: self.stats.progress.filter(([s]) => s === '正在解码').length,
    }))
  const before = await calls()
  await page.getByLabel('打开文件', { exact: true }).setInputFiles('scratch/rmbg-mug.png')
  await page.waitForFunction(
    () =>
      document.querySelector('canvas')?.width === 900 &&
      document.querySelector('footer .cancel')?.textContent.includes('原图预览'),
  )
  const corner = () =>
    page.locator('canvas').evaluate((c) => c.getContext('2d').getImageData(0, 0, 1, 1).data[3])
  assert.equal(await corner(), 255)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: outputDir + 'rmbg-first.png' })
  await click('原图')
  await ready()
  assert.equal(await corner(), 255)
  await click('最终效果')
  await ready()
  assert.equal(await corner(), 0)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: outputDir + 'rmbg-finished.png' })
  const switched = await calls()
  assert.equal(switched.runs - before.runs, 1)
  assert.equal(switched.decodes - before.decodes, 1)
  assert(switched.dispatches > before.dispatches)
  await click('添加文字水印')
  await page.getByLabel('排列', { exact: true }).selectOption('stagger')
  await page.getByLabel('横间距', { exact: true }).fill('24')
  await page.getByLabel('不透明度', { exact: true }).fill('0.8')
  await click('导出图片')
  const download = page.waitForEvent('download')
  await click('下载图片')
  await (await download).saveAs(outputDir + 'rmbg-marked.png')
  await click('关闭')
  await ready()
  const marked = await calls()
  assert.deepEqual(marked, switched)
  const { data, info } = await sharp(outputDir + 'rmbg-marked.png')
    .raw()
    .toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, info.channels], [900, 700, 4])
  const original = await sharp(outputDir + 'rmbg-mug.png')
    .raw()
    .toBuffer()
  assert(!original.equals(data))
  assert(data.some((v, i) => i % 4 === 3 && v === 0))
  console.log('PASS · same worker offline swap, manual original, cached result and downstream export', {
    before,
    switched,
    marked,
  })
  console.log('Offline model requests', requests)
  assert.deepEqual(requests, [])
  if (mock) assert.equal(mirror.calls.length, mirror.finalCount)
  assert.deepEqual(errors, [])
  console.log('PASS · BRIA online and offline, native WebGPU compute, two decoded RGBA PNGs')
} catch (e) {
  console.error(
    (
      await page
        .locator('body')
        .innerText({ timeout: 1000 })
        .catch(() => '')
    ).slice(-550),
    errors,
  )
  await page.screenshot({ path: 'scratch/rmbg-failure.png', timeout: 3000 }).catch(() => {})
  throw e
} finally {
  await browser.close()
}
