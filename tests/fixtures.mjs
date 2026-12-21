import sharp from 'sharp'
import { mkdirSync, existsSync } from 'node:fs'
mkdirSync('scratch', { recursive: true })
mkdirSync('out', { recursive: true })
// Deterministic illustration generated locally for visual regression runs.
let seed = 192
function random() {
  seed = (seed * 16807) % 2147483647
  return seed / 2147483647
}
function ridge(y, amplitude, fill, phase) {
  const a = Array.from({ length: 301 }, (_, i) => {
    const x = 4 * i
    const z =
      Math.sin(0.005 * x + phase) * amplitude +
      Math.cos(0.018 * x + phase * 3) * amplitude * 0.25 +
      Math.cos(0.041 * x) * 6 +
      random() * 8
    return x + ',' + Math.round(y + z)
  })
  return '<polygon points="0,800 ' + a.join(' ') + ' 1200,800" fill="' + fill + '"/>'
}
const lines = Array.from({ length: 800 }, () => {
  const y = 465 + random() * 335
  const x = random() * 1200
  return (
    '<path d="M' +
    x +
    ' ' +
    y +
    'h' +
    (random() * (y - 417)) / 3 +
    '" stroke="' +
    (Math.abs(x - 800) < random() * (y - 350) ? '#ffe2a6' : '#a2e3ef') +
    '" stroke-width="' +
    random() * 3 +
    '" opacity="' +
    random() * 0.75 +
    '"/>'
  )
}).join('')
const birds = Array.from(
  { length: 8 },
  (_, i) =>
    '<path transform="translate(' +
    (420 + 38 * i) +
    ' ' +
    (120 + random() * 90) +
    ') scale(' +
    (0.3 + random() * 0.8) +
    ')" d="M-17 -5 Q-7 -6 0 0 Q8 -8 19 -8 Q7 -6 0 4 Q-8 -4 -17 -5" fill="#1c485e"/>',
).join('')
const svg = `<svg width="1200" height="800" xmlns="http://www.w3.org/2000/svg">
<defs>
<linearGradient id="sky" x2="0" y2="1"><stop stop-color="#70b4cc"/><stop offset=".36" stop-color="#ffe4bb"/><stop offset=".68" stop-color="#ff995e"/></linearGradient>
<linearGradient id="sea" x2="0" y2="1"><stop stop-color="#ffa271"/><stop offset=".25" stop-color="#78acb6"/><stop offset="1" stop-color="#104065"/></linearGradient>
</defs>
<rect width="1200" height="800" fill="url(#sky)"/>
<circle cx="809" cy="283" r="99" fill="#fff3be"/>
${birds}
${ridge(340, 43, '#d88c78', 0)}
${ridge(390, 53, '#9f7880', 3)}
${ridge(438, 48, '#496781', 4)}
<rect y="465" width="1200" height="335" fill="url(#sea)"/>${lines}
<path fill="#184359" d="M0 416l103 51 87 9 49 19 100 18 48 12H0z"/>
<path fill="#123248" d="M0 565l128-16 82-30 44-6 69-23 58 17 55 37 87 13 38 25 105 28-180 42-198 11L0 754z"/>
<g transform="translate(320 507)">
<path d="M-30 0l14-206h32L31 0" fill="#ffead3"/>
<path d="M-30 0l14-206H-4L-7 0" fill="#858495"/>
<path d="M-20-142h40l4 55h-48z" fill="#e15c36"/>
<path d="M-20-142h15l-1 55h-18z" fill="#9a443f"/>
<path d="M-26-202h52v9h-52zM-24-232 0-252l24 20zM-6-44H6V0H-6z" fill="#172d41"/>
<path d="M-16-202v-30h32v30z" fill="#ffba49" stroke="#15334b" stroke-width="6"/>
<path d="M0-252v-19M0-202v-31M-26-201v-12h52v12" stroke="#172d41" fill="none" stroke-width="3"/>
</g>
<path d="M0 659l87-24 23-14 47 9 125 24 73 27 20 15 66 10 79 44 48 50H0z" fill="#0d253a"/>
</svg>`
if (!existsSync('scratch/coast.png')) await sharp(Buffer.from(svg)).png().toFile('scratch/coast.png')
if (!existsSync('scratch/circle.png'))
  await sharp(
    Buffer.from(
      '<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" fill="white"/><circle cx="237" cy="253" r="136" fill="#c61904"/></svg>',
    ),
  )
    .png()
    .toFile('scratch/circle.png')
if (!existsSync('scratch/large.jpg'))
  await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#56b9df' } })
    .jpeg()
    .toFile('scratch/large.jpg')
if (!existsSync('scratch/over.jpg'))
  await sharp({ create: { width: 6000, height: 4100, channels: 3, background: '#56b9df' } })
    .jpeg()
    .toFile('scratch/over.jpg')
