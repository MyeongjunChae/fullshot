const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const input = path.join(__dirname, '..', 'test-output', 'smoke.png')
if (!fs.existsSync(input)) {
  console.error('missing', input)
  process.exit(1)
}

const image = PNG.sync.read(fs.readFileSync(input))
console.log('size:', image.width, 'x', image.height)

function sample(x, y) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null
  const index = (image.width * y + x) * 4
  return Array.from(image.data.subarray(index, index + 4))
}

const points = [0.02, 0.1, 0.25, 0.4, 0.55, 0.7, 0.8, 0.9, 0.98]
for (const ratio of points) {
  const y = Math.round(image.height * ratio)
  console.log(`y=${y} (${Math.round(ratio * 100)}%) x=20:`, sample(20, y))
}

const targetWidth = 340
const scale = targetWidth / image.width
const width = targetWidth
const height = Math.max(1, Math.round(image.height * scale))
const small = new PNG({ width, height })
for (let y = 0; y < height; y += 1) {
  const sourceY = Math.min(image.height - 1, Math.floor(y / scale))
  for (let x = 0; x < width; x += 1) {
    const sourceX = Math.min(image.width - 1, Math.floor(x / scale))
    const sourceIndex = (image.width * sourceY + sourceX) * 4
    const targetIndex = (width * y + x) * 4
    image.data.copy(small.data, targetIndex, sourceIndex, sourceIndex + 3)
    small.data[targetIndex + 3] = 255
  }
}
const output = path.join(__dirname, '..', 'test-output', 'smoke-small.png')
fs.writeFileSync(output, PNG.sync.write(small))
console.log('preview:', output, width, 'x', height)
