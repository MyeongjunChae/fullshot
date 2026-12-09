const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const input = path.join(__dirname, '..', 'test-output', 'smoke.png')
const image = PNG.sync.read(fs.readFileSync(input))

function crop(name, top, height, targetWidth) {
  const sourceWidth = image.width
  const scale = Math.min(1, targetWidth / sourceWidth)
  const width = Math.round(sourceWidth * scale)
  const outputHeight = Math.round(height * scale)
  const out = new PNG({ width, height: outputHeight })
  for (let y = 0; y < outputHeight; y += 1) {
    const sourceY = Math.min(image.height - 1, top + Math.floor(y / scale))
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(sourceWidth - 1, Math.floor(x / scale))
      const sourceIndex = (image.width * sourceY + sourceX) * 4
      const targetIndex = (width * y + x) * 4
      image.data.copy(out.data, targetIndex, sourceIndex, sourceIndex + 3)
      out.data[targetIndex + 3] = 255
    }
  }
  const file = path.join(__dirname, '..', 'test-output', name)
  fs.writeFileSync(file, PNG.sync.write(out))
  console.log('wrote', file, width, 'x', outputHeight)
}

crop('crop-inner.png', 420, 1900, 760)
crop('crop-iframe.png', 2050, 1250, 760)
crop('crop-virtual.png', 3000, 3250, 760)
