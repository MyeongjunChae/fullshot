const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const dir = path.join(__dirname, '..', 'test-output')
const countArg = Number(process.argv[2] || 0)
const parts = []
for (let index = 1; index <= (countArg || 20); index += 1) {
  const file = path.join(dir, `capture-${index}.png`)
  if (!fs.existsSync(file)) break
  parts.push(PNG.sync.read(fs.readFileSync(file)))
}
console.log('parts', parts.length)

for (let i = 0; i < parts.length - 1; i += 1) {
  const a = parts[i]
  const b = parts[i + 1]
  const band = 500
  const seam = new PNG({ width: a.width, height: band * 2 })
  a.data.copy(seam.data, 0, a.width * (a.height - band) * 4)
  b.data.copy(seam.data, a.width * band * 4, 0, b.width * band * 4)
  const scale = 0.45
  const outWidth = Math.round(seam.width * scale)
  const outHeight = Math.round(seam.height * scale)
  const out = new PNG({ width: outWidth, height: outHeight })
  for (let y = 0; y < outHeight; y += 1) {
    const sy = Math.min(seam.height - 1, Math.floor(y / scale))
    for (let x = 0; x < outWidth; x += 1) {
      const sx = Math.min(seam.width - 1, Math.floor(x / scale))
      const si = (seam.width * sy + sx) * 4
      const ti = (outWidth * y + x) * 4
      seam.data.copy(out.data, ti, si, si + 4)
    }
  }
  const name = `seam-${i + 1}.png`
  fs.writeFileSync(path.join(dir, name), PNG.sync.write(out))
  console.log('wrote', name, outWidth, 'x', outHeight)
}
