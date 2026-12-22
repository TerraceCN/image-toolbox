import { checkImagePickers } from './open-image.mjs'
import { guardLoopback, loopbackArgs } from './loopback.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, readdirSync, createReadStream } from 'node:fs'
import { extname, resolve } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { chromium } from 'playwright'
import sharp from 'sharp'

const base = process.argv.includes('--root') ? '/' : '/image-toolbox/'
const assets = readdirSync('dist/assets').map((name) => 'assets/' + name)
const expected = ['', 'index.html', ...assets].map((name) => base + name)
const allowed = new Set([...expected, base + 'sw.js'])
const types = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.html': 'text/html',
  '.txt': 'text/plain',
}
const errors = []
// No SPA fallback, COOP, COEP, model directory or root assets.
const server = createServer((req, res) => {
  if (req.url === '/seed')
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<link rel="icon" href="data:,">')
  if (req.method !== 'GET' || !allowed.has(req.url)) {
    errors.push(req.method + ' ' + req.url)
    return res.writeHead(404).end()
  }
  const path = 'dist/' + (req.url.slice(base.length) || 'index.html')
  res.writeHead(200, { 'Content-Type': types[extname(path)] })
  createReadStream(path).pipe(res)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const url = origin + base
const channel = process.env.CHANNEL ?? 'chrome'
const models = process.env.LOCAL_MODELS
const browser = await chromium.launch({
  channel,
  args: [...loopbackArgs, ...(models ? ['--enable-gpu', '--enable-unsafe-webgpu'] : [])],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 920 } })
await guardLoopback(context, origin)
const page = await context.newPage()
page.setDefaultTimeout(models ? 100000 : 20000)
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const field = (name) => page.getByLabel(name, { exact: true }).first()
const ready = async () => {
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.deepEqual(await page.locator('.bad').allTextContents(), [])
}
const png = await sharp(
  Buffer.from(
    '<svg width="512" height="512"><rect width="512" height="512" fill="white"/><circle cx="237" cy="253" r="136" fill="#c61904"/></svg>',
  ),
)
  .png()
  .toBuffer()
const open = async () => {
  await field('打开文件').setInputFiles({ name: 'circle.png', mimeType: 'image/png', buffer: png })
  await page.locator('canvas').waitFor()
  await ready()
}
const save = async (format) => {
  await click('导出图片')
  await field('格式').selectOption(format)
  const event = page.waitForEvent('download')
  await click('下载图片')
  const bytes = readFileSync(await (await event).path())
  await click('关闭')
  if (format === 'bmp') {
    assert.equal(bytes.toString('ascii', 0, 2), 'BM')
    assert.equal(bytes.readInt32LE(18), 512)
    return
  }
  const { data, info } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [512, 512])
  if (format === 'png') {
    const canvas = await page.locator('canvas').evaluate((c) => c.toDataURL().split(',')[1])
    assert(data.equals(await sharp(Buffer.from(canvas, 'base64')).removeAlpha().raw().toBuffer()))
    assert(!data.equals(await sharp(png).removeAlpha().raw().toBuffer()))
  }
}
try {
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(origin + '/seed')
  const otherBase = base === '/' ? '/image-toolbox/' : '/'
  const sibling = ['yingzhan-aaaaaaaaaaaaaa', 'yingzhan-' + encodeURIComponent(otherBase) + '-aaaaaaaaaaaaaa']
  const prefix = 'yingzhan-' + encodeURIComponent(base) + '-'
  const old = prefix + 'aaaaaaaaaaaaaa'
  await page.evaluate(
    (names) => Promise.all(names.map((name) => caches.open(name))).then(() => true),
    [...sibling, old],
  )
  context.on('request', (req) => {
    if (
      /^https?:/.test(req.url()) &&
      (!req.url().startsWith(url) || req.method() !== 'GET' || !allowed.has(new URL(req.url()).pathname))
    )
      errors.push(req.method() + ' ' + req.url())
  })
  await page.goto(url)
  assert.equal(
    await page
      .locator('script[type="module"]')
      .getAttribute('src')
      .then((path) => path.startsWith(base + 'assets/')),
    true,
  )
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  const state = await page.evaluate(async (prefix) => {
    const keys = await caches.keys()
    const cache = await caches.open(keys.find((key) => key.startsWith(prefix)))
    const files = await Promise.all(
      (await cache.keys()).map(async (req) => {
        const res = await cache.match(req)
        return [new URL(req.url).pathname, res.status, res.headers.get('content-type')]
      }),
    )
    return { keys, files, isolated: crossOriginIsolated, scope: (await navigator.serviceWorker.ready).scope }
  }, prefix)
  assert.equal(state.scope, url)
  assert.equal(state.isolated, false)
  assert(!state.keys.includes(old) && sibling.every((name) => state.keys.includes(name)))
  assert.deepEqual(state.files.map(([path]) => path).sort(), expected.sort())
  for (const [path, status, mime] of state.files) {
    assert.equal(status, 200)
    assert.equal(mime, types[extname(path)] || 'text/html')
  }
  console.log('PASS', browser.version(), state.scope, state.files.length, 'cached, sibling caches retained')
  await checkImagePickers(page)
  await open()
  await click('添加文字水印')
  await field('水印文字').fill('测试 影栈')
  await ready()
  await field('字体').selectOption('serif')
  await field('排列').selectOption('stagger')
  await ready()
  for (const fmt of ['png', 'jpeg', 'webp', 'avif', 'bmp']) await save(fmt)
  console.log('PASS both local fonts, PNG canvas equality, JPEG/WebP/AVIF/BMP downloads')
  await click('删除节点')
  await ready()
  await click('添加RMBG-2.0')
  await page
    .locator('.bad')
    .filter({ hasText: /model_fp16\.onnx|WebGPU/ })
    .waitFor()
  await click('删除节点')
  await ready()
  await click('模型管理')
  await field('下载 SAM 2.1 Tiny FP16').waitFor()
  const bria = page.locator('[data-model=bria]')
  assert.match(await bria.innerText(), /CC BY-NC 4.0/)
  assert.match(await bria.innerText(), /BRIA AI RMBG-2.0/)
  assert.doesNotMatch(
    await page.locator('.model-manager').innerText(),
    /自动模式|下载来源|仅限非商业用途|分为 6 片|仅导入已获授权/,
  )
  await field('下载 RMBG-2.0 FP16').waitFor()
  for (const name of ['NOTICE.md', 'LICENSE.txt']) {
    const url = 'https://img-toolbox-cdn.terrace.ink/rmbg-6a88d6a6-fp16/' + name
    const link = bria.locator('details a[href="' + url + '"]')
    assert.equal(await link.count(), 1)
    assert(await link.isHidden())
  }
  for (const name of ['SAM 2.1 Tiny', 'RMBG-2.0'])
    assert.equal(await field(name + ' 精度').inputValue(), 'auto')
  await click('重新检查模型')
  await field('导入模型文件').setInputFiles({
    name: 'model_fp16.onnx',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('truncated'),
  })
  await page.locator('.model-notice[role=alert]').filter({ hasText: '长度校验失败' }).waitFor()
  assert.equal(await field('移除缓存 model_fp16.onnx').count(), 0)
  console.log('PASS SAM and BRIA opt-in only, license, auto precision and invalid import rejected')
  const names = [
    'vision_encoder.onnx',
    'vision_encoder.onnx_data',
    'prompt_encoder_mask_decoder.onnx',
    'prompt_encoder_mask_decoder.onnx_data',
    'model.onnx',
  ]
  await field('导入模型文件').setInputFiles(
    models
      ? names.map((name) => resolve(models, name))
      : { name: names[0], mimeType: 'application/octet-stream', buffer: Buffer.from('local import check') },
  )
  await field('移除缓存 ' + (models ? 'model.onnx' : names[0])).waitFor({ state: 'attached' })
  await click('关闭')
  await page.waitForTimeout(350)
  await context.setOffline(true)
  assert((await page.reload()).fromServiceWorker())
  await open()
  await click('模型管理')
  await field('移除缓存 ' + names[0]).waitFor({ state: 'attached' })
  await click('关闭')
  await click('添加文字水印')
  await ready()
  await save('png')
  console.log('PASS offline reload, local model persistence and watermarked PNG')
  if (models) {
    await click('删除节点')
    await ready()
    await click('添加SAM 2.1 Tiny')
    await ready()
    const area = await page.locator('.art').boundingBox()
    await page.mouse.click(area.x + area.width * 0.45, area.y + area.height * 0.5)
    for (const kind of ['SAM', 'BRIA']) {
      if (kind === 'BRIA') {
        await click('删除节点')
        await ready()
        await click('添加RMBG-2.0')
      }
      await page.waitForFunction(
        () =>
          document.querySelector('.bad') ||
          document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1, 1).data[3] < 16,
      )
      assert.deepEqual(await page.locator('.bad').allTextContents(), [])
      await ready()
      const alpha = await page.locator('canvas').evaluate((c) =>
        [
          [237, 253],
          [0, 0],
        ].map(([x, y]) => c.getContext('2d').getImageData(x, y, 1, 1).data[3]),
      )
      assert(alpha[0] > 230 && alpha[1] < 16)
      await page.locator('.node[data-state=ready] .node-status').filter({ hasText: '已缓存' }).waitFor()
      console.log('PASS offline', kind, 'alpha', alpha)
    }
  }
  await browser.close()
  for (const script of ['tests/preview-regression.mjs', 'tests/node-status.mjs']) {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, CHANNEL: channel || '', URL: url },
      stdio: 'inherit',
    })
    assert.equal((await once(child, 'exit'))[0], 0)
  }
  assert.deepEqual(errors, [])
  console.log('PASS no out-of-scope, external, model or upload requests')
} catch (error) {
  if (!page.isClosed()) console.error((await page.locator('body').innerText()).slice(-350))
  console.error(errors)
  throw error
} finally {
  await browser.close()
  server.close()
}
