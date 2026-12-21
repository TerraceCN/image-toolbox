import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { step, labels } from '../src/model.ts'
import { unzipSync } from 'fflate'
mkdirSync('scratch', { recursive: true })
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome' })
const page = await browser.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.setDefaultTimeout(5000)
try {
  await page.goto(process.env.URL || 'http://127.0.0.1:8791')
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const byLabel = (name) => page.getByLabel(name, { exact: true }).first()
  await click('工作流')
  const flow = {
    version: 1,
    name: '自建',
    nodes: Object.keys(labels).map((t) => step(t, { width: 1024, height: 1024, dpi: 96 })),
  }
  const upload = (data) =>
    byLabel('导入').setInputFiles({
      name: 'flow.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(data)),
    })
  await upload({ version: 2 })
  await page.locator('dialog .danger').waitFor()
  await upload(flow)
  await page.locator('.node').last().waitFor()
  assert.equal(await page.locator('.node').count(), 12)
  for (const v of Object.values(labels)) {
    await page.locator('.nodename').getByText(v, { exact: true }).click()
    await page.locator('.properties').waitFor()
    assert.equal(await page.locator('.inspector .title small').textContent(), v)
  }
  await page.locator('.nodename').getByText('水印').click()
  await byLabel('水印文字').fill('签名 {name}')
  await click('复制节点')
  await click('上移')
  await click('下移')
  await click('删除节点')
  await click('撤销')
  assert.equal(await page.locator('.node').count(), 13)
  await click('重做')
  assert.equal(await page.locator('.node').count(), 12)
  await click('工作流')
  await click('保存')
  await click('工作流')
  page.once('dialog', (d) => d.accept('另存副本'))
  await click('另存为')
  await click('工作流')
  await page.locator('.saved').first().waitFor()
  assert.equal(await page.locator('.saved').count(), 2)
  page.once('dialog', (d) => d.accept())
  await click('删除 另存副本')
  await page.getByLabel('删除 另存副本').waitFor({ state: 'hidden' })
  await click('清空节点')
  await click('工作流')
  await click('加载 自建')
  await page.waitForTimeout(350)
  await page.reload()
  await page.locator('.node').first().waitFor()
  assert.equal(await page.locator('.node').count(), 12)
  await page.locator('.nodename').getByText('水印').click()
  assert.equal(await byLabel('水印文字').inputValue(), '签名 {name}')
  await byLabel('导入字体').setInputFiles('src/fonts/NotoSansSC.ttf')
  await page.getByText('NotoSansSC.ttf').waitFor()
  await click('工作流')
  const dl = page.waitForEvent('download')
  await click('导出资源包')
  await (await dl).saveAs('scratch/test-font.zip')
  const data = unzipSync(readFileSync('scratch/test-font.zip'))
  const resource = Object.keys(data).find((k) => k.startsWith('assets/'))
  assert(data[resource].length > 1000)
  await click('清空节点')
  await click('工作流')
  await byLabel('导入').setInputFiles('scratch/test-font.zip')
  await page.locator('.node').first().waitFor()
  await page.locator('.nodename').getByText('水印').click()
  await page.getByText('NotoSansSC.ttf').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  const check = async () =>
    page.evaluate(() =>
      [...document.querySelectorAll('main,aside,.properties,.inspector,.list,.actions')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
    )
  for (const v of Object.values(labels)) {
    await page.locator('.nodename').getByText(v, { exact: true }).click()
    const overflow = await check()
    if (overflow.length) console.log('overflow', v, overflow)
  }
  assert.deepEqual(errors, [])
  console.log(
    'PASS · 12 property panels, version rejection, insert, reorder, undo/redo, save-as, delete, restore, custom font ZIP roundtrip',
  )
} catch (e) {
  await page.screenshot({ path: 'scratch/wf-failure.png' })
  console.log(errors)
  throw e
} finally {
  await browser.close()
}
