const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const dir = path.join(__dirname, '..', 'test-output')
if (!fs.existsSync(dir)) {
  console.error('missing', dir)
  process.exit(1)
}

const files = fs
  .readdirSync(dir)
  .filter((name) => /^capture(-\d+)?\.(png|jpg)$/.test(name))
  .sort((a, b) => {
    const na = Number((a.match(/-(\d+)\./) || [0, 0])[1])
    const nb = Number((b.match(/-(\d+)\./) || [0, 0])[1])
    return na - nb
  })

if (files.length === 0) {
  console.error('no capture files in', dir)
  process.exit(1)
}

let totalHeight = 0
const rows = []
for (const name of files) {
  const file = path.join(dir, name)
  const bytes = fs.statSync(file).size
  if (name.endsWith('.png')) {
    const header = Buffer.alloc(24)
    const fd = fs.openSync(file, 'r')
    fs.readSync(fd, header, 0, 24, 0)
    fs.closeSync(fd)
    const width = header.readUInt32BE(16)
    const height = header.readUInt32BE(20)
    totalHeight += height
    rows.push({ name, width, height, bytes })
  } else {
    rows.push({ name, width: '-', height: '-', bytes })
  }
}

console.log('parts:', files.length)
for (const row of rows) {
  console.log(` ${row.name}  ${row.width} x ${row.height}  ${(row.bytes / 1024 / 1024).toFixed(2)} MB`)
}
console.log('total height:', totalHeight)

// 첫 조각을 축소해 미리보기 생성
const first = path.join(dir, files[0])
if (first.endsWith('.png')) {
  const image = PNG.sync.read(fs.readFileSync(first))
  const targetWidth = 420
  const scale = Math.min(1, targetWidth / image.width)
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const out = new PNG({ width, height })
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor(y / scale))
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor(x / scale))
      const sourceIndex = (image.width * sourceY + sourceX) * 4
      const targetIndex = (width * y + x) * 4
      image.data.copy(out.data, targetIndex, sourceIndex, sourceIndex + 3)
      out.data[targetIndex + 3] = 255
    }
  }
  const preview = path.join(dir, 'capture-preview.png')
  fs.writeFileSync(preview, PNG.sync.write(out))
  console.log('preview:', preview, width, 'x', height)
}
