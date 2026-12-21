import { build, createServer } from 'vite'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { existsSync, symlinkSync } from 'node:fs'
const root = resolve('scratch/gpu')
await build({
  root: resolve('tests/gpu'),
  worker: { format: 'es' },
  build: { outDir: root, emptyOutDir: false },
})
if (!existsSync(root + '/models')) symlinkSync(resolve('models'), root + '/models')
const server = await createServer({
  root,
  configFile: false,
  server: {
    port: 5191,
    headers: { 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Opener-Policy': 'same-origin' },
    fs: { allow: [root, resolve('models')] },
  },
})
await server.listen()
const browser = await chromium.launch({
  channel: process.env.CHANNEL || 'chrome',
  args: ['--enable-gpu', '--enable-unsafe-webgpu'],
})
try {
  const page = await browser.newPage()
  page.on('console', (m) => console.log(m.text().slice(0, 220)))
  await page.goto(server.resolvedUrls.local[0])
  await page.waitForFunction(() => document.body.textContent.startsWith('{'), null, { timeout: 120000 })
  const result = JSON.parse(await page.locator('body').textContent())
  console.log(result)
  assert(!result.error)
  assert(
    result.results.every(
      (r) => r.center > 230 && r.corner < 15 && r.foreground > 52000 && r.foreground < 64000,
    ),
  )
} finally {
  await browser.close()
  await server.close()
}
