import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { briaParts, fp16 } from '../src/modelCatalog.ts'

const base = 'https://img-toolbox-cdn.terrace.ink/rmbg-6a88d6a6-fp16/'
const name = 'model_fp16.onnx'
const source = 'models/' + name
const names = Array.from({ length: 6 }, (_, i) => name + '.part0' + (i + 1))
const size = 90 * 1024 * 1024

// Serve original bytes from disk, with no dependency on the publishing directory.
// The browser has a closed proxy and guardLoopback installed before this route.
export async function setupMirror(context, host) {
  assert.equal((await stat(source)).size, 513576499)
  assert.deepEqual(
    briaParts.map((p) => p.name),
    names,
  )
  assert.deepEqual(
    briaParts.map((p) => p.size),
    [size, size, size, size, size, 41717299],
  )
  const mirror = { base, calls: [], fault: 'unexpected' }
  await context.route(host + '/models/**', (r) => r.fulfill({ status: 404 }))
  await context.route(base + '**', async (route) => {
    const req = route.request()
    const part = req.url().slice(base.length)
    const index = names.indexOf(part)
    const fault = mirror.fault
    mirror.calls.push(index + 1)
    console.log('Local mirror', fault, part)
    if (
      index < 0 ||
      req.method() !== 'GET' ||
      req.headers().cookie ||
      req.headers().referer ||
      fault === 'unexpected'
    ) {
      mirror.unexpected = true
      return route.abort()
    }
    const headers = { 'access-control-allow-origin': host, 'content-type': 'application/octet-stream' }
    if (fault === 'cancel') {
      await new Promise((resolve) => {
        mirror.release = resolve
      })
      return route.abort().catch(() => {})
    }
    if (fault === 'short') return route.fulfill({ headers, body: Buffer.from('truncated') })
    if (fault === 'last' && index === 5) return route.fulfill({ headers, status: 503 })
    // A 90 MiB base64 response can exceed the browser automation message limit.
    // Send only the slice descriptor over CDP, then stream the real File in Chrome.
    await route.fulfill({
      headers,
      body: JSON.stringify({ index, corrupt: fault === 'hash' && index === 1 }),
    })
  })
  return mirror
}

async function cachedModel(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('keyval-store')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    const get = (r) =>
      new Promise((res, rej) => {
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
    try {
      const store = db.transaction('keyval').objectStore('keyval')
      const [keys, blob] = await Promise.all([
        get(store.getAllKeys()),
        get(store.get('model:model_fp16.onnx')),
      ])
      const models = keys.filter((key) => String(key).startsWith('model:'))
      if (!blob) return { models }
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      return {
        models,
        size: blob.size,
        hash: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''),
      }
    } finally {
      db.close()
    }
  })
}

export async function exerciseDownload(page, mirror, dir) {
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const card = page.locator('[data-model=bria]')
  const notice = (text) => card.locator('.model-notice').filter({ hasText: text }).waitFor({ timeout: 90000 })
  const shot = async (name) => {
    await page.mouse.move(0, 0)
    await page.screenshot({ path: dir + name + '.png' })
  }
  const state = (text) => page.locator('.node-status').filter({ hasText: text }).waitFor({ timeout: 10000 })
  const download = '下载 RMBG-2.0 FP16',
    retry = '重试下载 RMBG-2.0 FP16'
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.hidden = true
    input.type = 'file'
    input.id = 'local-mirror-source'
    document.body.append(input)
  })
  const sourceInput = page.locator('#local-mirror-source')
  await sourceInput.setInputFiles(source)
  await sourceInput.evaluate(
    (input, { base, size }) => {
      const file = input.files[0]
      input.remove()
      const fetch = window.fetch
      window.fetch = async (url, options) => {
        const response = await fetch(url, options)
        if (!String(url).startsWith(base) || response.status !== 200) return response
        const text = await response.text()
        if (text === 'truncated')
          return new Response(text, { headers: { 'content-length': String(text.length) } })
        const { index, corrupt } = JSON.parse(text)
        const slice = file.slice(index * size, (index + 1) * size)
        const bytes = corrupt
          ? new Blob([
              new Uint8Array([new Uint8Array(await slice.slice(0, 1).arrayBuffer())[0] ^ 1]),
              slice.slice(1),
            ])
          : slice
        return new Response(bytes.stream(), {
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.size) },
        })
      }
    },
    { base, size },
  )
  await click('工作流')
  await page.getByLabel('导入', { exact: true }).setInputFiles({
    name: 'model-check.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        name: '',
        version: 1,
        nodes: [{ type: 'bria', name: 'RMBG-2.0', p: {}, enabled: true }],
      }),
    ),
  })
  await state('模型未下载或未导入')
  await click('模型管理')
  await click('重新检查模型')
  await card.locator('summary').filter({ hasText: '模型未下载或未导入' }).waitFor()
  const terms = await card.innerText()
  for (const text of ['BRIA AI RMBG-2.0', 'briaai/RMBG-2.0', '6a88d6a6', 'CC BY-NC 4.0', '489.8 MiB'])
    assert(terms.includes(text), text)
  for (const href of [
    base + 'NOTICE.md',
    base + 'LICENSE.txt',
    'https://creativecommons.org/licenses/by-nc/4.0/',
    'https://huggingface.co/briaai/RMBG-2.0',
  ])
    assert.equal(await card.locator('a[href="' + href + '"]').count(), 1)
  for (const [name, width, height] of [
    ['manager', 1440, 920],
    ['mobile', 390, 844],
  ]) {
    await page.setViewportSize({ width, height })
    const dialog = page.locator('dialog')
    const details = card.locator('summary')
    const legal = card.getByRole('link', { name: '许可全文' })
    const layout = async () =>
      dialog.evaluate((el) => [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight])
    await card.getByRole('link', { name: 'CC BY-NC 4.0' }).waitFor()
    assert(await legal.isHidden())
    const closed = await layout()
    assert.equal(closed[0], closed[1])
    assert.equal(closed[2], closed[3])
    await shot(name)
    await details.click()
    await legal.waitFor()
    await card.getByRole('link', { name: '署名与说明' }).waitFor()
    const opened = await layout()
    assert.equal(opened[0], opened[1])
    await shot(name + '-files')
    await details.click()
    assert(await legal.isHidden())
    console.log('PASS compact dialog', name, closed, opened)
  }
  assert.deepEqual(mirror.calls, [])
  console.log('PASS zero mirror traffic before click, license, attribution, links and mobile')
  mirror.fault = 'cancel'
  const request = page.waitForRequest(base + names[0])
  await click(download)
  await request
  await click('取消下载')
  await notice('已取消')
  mirror.release()
  assert.deepEqual(await cachedModel(page), { models: [] })
  mirror.fault = 'short'
  await click(download)
  await notice('长度校验失败')
  await state('模型校验失败')
  await shot('mobile-error')
  await page.setViewportSize({ width: 1440, height: 920 })
  mirror.fault = 'hash'
  await click(retry)
  await page.waitForFunction(() => document.querySelector('[data-model=bria] progress')?.value > 0)
  await shot('progress')
  await notice('SHA-256 校验失败')
  await notice('已校验 1/6')
  await shot('corrupt')
  assert.deepEqual(await cachedModel(page), { models: [] })
  console.log('PASS cancel, short response and corrupt second part leave no model keys')
  mirror.fault = 'last'
  await click(retry)
  await notice('HTTP 503')
  await state('下载失败')
  await notice('已校验 5/6')
  await shot('unavailable')
  assert.deepEqual(await cachedModel(page), { models: [] })
  mirror.fault = 'ok'
  await click(retry)
  await notice('模型缓存已更新')
  await state('FP16 · 已缓存')
  assert.deepEqual(mirror.calls, [1, 1, 1, 2, 2, 3, 4, 5, 6, 6])
  const expected = { models: ['model:' + name], ...fp16[name] }
  assert.deepEqual(await cachedModel(page), expected)
  await shot('success')
  console.log('PASS in-order retry from first unverified part, one exact IDB blob', expected)
  mirror.fault = 'short'
  await click(download)
  await notice('长度校验失败')
  await state('FP16 · 已缓存')
  assert.deepEqual(await cachedModel(page), expected)
  // Simulate a mismatch only at the second (assembled file) verification step.
  await page.evaluate((length) => {
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    crypto.subtle.digest = async (algorithm, input) => {
      const result = await digest(algorithm, input)
      if (input.byteLength === length) {
        delete crypto.subtle.digest
        new Uint8Array(result)[0] ^= 1
      }
      return result
    }
  }, expected.size)
  mirror.fault = 'ok'
  await click(retry)
  await notice('model_fp16.onnx SHA-256 校验失败')
  assert.equal(await card.locator('.model-notice').getByText('已校验', { exact: false }).count(), 0)
  assert.deepEqual(await cachedModel(page), expected)
  await state('FP16 · 已缓存')
  console.log('PASS full-file digest mismatch drops partials and preserves old verified cache')
  // Queue a distinguishable replacement and simulate a synchronous quota failure.
  // A missing transaction abort would commit the marker over the working model.
  await page.evaluate((key) => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value, target) {
      if (target !== key) return put.apply(this, arguments)
      IDBObjectStore.prototype.put = put
      put.call(this, new Blob(['invalid replacement']), target)
      throw new DOMException('test', 'QuotaExceededError')
    }
  }, 'model:' + name)
  const prior = mirror.calls.length
  await click(retry)
  await notice('浏览器空间不足')
  await notice('已校验 6/6')
  assert.deepEqual(mirror.calls.slice(prior), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(await cachedModel(page), expected)
  await shot('quota')
  await click(retry)
  await notice('模型缓存已更新')
  assert.equal(mirror.calls.length, prior + 6)
  assert.deepEqual(await cachedModel(page), expected)
  console.log('PASS aborted quota transaction keeps old model, retry commits with no transfer')
  assert(!mirror.unexpected)
  mirror.fault = 'unexpected'
  mirror.finalCount = mirror.calls.length
  console.log(
    'PASS failed replacement preserves old verified model, all mirror requests mocked',
    mirror.calls,
  )
  await click('关闭')
  await click('删除节点')
}
