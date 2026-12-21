import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const results = process.argv
  .slice(2)
  .map((label) => JSON.parse(readFileSync('out/preview/' + label + '.json')))
function pair(values) {
  if (!values.length) return ['—', '—']
  const sorted = values.toSorted((a, b) => a - b)
  return [0.5, 0.95].map((p) => +sorted[Math.ceil(p * values.length) - 1]?.toFixed(2))
}
for (const log of results) {
  for (const key of ['script', 'images', 'cpu', 'ram', 'os', 'chrome', 'viewport', 'args'])
    assert.deepEqual(log[key], results[0][key], key)
  console.log(log.entry)
  assert.deepEqual(log.errors, [])
  assert.equal(log.runs.length, 12)
  for (const mode of new Set(log.runs.map((r) => r.mode))) {
    const rows = log.runs.filter((r) => r.mode === mode)
    assert.equal(rows.length, 3)
    if (!mode) {
      for (const [i, row] of rows.entries()) {
        const last = row.frames.at(-1)
        const first = row.frames[0]
        assert.equal(row.image, results[0].runs[i].image)
        assert.deepEqual([first.width, first.height], i === 1 ? [800, 800] : [900, 700])
        if (row.frames.length > 1) {
          const expected = i === 1 ? [252, 225, 164, 255] : [246, 241, 221, 255]
          assert(first.corner.every((v, k) => Math.abs(v - expected[k]) <= 1))
          assert(first.visible === 160 * 120)
        }
        assert(last.visible > 600 && last.corner[3] === 0)
        assert.equal(last.checksum, results[0].runs[i].frames.at(-1).checksum, 'RMBG result sample mismatch')
        assert.equal(
          row.jobs.flatMap((j) => j.steps).filter(([s]) => s.includes('BRIA RMBG-2.0 正在生成蒙版')).length,
          1,
        )
      }
      console.table(
        rows.map((r) => ({
          image: r.image,
          cache: r.cache,
          ...r.summary,
          checksum: r.frames.at(-1).checksum,
        })),
      )
      continue
    }
    const frames = rows.flatMap((r) =>
      r.frames
        .filter((f) => f.event >= 0)
        .map((f) => {
          const j = r.jobs.find((j) => j.seq === f.seq),
            t = r.events[f.event].t
          return {
            phase: f.t < r.events.at(-1).t ? 'during' : 'post',
            latency: f.t - t,
            schedule: j.t - t,
            worker: j.received - j.t,
            display: f.t - j.received,
            draw: f.draw,
            probe: f.check,
          }
        }),
    )
    console.log(mode)
    console.table(rows.map((r) => r.summary))
    for (const [i, r] of rows.entries()) {
      assert.equal(r.events.length, 48)
      assert.equal(r.dispatches, 0)
      assert.equal(new Set(r.frames.map((f) => f.event)).size, r.frames.length)
      if (mode.startsWith('RMBG')) assert(r.jobs.every((j) => j.hits === 1))
      assert(!r.jobs.some((j) => j.steps.some(([s]) => s.includes('正在解码') || s.includes('正在生成蒙版'))))
      assert.equal(r.frames.at(-1).event, r.events.length - 1)
      const reference = results[0].runs.filter((row) => row.mode === mode)[i]
      assert.equal(r.frames.at(-1).checksum, reference.frames.at(-1).checksum, 'settled pixel sample differs')
    }
    const timing = {}
    for (const p of ['during', 'post', 'all']) {
      const samples = frames.filter((f) => p === 'all' || f.phase === p)
      timing[p] = {
        n: samples.length,
        ...Object.fromEntries(
          Object.keys(frames[0])
            .filter((k) => k !== 'phase')
            .map((k) => [k, pair(samples.map((f) => f[k])).join('/')]),
        ),
      }
    }
    console.table(timing)
    console.log('settle ms', pair(rows.map((r) => r.summary.settle)))
  }
}
