import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, crc32 } from 'node:zlib'
import { chromium } from 'playwright'
import sharp from 'sharp'
import piexif from 'piexifjs'

const host = process.env.URL || 'http://127.0.0.1:8791'
const hash = (b) => createHash('sha256').update(b).digest('hex')
mkdirSync('out', { recursive: true })
const width = 900,
  height = 600
// Keep nonzero RGB under alpha 0. A canvas round-trip would erase those bytes.
const raw = Buffer.alloc(width * height * 4)
const alphaCounts = [0, 0, 0]
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4
    const r = Math.hypot(x - 450, y - 300)
    const wave = Math.sin(x / 60 + y / 80) * 50 + Math.cos(y / 44) * 30
    raw[i] = 135 + 80 * Math.sin(r / 51) + 0.45 * wave
    raw[i + 1] = 146 + wave
    raw[i + 2] = 162 + 60 * Math.sin(x / 130 - y / 110)
    raw[i + 3] = r > 289 ? 0 : r < 197 ? 255 : Math.round((289 - r) * 2.75)
    alphaCounts[raw[i + 3] === 0 ? 0 : raw[i + 3] === 255 ? 2 : 1]++
  }
}
assert(alphaCounts.every(Boolean))
const source = await sharp(raw, { raw: { width, height, channels: 4 } })
  .withMetadata({ density: 300 })
  .withExif({ IFD0: { Artist: 'PNG Studio' } })
  .png()
  .toBuffer()
writeFileSync('out/png-source.png', source)
console.log({ width, height, alphaCounts, rgbaSha256: hash(raw) })

// Decode pixels with libvips. Validate physical chunks as well as EXIF values,
// since missing pHYs can be obscured by a decoder's default resolution.
async function verify(name, bytes, metadata, icc) {
  const { data, info } = await sharp(bytes, { ignoreIcc: true }).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, info.channels], [width, height, 4])
  assert(data.equals(raw), name + ' RGBA mismatch')
  const chunks = new Map()
  for (let off = 8; off < bytes.length;) {
    const n = bytes.readUInt32BE(off)
    const type = bytes.toString('ascii', off + 4, off + 8)
    assert.equal(crc32(bytes.subarray(off + 4, off + 8 + n)), bytes.readUInt32BE(off + 8 + n), type + ' CRC')
    if (['iCCP', 'eXIf', 'pHYs'].includes(type)) {
      assert(!chunks.has(type), 'duplicate ' + type)
      chunks.set(type, bytes.subarray(off + 8, off + 8 + n))
    }
    off += 12 + n
  }
  assert.equal(chunks.has('eXIf'), metadata, name + ' eXIf')
  assert.equal(chunks.has('pHYs'), metadata, name + ' pHYs')
  assert.equal(chunks.has('iCCP'), icc, name + ' iCCP')
  const record = { name, bytes: bytes.length, rgbaDiff: 0, chunks: [...chunks.keys()] }
  if (metadata) {
    const exif = piexif.load('Exif\0\0' + chunks.get('eXIf').toString('binary'))
    const tags = exif['0th']
    record.artist = tags[315]
    assert.equal(record.artist, 'PNG Studio')
    assert.equal(tags[296], 2)
    record.dpi = [282, 283].map((key) => tags[key][0] / tags[key][1])
    assert.deepEqual(record.dpi, [300, 300])
    assert.deepEqual([exif.Exif[40962], exif.Exif[40963]], [width, height])
    const phys = chunks.get('pHYs')
    record.ppm = [phys.readUInt32BE(0), phys.readUInt32BE(4)]
    assert.equal(phys[8], 1)
    assert.deepEqual(record.ppm, [11811, 11811])
  }
  if (icc) {
    const chunk = chunks.get('iCCP')
    const separator = chunk.indexOf(0)
    assert(separator > 0 && chunk[separator + 1] === 0)
    const profile = inflateSync(chunk.subarray(separator + 2))
    assert(profile.length > 0)
    record.iccSha256 = hash(profile)
    if (name !== 'source') assert(profile.equals(sourceProfile))
    console.log(JSON.stringify(record))
    return profile
  }
  console.log(JSON.stringify(record))
}
const sourceProfile = await verify('source', source, true, true)
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  const field = (name) => page.getByLabel(name, { exact: true }).first()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(host)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await page.reload()
  const workerEvent = page.waitForEvent('worker')
  await field('打开文件').setInputFiles('out/png-source.png')
  const worker = await workerEvent
  await page.locator('footer').getByText('预览就绪').waitFor()

  // Inspect the resources used by the running production worker, then compare
  // against the same build and the original binary without changing the worker.
  const core = await worker.evaluate(
    () => performance.getEntriesByType('resource').find((e) => e.name.includes('image_core-'))?.name,
  )
  const entry = await page.locator('script[src]').first().getAttribute('src')
  const manifest = readFileSync('dist/sw.js', 'utf8')
  const cache = manifest.match(/yingzhan-\w+/)[0]
  assert.deepEqual(
    await page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('yingzhan-'))),
    [cache],
  )
  console.log('Chrome', browser.version(), cache)
  for (const url of [entry, worker.url(), core]) {
    const path = new URL(url, host).pathname
    assert(manifest.includes(path))
    const cachedHash = await page.evaluate(async (path) => {
      const bytes = await (await caches.match(path)).arrayBuffer()
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (x) =>
        x.toString(16).padStart(2, '0'),
      ).join('')
    }, path)
    const file = readFileSync('dist' + path)
    assert.equal(cachedHash, hash(file))
    if (url === worker.url()) assert(file.includes('png_recompress'))
    if (url === core) assert(file.equals(readFileSync('wasm/image_core.wasm')))
    console.log('Chrome resource', path, file.length, cachedHash)
  }
  await field('导出图片').click()
  assert.equal(await field('格式').inputValue(), 'png')
  const level = field('压缩')
  assert.deepEqual(await Promise.all(['min', 'max'].map((k) => level.getAttribute(k))), ['0', '9'])
  assert.equal(await level.inputValue(), '6')
  const meta = field('保留 EXIF 和 DPI'),
    color = field('保留 ICC')
  assert((await meta.isChecked()) && (await color.isChecked()))
  async function save(name, value, keepMetadata = true, keepIcc = true) {
    if (value !== undefined) {
      await level.fill(String(value))
      await level.press('Enter')
    }
    await meta.setChecked(keepMetadata)
    await color.setChecked(keepIcc)
    await page.locator('.preview, dialog .danger').first().waitFor()
    assert.deepEqual(await page.locator('dialog .danger').allTextContents(), [])
    await page.locator('.preview').evaluate((img) => img.decode())
    if (name === 'default') await page.screenshot({ path: 'out/png-compression.png' })
    const event = page.waitForEvent('download')
    await field('下载图片').click()
    const bytes = readFileSync(await (await event).path())
    writeFileSync('out/png-' + name + '.png', bytes)
    await verify(name, bytes, keepMetadata, keepIcc)
    return bytes
  }
  const defaults = await save('default')
  const zero = await save('0', 0)
  const six = await save('6', 6)
  const nine = await save('9', 9)
  assert(defaults.equals(six))
  assert(!nine.equals(six), 'level 9 had no effect on this regression fixture')
  assert(zero.length > six.length && zero.length > nine.length)
  await save('icc-only', 6, false, true)
  await save('stripped', 6, false, false)
  await save('exif-only', 6, true, false)
  assert.deepEqual(errors, [])
  console.log('PASS · default = 6 byte-for-byte, 7 decoded PNGs, all RGBA bytes and metadata switches')
} finally {
  await browser.close()
}
