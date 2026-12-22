import { infer } from '../../src/ai'
self.onmessage = async () => {
  try {
    const a = await (navigator as any).gpu?.requestAdapter()
    const canvas = new OffscreenCanvas(512, 512),
      c = canvas.getContext('2d')!
    c.fillStyle = 'white'
    c.fillRect(0, 0, 512, 512)
    c.fillStyle = '#c61904'
    c.beginPath()
    c.arc(237, 253, 136, 0, Math.PI * 2)
    c.fill()
    const frame = c.getImageData(0, 0, 512, 512),
      results = []
    for (const p of [
      {
        points: [
          [220, 220, 1],
          [476, 480, 0],
        ],
      },
      { box: [95, 95, 378, 406], points: [] },
    ]) {
      const t = performance.now()
      const m = await infer('sam', frame, p, (s) => postMessage(s), () => {}, 'fp16')
      results.push({
        ms: Math.round(performance.now() - t),
        center: m.data[253 * 512 + 237],
        corner: m.data[0],
        foreground: m.data.reduce((a, b) => a + (b > 127 ? 1 : 0), 0),
      })
    }
    postMessage({ gpu: [a.info.vendor, a.info.architecture], results })
  } catch (e) {
    postMessage({ error: String(e) })
  }
}
