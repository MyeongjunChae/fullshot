import { PNG } from 'pngjs'

export interface Size {
  width: number
  height: number
}

export class Canvas {
  private readonly png: PNG

  constructor(
    public readonly width: number,
    public readonly height: number
  ) {
    this.png = new PNG({ width, height })
  }

  draw(buffer: Buffer, dx: number, dy: number): Size {
    const image = PNG.sync.read(buffer)
    const x = Math.max(0, Math.round(dx))
    const y = Math.max(0, Math.round(dy))
    const copyWidth = Math.min(image.width, this.width - x)
    const copyHeight = Math.min(image.height, this.height - y)
    if (copyWidth <= 0 || copyHeight <= 0) {
      return { width: 0, height: 0 }
    }
    for (let row = 0; row < copyHeight; row += 1) {
      const sourceStart = row * image.width * 4
      const targetStart = ((y + row) * this.width + x) * 4
      image.data.copy(this.png.data, targetStart, sourceStart, sourceStart + copyWidth * 4)
    }
    return { width: copyWidth, height: copyHeight }
  }

  toBuffer(): Buffer {
    return PNG.sync.write(this.png)
  }
}

export function pngSize(buffer: Buffer): Size {
  const image = PNG.sync.read(buffer)
  return { width: image.width, height: image.height }
}
