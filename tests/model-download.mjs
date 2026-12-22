import { guardLoopback, loopbackArgs } from './loopback.mjs'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { readFileSync, mkdirSync } from 'node:fs'
import { fp16, required, sources, totalBytes } from '../src/modelCatalog.ts'

const mode = process.argv[2] || 'mock'
assert(['mock', 'local', 'live', 'legacy'].includes(mode))
const live = mode === 'live',
  mock = mode === 'mock',
  legacy = mode === 'legacy'
const host = live ? 'https://img-toolbox.terrace.ink/' : 'http://127.0.0.1:8791/'
const cdn = 'https://img-toolbox-cdn.terrace.ink/' + sources.sam.path
const names = required.sam.fp16
const out = (process.env.MODEL_OUTPUT || 'out/model-manager/') + mode + '/'
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--enable-unsafe-webgpu', ...(mock || legacy ? loopbackArgs : [])],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
if (mock || legacy) await guardLoopback(context, host)
const page = await context.newPage()
page.setDefaultTimeout(60000)
const errors = [],
  requests = [],
  gets = []
context.on('request', (r) => {
  const url = r.url()
  if (!/^https?:/.test(url)) return
  if (
    live &&
    (url.startsWith(host + 'cdn-cgi/') || url.startsWith('https://static.cloudflareinsights.com/'))
  ) {
    console.log('edge', r.method(), new URL(url).pathname.slice(0, 32))
    return
  }
  if (url.startsWith(cdn)) requests.push(url.slice(cdn.length))
  else if (!url.startsWith(host)) errors.push(url)
  if (url.includes('/models/') && r.method() !== 'HEAD') gets.push(url)
  if (!['HEAD', 'GET'].includes(r.method())) errors.push(r.method())
})
page.on('pageerror', (e) => errors.push(e.message))
page.on('response', (r) => {
  if (r.url().startsWith(cdn))
    console.log(
      r.status(),
      r.url(),
      r.headers()['content-length'],
      r.headers()['access-control-allow-origin'],
      r.fromServiceWorker(),
    )
})
page.on('requestfailed', (r) => console.log('failed', r.url(), r.failure()))
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().includes('404')) console.log(m.text().slice(0, 250))
})
const shot = async (name) => {
  await page.mouse.move(0, 0)
  await page.screenshot({ path: out + name + '.png' })
}
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const card = page.locator('[data-model=sam]')
const state = (text) => page.locator('.node-status').filter({ hasText: text }).waitFor()
const ready = () => page.locator('footer').getByText('预览就绪').waitFor()
const png = async (x) =>
  sharp(
    Buffer.from(
      '<svg width="512" height="512"><rect width="512" height="512" fill="#ffefca"/><circle cx="' +
        x +
        '" cy="253" r="117" fill="#ae2507"/></svg>',
    ),
  )
    .png()
    .toBuffer()
const open = async (x) => {
  await field('打开文件').setInputFiles({
    name: 'circle-' + x + '.png',
    mimeType: 'image/png',
    buffer: await png(x),
  })
  await page.locator('canvas').waitFor()
  await ready()
}
const upload = (list) => field('导入模型文件').setInputFiles(list.map((n) => 'models/' + n))
const notice = (text) => page.locator('.model-notice').filter({ hasText: text }).waitFor()
const cached = () => card.locator('summary').filter({ hasText: 'FP16 · 已缓存' }).waitFor({ timeout: 360000 })
async function verifyDB() {
  const actual = await page.evaluate(async (names) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(location.protocol === 'https:' ? 'yingzhan:/' : 'keyval-store')
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    })
    const result = {}
    for (const name of names) {
      const blob = await new Promise((res, rej) => {
        const r = db
          .transaction('keyval')
          .objectStore('keyval')
          .get('model:' + name)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      result[name] = {
        size: blob.size,
        hash: [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join(''),
      }
    }
    db.close()
    return result
  }, names)
  assert.deepEqual(actual, Object.fromEntries(names.map((n) => [n, fp16[n]])))
  console.log('PASS IndexedDB', JSON.stringify(actual))
}
async function save(name, x) {
  await page.waitForFunction(
    () => document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1, 1).data[3] < 15,
  )
  await ready()
  await shot(name + '-editor')
  await click('导出图片')
  await field('格式').selectOption('png')
  const download = page.waitForEvent('download')
  await click('下载图片')
  await (await download).saveAs(out + name + '.png')
  await click('关闭')
  const { data, info } = await sharp(out + name + '.png')
    .raw()
    .toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, info.channels], [512, 512, 4])
  const alpha = (x, y) => data[4 * (y * 512 + x) + 3]
  console.log('PNG', name, info.width, info.height, alpha(x, 253), alpha(0, 0), alpha(512 - x, 253))
  assert(alpha(x, 253) > 230 && alpha(0, 0) < 15 && alpha(512 - x, 253) < 15)
}
async function select(box, x) {
  const a = await page.locator('.art').boundingBox()
  const xy = (u, v) => [a.x + (u * a.width) / 512, a.y + (v * a.height) / 512]
  if (box) {
    await click('框选')
    await page.mouse.move(...xy(x - 130, 123))
    await page.mouse.down()
    await page.mouse.move(...xy(x + 130, 383), { steps: 10 })
    await page.mouse.up()
  } else {
    await click('正点')
    await page.mouse.click(...xy(x, 253))
  }
}
let fault = 'short'
try {
  // Hide the read-only mount. Only mock mode intercepts model mirror responses.
  if (!live) await context.route(host + 'models/**', (r) => r.fulfill({ status: 404 }))
  if (mock)
    await context.route(cdn + '**', async (r) => {
      const name = r.request().url().slice(cdn.length)
      assert(names.includes(name))
      const body = readFileSync('models/' + name)
      const headers = { 'access-control-allow-origin': '*', 'content-type': 'application/octet-stream' }
      if (fault === 'short') return r.fulfill({ headers, body: body.subarray(1) })
      if (fault === 'hash' && name === names[0]) body[0] ^= 1
      if (fault === 'cancel') await new Promise((resolve) => setTimeout(resolve, 900))
      if (fault === 'last' && name === names[3]) return r.fulfill({ headers, status: 503 })
      return r.fulfill({ headers, body })
    })
  const res = await page.goto(host, { waitUntil: 'domcontentloaded' })
  assert.equal(res.status(), 200)
  const js = await page.locator('script[type=module]').getAttribute('src')
  console.log(browser.version(), mode, host, js)
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 150000 })
  const sw = await page.evaluate(async () =>
    Promise.all((await caches.keys()).map(async (k) => [k, (await (await caches.open(k)).keys()).length])),
  )
  console.log('SW', sw)
  if (live) {
    assert(readFileSync('dist/index.html', 'utf8').includes(js))
    assert(readFileSync('dist/sw.js', 'utf8').includes('"' + sw[0][0] + '"'))
  }
  await field('图片隐私说明').hover()
  await page.getByText('本机处理，图片不会上传').waitFor()
  await open(160)
  await click('添加SAM 2.1 Tiny')
  await state('模型未下载或未导入')
  await select(false, 160)
  await page.locator('.notice.bad').filter({ hasText: 'vision_encoder_fp16.onnx' }).waitFor()
  await click('模型管理')
  await click('重新检查模型')
  await card.locator('summary').filter({ hasText: '模型未下载或未导入' }).waitFor()
  assert.match(await page.locator('[data-model=bria]').innerText(), /CC BY-NC 4.0/)
  await field('下载 RMBG-2.0 FP16').waitFor()
  await shot('manager')
  assert.deepEqual(requests, [])
  console.log('PASS no CDN on startup, missing inference or check')
  const download = '下载 SAM 2.1 Tiny FP16',
    retry = '重试下载 SAM 2.1 Tiny FP16'
  if (legacy) {
    await upload(required.sam.fp32)
    await card.locator('summary').filter({ hasText: 'FP32 · 已缓存' }).waitFor()
    await upload([names[0]])
    await notice('模型缓存已更新')
    await field('移除缓存 ' + names[0]).waitFor({ state: 'attached' })
    await state('FP32 · 已缓存')
  } else {
    if (mock) {
      await click(download)
      await notice('长度校验失败')
      await state('模型校验失败')
      await shot('length')
      fault = 'hash'
      await click(retry)
      await notice('SHA-256 校验失败')
      await shot('sha')
      assert.equal(await card.locator('[aria-label^=移除缓存]').count(), 0)
      fault = 'ok'
    }
    await click(mock ? retry : download)
    const progress = card.locator('progress')
    await progress.waitFor()
    assert.equal(+(await progress.getAttribute('max')), totalBytes('sam'))
    if (!mock)
      await page.waitForFunction(
        () =>
          document.querySelector('progress')?.value > 1048576 ||
          document.querySelector('.model-notice[role=alert]'),
      )
    await shot('progress')
    await Promise.race([
      cached(),
      page
        .locator('.model-notice[role=alert]')
        .waitFor({ timeout: 360000 })
        .then(async () => {
          throw Error(await card.innerText())
        }),
    ])
    if (!mock) assert.deepEqual(requests, names)
    await verifyDB()
    if (mock) {
      fault = 'cancel'
      await click(download)
      await click('取消下载')
      await notice('已取消')
      fault = 'last'
      await click(download)
      await notice('HTTP 503')
      await verifyDB()
      console.log('PASS failed retry and cancellation preserve verified cache')
    }
    await shot('cached')
  }
  await click('关闭')
  await ready()
  await state((legacy ? 'FP32' : 'FP16') + ' · 已缓存')
  await save('sam-online', 160)
  if (legacy) {
    await click('模型管理')
    await field('SAM 2.1 Tiny 精度').selectOption('fp16')
    await state('缺 3 个文件')
    await upload(names.slice(1))
    await cached()
    await click('关闭')
    await ready()
    await state('FP16 · 已缓存')
    await save('sam-16', 160)
    await click('模型管理')
    await field('SAM 2.1 Tiny 精度').selectOption('fp32')
    await click('关闭')
    await ready()
    await state('FP32 · 已缓存')
    await save('sam-32', 160)
    assert.deepEqual(requests, [])
    console.log('PASS complete FP32 over partial FP16, manual FP16, FP32 switch')
  }
  if (mock) {
    await page.evaluate(
      async ([name, size]) => {
        const db = await new Promise((resolve) => {
          const req = indexedDB.open('keyval-store')
          req.onsuccess = () => resolve(req.result)
        })
        const tx = db.transaction('keyval', 'readwrite')
        tx.objectStore('keyval').put(new Blob([new Uint8Array(size)]), 'model:' + name)
        await new Promise((resolve) => (tx.oncomplete = resolve))
        db.close()
      },
      [names[0], fp16[names[0]].size],
    )
    await click('模型管理')
    await click('重新检查模型')
    await click('关闭')
    await state('模型校验失败')
    await shot('bad-cache')
    await click('模型管理')
    await upload([names[0]])
    await notice('模型缓存已更新')
    await click('关闭')
    await ready()
    await state('FP16 · 已缓存')
    console.log('PASS corrupt cached bytes rejected on load, fixed by verified import')
  }
  await click('清空')
  await ready()
  await page.waitForTimeout(500)
  const count = requests.length
  await context.setOffline(true)
  assert((await page.reload()).fromServiceWorker())
  assert.equal(await page.evaluate(() => navigator.onLine), false)
  await state((legacy ? 'FP32' : 'FP16') + ' · 已缓存')
  await open(160)
  await select(false, 160)
  await save('sam-point', 160)
  await click('清空')
  await ready()
  await open(352)
  await select(true, 352)
  await save('sam-box', 352)
  assert.equal(requests.length, count)
  assert.deepEqual(gets, [])
  assert.deepEqual(errors, [])
  console.log('PASS offline reload, point, replacement, box, PNG, no mount GET or upload', requests)
} catch (e) {
  console.error((await page.locator('body').innerText()).slice(-950), errors, gets, requests)
  await shot('failure')
  throw e
} finally {
  await browser.close()
}
