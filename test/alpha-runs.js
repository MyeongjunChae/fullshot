const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')

const dir = path.join(__dirname, '..', 'test-output')
const name = process.argv[2] || 'capture-4.png'
const image = PNG.sync.read(fs.readFileSync(path.join(dir, name)))
const { width, height, data } = image
console.log(name, width, 'x', height)

let runStart = -1
let runMinX = width
let runMaxX = -1
const runs = []
for (let y = 0; y < height; y += 1) {
  let count = 0
  let minX = width
  let maxX = -1
  for (let x = 0; x < width; x += 1) {
    if (data[(width * y + x) * 4 + 3] === 0) {
      count += 1
      if (x < minX) minX = x
      if (x > maxX) maxX = x
    }
  }
  const isTransparentRow = count > width * 0.05
  if (isTransparentRow) {
    if (runStart < 0) {
      runStart = y
      runMinX = minX
      runMaxX = maxX
    } else {
      if (minX < runMinX) runMinX = minX
      if (maxX > runMaxX) runMaxX = maxX
    }
  } else if (runStart >= 0) {
    runs.push({ y0: runStart, y1: y - 1, x0: runMinX, x1: runMaxX })
    runStart = -1
    runMinX = width
    runMaxX = -1
  }
}
if (runStart >= 0) runs.push({ y0: runStart, y1: height - 1, x0: runMinX, x1: runMaxX })
console.log('transparent runs:', JSON.stringify(runs))
