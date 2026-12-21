import './fixtures.mjs'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome' })
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
page.setDefaultTimeout(9000)
const tree = page.locator('nav')
const toggle = (label, root = tree) => root.getByRole('button', { name: label, exact: true })
const button = (label, root = page) => root.getByRole('button', { name: label, exact: true }).first()
const count = async (n) => assert.equal(await page.locator('.node').count(), n)
const shots = async (name) => page.screenshot({ path: 'out/' + name + '.png' })
try {
  await page.goto(process.env.URL || 'http://127.0.0.1:8791')
  const ai = toggle('AI 抠图'),
    cut = toggle('抠图与背景'),
    sam = toggle('添加SAM 2.1 Tiny')
  await ai.click()
  assert(!(await sam.count()))
  await cut.click()
  assert(!(await ai.count()))
  await cut.click()
  assert(!(await sam.count()))
  await ai.focus()
  await page.keyboard.press('ArrowRight')
  assert(await sam.isVisible())
  await page.keyboard.press('ArrowLeft')
  assert(!(await sam.count()))
  await page.keyboard.press('ArrowLeft')
  assert(await cut.evaluate((el) => el === document.activeElement))
  await ai.click()
  await count(0)
  await toggle('几何变换').click()
  await page.reload()
  await page.locator('nav .folder').first().waitFor()
  assert(!(await toggle('添加裁剪').count()))
  assert(await sam.isVisible())
  console.log('PASS · independent nested toggles, keyboard, persisted state; no steps added by folders')
  if (!process.env.UI_ONLY) {
    await page.getByLabel('打开文件').setInputFiles('scratch/coast.png')
    await page.locator('canvas').waitFor()
    await toggle('添加文字水印').click()
    await toggle('添加文字水印').click()
    await count(2)
    await button('在上方插入').click()
    assert(!(await button('裁剪', page.locator('dialog')).count()))
    await button('缩放尺寸', page.locator('dialog')).click()
    await count(3)
    await button('在下方插入').click()
    await button('图片水印', page.locator('dialog')).click()
    assert.equal(await page.getByLabel('类型', { exact: true }).inputValue(), 'image')
    await page.getByLabel('选择水印图').setInputFiles('scratch/circle.png')
    await page.waitForTimeout(400)
    assert.deepEqual(await page.locator('.nodename').allTextContents(), [
      '文字水印',
      '缩放尺寸',
      '图片水印',
      '文字水印',
    ])
    await toggle('几何变换').click()
    await page.locator('.node').nth(2).getByLabel('旁路').click()
    await page.locator('.node').last().dragTo(page.locator('.node').nth(1))
    assert.deepEqual(await page.locator('.nodename').allTextContents(), [
      '文字水印',
      '文字水印',
      '缩放尺寸',
      '图片水印',
    ])
    await page.getByLabel('水印文字').fill('东海 · 日落')
    await page.getByLabel('Y', { exact: true }).fill('650')
    await page.getByLabel('Y', { exact: true }).blur()
    await toggle('添加SAM 2.1 Tiny').click()
    await count(5)
    await page.waitForTimeout(350)
    const checkStack = async () => {
      const styles = await page
        .locator('.node')
        .evaluateAll((nodes) =>
          nodes.map((n) => ({
            state: n.className,
            line: getComputedStyle(n.querySelector('code'), '::after').content,
          })),
        )
      assert(styles.every((s) => s.line === 'none'))
      assert(
        styles.some((s) => s.state.includes('chosen')) &&
          styles.some((s) => s.state.includes('muted')) &&
          styles.some((s) => s.state.trim() === 'node'),
      )
    }
    await checkStack()
    await shots('folders')
    await page.setViewportSize({ width: 390, height: 844 })
    await checkStack()
    await shots('mobile-stack')
    console.log(
      'PASS · no connectors on normal, selected and bypassed steps after reorder at both viewport sizes',
    )
    await page.locator('.mobileTools').click()
    await shots('mobile-tools')
    await button('AI 抠图', page.locator('dialog')).click()
    await page.keyboard.press('Escape')
    await page.locator('.mobileTools').click()
    assert(!(await button('SAM 2.1 Tiny', page.locator('dialog')).count()))
    await button('手绘蒙版', page.locator('dialog')).click()
    await count(6)
    console.log('PASS · repeat add, insertion above and below, text vs image parameters, mobile drawer')
  }
} finally {
  await browser.close()
}
