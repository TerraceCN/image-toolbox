// FP16/FP32 inference-layer test: builds a small module-Worker harness around
// src/ai.ts, serves it with native Caddy on an isolated loopback port together
// with the project's models/, and runs real WebGPU inference for both models,
// both precisions, precision switches, WebGPU error prompts and missing files.
// Never touches 8791 or Docker; requires the ten files in models/.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'
import { chromium } from 'playwright'

const port = Number(process.env.INFERENCE_PORT || 8957)
assert(port > 0 && port !== 8791, 'use an isolated loopback port, never 8791')
const base = `http://127.0.0.1:${port}`
const modelDir = resolve('models')
const modelFiles = {
  'model_fp16.onnx': 513576499,
  'model.onnx': 1024331469,
  'vision_encoder_fp16.onnx': 314925,
  'vision_encoder_fp16.onnx_data': 67005504,
  'prompt_encoder_mask_decoder_fp16.onnx': 229799,
  'prompt_encoder_mask_decoder_fp16.onnx_data': 10454016,
  'vision_encoder.onnx': 354238,
  'vision_encoder.onnx_data': 134084864,
  'prompt_encoder_mask_decoder.onnx': 213114,
  'prompt_encoder_mask_decoder.onnx_data': 20958208,
}
if (!Object.keys(modelFiles).every((name) => existsSync(modelDir + '/' + name))) {
  console.log('SKIP · inference-webgpu needs both FP16 and FP32 model files in models/')
  process.exit(0)
}

const dist = resolve('scratch/inference-harness')
mkdirSync(dist, { recursive: true })
await build({
  configFile: false,
  root: resolve('tests/ai-harness'),
  base: '/',
  logLevel: 'warn',
  worker: { format: 'es' },
  build: { outDir: dist, emptyOutDir: true, target: 'es2022' },
})
const caddyfile = resolve('scratch/inference-harness.caddyfile')
writeFileSync(
  caddyfile,
  `{
\tadmin off
\tpersist_config off
\tauto_https off
}
http://127.0.0.1:${port} {
\tbind 127.0.0.1
\theader {
\t\tCross-Origin-Opener-Policy same-origin
\t\tCross-Origin-Embedder-Policy require-corp
\t\tCross-Origin-Resource-Policy same-origin
\t\tCache-Control no-store
\t}
\thandle /models/* {
\t\turi strip_prefix /models
\t\troot * ${modelDir}
\t\tfile_server
\t}
\thandle {
\t\troot * ${dist}
\t\tfile_server
\t}
}
`,
)
const caddy = spawn('caddy', ['run', '--config', caddyfile, '--adapter', 'caddyfile'], {
  stdio: ['ignore', 'ignore', 'pipe'],
})
let caddyErr = ''
caddy.stderr.on('data', (chunk) => (caddyErr += chunk))
async function waitServer() {
  for (let i = 0; i < 100; i++) {
    if (caddy.exitCode !== null) throw Error('caddy exited early: ' + caddyErr.slice(-500))
    try {
      if ((await fetch(base + '/')).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw Error('caddy did not start: ' + caddyErr.slice(-500))
}

let browser
try {
  await waitServer()
  console.log('isolated Caddy', base, '(port', port + ', not 8791)')
  browser = await chromium.launch({
    channel: process.env.CHANNEL || 'chrome',
    headless: true,
    args: ['--enable-gpu', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
  })
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(240000)
  const errors = [],
    external = []
  context.on('request', (r) => {
    const url = r.url()
    if (url.startsWith('http') && !url.startsWith(base + '/')) external.push(url)
  })
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('[console]', m.text().slice(0, 260))
  })
  await page.goto(base + '/')
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 })
  const run = (message) => page.evaluate((m) => window.__run(m), message)
  const ok = (reply, label) => {
    assert(reply && reply.ok, label + ' failed: ' + (reply && reply.error))
    console.log(label, JSON.stringify(reply.result))
    return reply.result
  }
  const idbSizes = () =>
    page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('keyval-store')
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => reject(r.error)
      })
      const keys = await new Promise((resolve, reject) => {
        const r = db.transaction('keyval').objectStore('keyval').getAllKeys()
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => reject(r.error)
      })
      const sizes = {}
      for (const key of keys) {
        if (!String(key).startsWith('model:')) continue
        sizes[key] = await new Promise((resolve) => {
          const r = db.transaction('keyval').objectStore('keyval').get(key)
          r.onsuccess = () => resolve(r.result?.size)
          r.onerror = () => resolve(null)
        })
      }
      return sizes
    })

  // SAM 2.1 Tiny: FP16 default path, repeat, FP32 compatibility, switch back.
  const sam16a = ok(await run({ action: 'sam', precision: 'fp16' }), 'SAM fp16 points #1')
  assert.deepEqual([sam16a.width, sam16a.height], [512, 512])
  assert(sam16a.center > 230 && sam16a.corner < 15, 'SAM fp16 center/corner alpha')
  assert(sam16a.foreground > 52000 && sam16a.foreground < 64000, 'SAM fp16 foreground area')
  assert.deepEqual(sam16a.progress, ['SAM 2.1 Tiny 正在提取特征', 'SAM 2.1 Tiny 正在生成蒙版'])
  const sam16b = ok(await run({ action: 'sam', precision: 'fp16' }), 'SAM fp16 points #2')
  assert.equal(sam16b.digest, sam16a.digest, 'SAM fp16 repeat must reuse the same embeddings/mask')
  const sam32 = ok(await run({ action: 'sam', precision: 'fp32' }), 'SAM fp32 points')
  assert(sam32.center > 230 && sam32.corner < 15, 'SAM fp32 center/corner alpha')
  assert(sam32.foreground > 52000 && sam32.foreground < 64000, 'SAM fp32 foreground area')
  const sam16c = ok(await run({ action: 'sam', precision: 'fp16' }), 'SAM fp16 points #3 after fp32')
  assert.equal(sam16c.digest, sam16a.digest, 'SAM precision switch must re-encode and reproduce fp16 mask')
  const samBox = ok(await run({ action: 'sam', precision: 'fp16', prompt: 'box' }), 'SAM fp16 box')
  assert(samBox.center > 230 && samBox.corner < 15, 'SAM fp16 box prompt sanity')
  ok(await run({ action: 'releaseImage' }), 'releaseImage')
  const sam16d = ok(await run({ action: 'sam', precision: 'fp16' }), 'SAM fp16 after releaseImage')
  assert.equal(sam16d.digest, sam16a.digest, 'SAM fp16 after releaseImage must match')

  // BRIA RMBG-2.0: FP16 (patched official graph), repeat, FP32 compatibility, switch back.
  const bria16a = ok(await run({ action: 'bria', precision: 'fp16' }), 'BRIA fp16 #1')
  assert.deepEqual([bria16a.width, bria16a.height], [512, 512])
  assert(bria16a.center > 200 && bria16a.corner < 20, 'BRIA fp16 center/corner alpha')
  assert.deepEqual(bria16a.progress, ['BRIA RMBG-2.0 正在生成蒙版'])
  const bria16b = ok(await run({ action: 'bria', precision: 'fp16' }), 'BRIA fp16 #2')
  assert.equal(bria16b.digest, bria16a.digest, 'BRIA fp16 repeat must match')
  const bria32 = ok(await run({ action: 'bria', precision: 'fp32' }), 'BRIA fp32')
  assert(bria32.center > 200 && bria32.corner < 20, 'BRIA fp32 center/corner alpha')
  const bria16c = ok(await run({ action: 'bria', precision: 'fp16' }), 'BRIA fp16 #3 after fp32')
  assert.equal(bria16c.digest, bria16a.digest, 'BRIA precision switch must reload and reproduce fp16 mask')

  // Both precisions were read from /models and cached under their own names.
  const cached = await idbSizes()
  console.log('IndexedDB cached model sizes', JSON.stringify(cached))
  for (const [name, size] of Object.entries(modelFiles)) assert.equal(cached['model:' + name], size, 'cached ' + name)

  // Invalid precision is rejected with a clear message.
  const invalid = await run({ action: 'sam', precision: 'int8' })
  assert(!invalid.ok && invalid.error.includes('不支持的模型精度'), 'invalid precision: ' + invalid.error)

  // WebGPU unsupported prompts are explicit, and the original state is restored.
  const missing = ok(await run({ action: 'webgpu', mode: 'missing' }), 'WebGPU missing prompt')
  assert.equal(missing.message, '当前浏览器不支持 WebGPU。请使用支持 WebGPU 的浏览器并开启硬件加速。')
  const noAdapter = ok(await run({ action: 'webgpu', mode: 'no-adapter' }), 'WebGPU no-adapter prompt')
  assert.equal(noAdapter.message, '未检测到 WebGPU 适配器。请开启硬件加速并使用支持 WebGPU 的浏览器。')
  const thrown = ok(await run({ action: 'webgpu', mode: 'throws' }), 'WebGPU requestAdapter throws prompt')
  assert.equal(thrown.message, '请求 WebGPU 适配器失败：模拟适配器失败')
  const sam16e = ok(await run({ action: 'sam', precision: 'fp16' }), 'SAM fp16 after WebGPU mocks')
  assert.equal(sam16e.digest, sam16a.digest, 'sessions must be intact after WebGPU prompt checks')

  // Missing / unreachable FP16 weights surface the existing messages.
  const context2 = await browser.newContext()
  const page2 = await context2.newPage()
  page2.setDefaultTimeout(60000)
  await page2.route('**/models/model_fp16.onnx', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: '' }))
  await page2.goto(base + '/')
  await page2.waitForFunction(() => window.__ready === true, null, { timeout: 60000 })
  const miss = await page2.evaluate((m) => window.__run(m), { action: 'bria', precision: 'fp16' })
  assert(!miss.ok && miss.error.includes('缺少 model_fp16.onnx'), 'missing file message: ' + miss.error)
  console.log('missing-file message', JSON.stringify(miss.error))
  await page2.unroute('**/models/model_fp16.onnx')
  await page2.route('**/models/model_fp16.onnx', (route) => route.abort())
  const offline = await page2.evaluate((m) => window.__run(m), { action: 'bria', precision: 'fp16' })
  assert(!offline.ok && offline.error.includes('读取模型失败'), 'unreachable file message: ' + offline.error)
  console.log('unreachable-file message', JSON.stringify(offline.error))
  await context2.close()

  assert.deepEqual(external, [], 'no external network requests')
  assert.deepEqual(errors, [], 'no page errors')
  console.log(
    'PASS · SAM/RMBG FP16 + FP32 WebGPU inference, precision switch isolation, cache names, WebGPU prompts, missing files',
  )
} finally {
  await browser?.close().catch(() => {})
  caddy.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 300))
  if (caddy.exitCode === null) caddy.kill('SIGKILL')
}
