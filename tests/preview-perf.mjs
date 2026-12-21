import { chromium } from 'playwright'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import sharp from 'sharp'
import assert from 'node:assert/strict'

const host = process.env.URL || 'http://127.0.0.1:8791',
  root = 'out/preview/',
  label = process.argv[2] || 'repeat'
const mug = root + 'rmbg-mug.png',
  phones = root + 'rmbg-headphones.png',
  big = 'scratch/preview-large.png'
await sharp(mug).resize(4096, 3072, { fit: 'fill' }).png().toFile(big)
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const args = ['--enable-gpu', '--enable-unsafe-webgpu'],
  viewport = { width: 1600, height: 1040 }
const browser = await chromium.launch({ channel: 'chrome', args })
const page = await browser.newPage({ viewport })
page.setDefaultTimeout(90000)
const log = {
  date: new Date(),
  host,
  viewport,
  args,
  chrome: browser.version(),
  cpu: os.cpus()[0].model,
  ram: os.totalmem(),
  os: os.version(),
  script: hash('tests/preview-perf.mjs'),
  images: [mug, phones, big].map((p) => [p, hash(p)]),
  runs: [],
  models: [],
  errors: [],
}
const save = () => writeFileSync(root + label + '.json', JSON.stringify(log, null, 2))
const field = (name) => page.getByLabel(name, { exact: true }).first()
const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
const open = (p) => field('打开文件').setInputFiles(p)
const ready = async () => {
  await page.waitForTimeout(180)
  await page.locator('footer').getByText('预览就绪').waitFor()
  assert.equal(await page.locator('.bad').count(), 0)
}
page.on('pageerror', (e) => log.errors.push(e.message))
page.on('request', (r) => {
  if (r.url().includes('/models/')) log.models.push(r.url())
})
page.on('worker', (w) =>
  w
    .evaluate(() => {
      self.count = 0
      const proto = GPUComputePassEncoder.prototype,
        dispatch = proto.dispatchWorkgroups
      proto.dispatchWorkgroups = function (...a) {
        self.count++
        return dispatch.apply(this, a)
      }
    })
    .catch(() => {}),
)
const gpu = () =>
  page
    .workers()
    .at(-1)
    .evaluate(() => self.count)
function instrument() {
  const map = new WeakMap(),
    jobs = new Map(),
    seen = new WeakSet()
  const now = () => performance.now(),
    ctx = CanvasRenderingContext2D.prototype
  const draw = ctx.drawImage,
    send = Worker.prototype.postMessage
  let run,
    last = 0,
    version = 0
  window.begin = (kind) => (window.trace = run = { kind, events: [], jobs: [], frames: [] })
  window.addEventListener(
    'change',
    (e) => {
      if (e.target.ariaLabel === '打开文件' && run) run.start = now()
    },
    true,
  )
  window.addEventListener(
    'pointermove',
    (e) => {
      if (!e.buttons || run?.kind !== 'drag') return
      const c = document.querySelector('canvas'),
        r = c.getBoundingClientRect()
      run.events.push({ t: now(), value: Math.round(((e.clientX - r.x) / r.width) * c.width) })
    },
    true,
  )
  window.addEventListener(
    'input',
    (e) => {
      if (run?.kind === 'input') run.events.push({ t: now(), value: +e.target.value })
    },
    true,
  )
  Worker.prototype.postMessage = function (m, ...a) {
    if (!seen.has(this)) {
      seen.add(this)
      this.addEventListener('message', ({ data: d }) => {
        const j = jobs.get(d.seq)
        if (!j) return
        if (d.status) j.steps.push([d.status, now()])
        if (d.bitmap) {
          map.set(d.bitmap, j)
          j.received = now()
          j.hits = d.hits
        }
      })
    }
    if (m.nodes && run) {
      const p = m.nodes.at(-1)?.p
      const j = { seq: m.seq, key: m.key, t: now(), steps: [], value: run.kind === 'drag' ? p?.x : p?.angle }
      j.event = run.events.findLastIndex(
        (e) => Math.abs(e.value - j.value) < (run.kind === 'drag' ? 2 : 0.01),
      )
      jobs.set(m.seq, j)
      run.jobs.push(j)
    }
    return send.call(this, m, ...a)
  }
  const probe = new OffscreenCanvas(160, 120).getContext('2d', { willReadFrequently: true })
  ctx.drawImage = function (img, ...a) {
    const start = now()
    draw.call(this, img, ...a)
    const done = now(),
      c = this.canvas
    if (!c.matches('main canvas')) return
    const v = ++version,
      job = map.get(img),
      active = run
    requestAnimationFrame(() => {
      if (v !== version || !c.isConnected || !c.checkVisibility() || !c.getBoundingClientRect().width) return
      const t = now()
      probe.clearRect(0, 0, 160, 120)
      probe.drawImage(c, 0, 0, 160, 120)
      const bytes = probe.getImageData(0, 0, 160, 120).data
      let checksum = 0,
        visible = 0
      for (let i = 0; i < bytes.length; i++) {
        checksum = (Math.imul(checksum, 31) + bytes[i]) | 0
        if (i % 4 === 3 && bytes[i] > 180) visible++
      }
      if (!visible || last === checksum) return
      last = checksum
      active?.frames.push({
        t,
        draw: done - start,
        check: now() - t,
        checksum,
        visible,
        width: c.width,
        height: c.height,
        corner: [...bytes.slice(0, 4)],
        seq: job?.seq,
        event: job?.event,
      })
    })
  }
}
const quant = (a, p) =>
  a.length ? +a.toSorted((x, y) => x - y)[Math.ceil(a.length * p) - 1].toFixed(2) : null
async function series(kind, mode, i) {
  const before = await gpu()
  await page.evaluate((k) => begin(k), kind)
  if (kind === 'drag') {
    const r = await page.locator('canvas').boundingBox()
    await page.mouse.move(r.x + 0.2 * r.width, r.y + 0.5 * r.height)
    await page.mouse.down()
    await page.mouse.move(r.x + (0.8 - 0.07 * i) * r.width, r.y + 0.5 * r.height, { steps: 48 })
    await page.mouse.up()
  } else {
    await field('角度 ° 滑块').evaluate(async (el, i) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (let k = 0; k < 48; k++) {
        await new Promise(requestAnimationFrame)
        set.call(el, String(k - 30 + i))
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, i)
  }
  await page.evaluate(() => (trace.release = performance.now()))
  await ready()
  const r = await page.evaluate(() => {
    const r = trace
    begin('idle')
    return r
  })
  r.mode = mode
  r.dispatches = (await gpu()) - before
  const events = r.events,
    frames = r.frames.filter((f) => f.event >= 0)
  const latency = frames.map((f) => f.t - events[f.event].t)
  r.summary = {
    events: events.length,
    jobs: r.jobs.length,
    completed: frames.length,
    dropped: events.length - frames.length,
    during: frames.filter((f) => f.t < events.at(-1).t).length,
    median: quant(latency, 0.5),
    p95: quant(latency, 0.95),
    settle: frames.at(-1)?.t - events.at(-1).t,
    dispatches: r.dispatches,
  }
  console.log(mode, kind, i, r.summary)
  log.runs.push(r)
  save()
  assert.equal(frames.at(-1)?.event, 47)
}
try {
  await page.addInitScript(instrument)
  await page.goto(host)
  log.entry = await page.locator('script[src]').first().getAttribute('src')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.waitForTimeout(350)
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open('keyval-store')
        r.onsuccess = () => {
          const tx = r.result.transaction('keyval', 'readwrite')
          tx.objectStore('keyval').put(
            {
              version: 1,
              name: 'RMBG',
              nodes: [
                {
                  id: 'bg',
                  type: 'bria',
                  enabled: true,
                  name: 'RMBG-2.0',
                  collapsed: false,
                  p: { strokes: [], feather: 0, smooth: 0, expand: 0, invert: false },
                },
              ],
            },
            'draft',
          )
          tx.oncomplete = () => resolve(true)
          tx.onerror = reject
        }
      }),
  )
  await page.reload()
  await page.locator('.nodename').waitFor()
  for (const [i, p] of [mug, phones, mug].entries()) {
    await page.evaluate(() => begin('open'))
    await open(p)
    await page.waitForFunction(() => trace.frames.some((f) => f.corner[3] === 0))
    await ready()
    const r = await page.evaluate(() => {
      const r = trace
      begin('idle')
      return r
    })
    const first = r.frames[0],
      final = r.frames.at(-1)
    r.image = p
    r.cache = i ? 'warm IDB' : 'cold IDB'
    r.summary = { first: first.t - r.start, result: final.t - r.start, dispatches: await gpu() }
    console.log(r.cache, p, r.summary)
    log.runs.push(r)
    save()
    assert.equal(first.width, i === 1 ? 800 : 900)
    assert(first.visible > 600 && final.corner[3] === 0 && r.summary.dispatches > 0)
    if (i === 0) await page.screenshot({ path: root + label + '-rmbg.png' })
  }
  await click('添加文字水印')
  await ready()
  for (let i = 0; i < 3; i++) await series('drag', 'RMBG+single', i)
  await field('排列').selectOption('tile')
  await ready()
  for (let i = 0; i < 3; i++) await series('input', 'RMBG+tile', i)
  await page.screenshot({ path: root + label + '-tile.png' })
  await page.locator('.nodename').first().click()
  await click('删除节点')
  await field('排列').selectOption('stagger')
  await ready()
  await open(big)
  await page.waitForFunction(() => document.querySelector('canvas')?.width === 4096)
  await ready()
  for (let i = 0; i < 3; i++) await series('input', 'large+stagger', i)
  await page.screenshot({ path: root + label + '-large.png' })
  assert.deepEqual(log.errors, [])
} finally {
  save()
  await browser.close()
}
