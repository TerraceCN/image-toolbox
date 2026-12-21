import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import sharp from 'sharp'
import assert from 'node:assert/strict'

const host = process.env.URL || 'http://127.0.0.1:8791',
  label = process.argv[2] || 'repeat'
const size = [4096, 3072],
  src = 'scratch/preview-large.png'
await sharp('out/preview/rmbg-mug.png')
  .resize(...size, { fit: 'fill' })
  .png()
  .toFile(src)
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu', '--enable-unsafe-webgpu'] })
const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } })
const session = await browser.newBrowserCDPSession()
const log = { host, date: new Date(), chrome: browser.version(), size, samples: [] }
const field = (name) => page.getByLabel(name, { exact: true }).first()
const ready = async () => {
  await page.waitForTimeout(200)
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.equal(await page.locator('.bad').count(), 0)
}
let phase = 'idle',
  timer
try {
  await page.goto(host)
  await page.evaluate(() => navigator.serviceWorker.ready)
  log.entry = await page.locator('script[src]').first().getAttribute('src')
  const { processInfo } = await session.send('SystemInfo.getProcessInfo')
  const ids = (type) => processInfo.filter((p) => p.type === type).map((p) => p.id)
  const render = ids('renderer'),
    gpu = ids('GPU')
  assert(render.length && gpu.length)
  const start = performance.now()
  const sample = () => {
    const rows = execFileSync('ps', ['-p', [...render, ...gpu].join(','), '-o', 'pid=,rss='], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .map((r) => r.trim().split(/\s+/).map(Number))
    const sum = (group) => rows.reduce((n, [pid, rss]) => n + (group.includes(pid) ? rss : 0), 0) / 1024
    log.samples.push({
      phase,
      t: Math.round(performance.now() - start),
      renderer: sum(render),
      gpu: sum(gpu),
    })
  }
  timer = setInterval(sample, 100)
  await page.waitForTimeout(500)
  phase = 'decode'
  await field('打开文件').setInputFiles(src)
  await page.locator('canvas').waitFor()
  await ready()
  phase = 'setup'
  await field('添加文字水印').click()
  await field('排列').selectOption('stagger')
  await field('字号').fill('38')
  await field('字号').press('Enter')
  await ready()
  for (let i = 0; i < 3; i++) {
    phase = 'edit' + i
    await field('角度 ° 滑块').evaluate(async (el, i) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (let k = 0; k < 48; k++) {
        await new Promise(requestAnimationFrame)
        set.call(el, String(k - 30 + i))
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, i)
    await ready()
  }
  phase = 'settled'
  await page.waitForTimeout(1000)
  phase = 'replace'
  await field('打开文件').setInputFiles('out/preview/rmbg-headphones.png')
  await page.waitForFunction(() => document.querySelector('canvas')?.width === 800)
  await ready()
  await page.waitForTimeout(1000)
  for (const key of ['renderer', 'gpu']) {
    const a = log.samples.map((s) => s[key])
    console.log(key, 'MiB initial/peak/post-replace', a[0], Math.max(...a), a.at(-1))
  }
  writeFileSync('out/preview/' + label + '-memory.json', JSON.stringify(log, null, 2))
} finally {
  clearInterval(timer)
  await browser.close()
}
