import { appendFileSync, copyFileSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

for (const name of ['NotoSansSC', 'NotoSerifSC'])
  copyFileSync('src/fonts/' + name + '-OFL.txt', 'dist/assets/' + name + '-OFL.txt')

// Vite's client license report omits the module Worker and Rust dependencies.
for (const [title, path] of [
  ['ONNX Runtime Web / Common', 'src/ONNXRuntime-LICENSE.txt'],
  [
    'Apache-2.0: @jsquash/{avif,jpeg,png,webp}, ab_glyph, ab_glyph_rasterizer, adler2, miniz_oxide, owned_ttf_parser, ttf-parser, long, flatbuffers',
    'node_modules/@jsquash/png/LICENSE',
  ],
  ...['jpeg', 'webp', 'png'].map((fmt) => [
    fmt + ' codec',
    'node_modules/@jsquash/' + fmt + '/codec/LICENSE.codec.md',
  ]),
  ...['protobufjs', 'exifr', 'wasm-feature-detect', 'platform'].map((pkg) => [
    pkg,
    'node_modules/' + pkg + '/LICENSE',
  ]),
  ['piexifjs', 'node_modules/piexifjs/LICENSE.txt'],
]) {
  appendFileSync('dist/assets/licenses.txt', '\n## ' + title + '\n\n' + readFileSync(path, 'utf8') + '\n')
}

const html = readFileSync('dist/index.html', 'utf8')
const base = html.match(/src="(\/(?:image-toolbox\/)?)assets\/index-/)?.[1]
assert(base === '/' || base === '/image-toolbox/', 'Unexpected build base')
const list = [base, base + 'index.html']
const hash = createHash('sha256').update(html)
assert.deepEqual(readdirSync('dist').sort(), ['assets', 'index.html'])
for (const file of readdirSync('dist/assets', { withFileTypes: true }).sort((a, b) =>
  a.name < b.name ? -1 : 1,
)) {
  const name = file.name
  assert(file.isFile() && /^[\w.-]+\.(js|css|wasm|ttf|txt)$/.test(name), 'Unexpected asset: ' + name)
  const path = 'dist/assets/' + name
  let bytes = readFileSync(path)
  if (name.startsWith('squoosh_png_bg-') && name.endsWith('.wasm')) {
    // The upstream PNG codec embeds its builder's home in Rust panic messages.
    // Use an equal byte count so all WASM data offsets remain unchanged.
    bytes = Buffer.from(
      bytes
        .toString('latin1')
        .replace(/\/Users\/[^/]+(?=\/\.cargo\/)/g, (home) => '/build/'.padEnd(home.length, '_')),
      'latin1',
    )
    assert(WebAssembly.validate(bytes))
    writeFileSync(path, bytes)
  }
  assert(!bytes.includes('/Users/') && !bytes.includes('/var/folders/'), 'Local path: ' + name)
  assert(!bytes.includes('sourceMappingURL='), 'Source map: ' + name)
  hash.update(name).update(bytes)
  list.push(base + 'assets/' + name)
}
const version = hash.digest('hex').slice(0, 14)
// Keep the historic Caddy cache name. Pages always owns a path-specific namespace.
const prefix =
  base === '/' && !process.argv.includes('--pages')
    ? 'yingzhan-'
    : 'yingzhan-' + encodeURIComponent(base) + '-'
writeFileSync(
  'dist/sw.js',
  `
const prefix = ${JSON.stringify(prefix)}
const cache = ${JSON.stringify(prefix + version)}
const files = new Set(${JSON.stringify(list)})
self.addEventListener('install', event => event.waitUntil((async () => {
  if (self.registration.scope !== new URL(${JSON.stringify(base)}, location.origin).href)
    throw new Error('Unexpected service worker scope')
  const store = await caches.open(cache)
  await store.addAll([...files].map(path => new Request(path, { cache: 'reload' })))
  await self.skipWaiting()
})()))
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key !== cache && key.startsWith(prefix) && /^[a-f0-9]{14}$/.test(key.slice(prefix.length)))
      await caches.delete(key)
  }
  await self.clients.claim()
})()))
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method === 'GET' && url.origin === location.origin && files.has(url.pathname))
    event.respondWith(caches.open(cache).then(async store => await store.match(url.pathname) || fetch(event.request)))
})
`,
)
console.log('Offline assets:', list.length, 'cache:', prefix + version)
