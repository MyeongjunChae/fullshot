import { PNG } from 'pngjs'

export interface Size {
  width: number
  height: number
}

export interface RasterPart {
  png: Buffer
  width: number
  height: number
}

export interface PartPlacement {
  png: Buffer
  width: number
  height: number
  x: number
  y: number
}

const PNG_WRITE_OPTIONS = { deflateLevel: 3, deflateStrategy: 1 }

/**
 * Page.captureScreenshot 은 아직 래스터되지 않은 영역을 투명 픽셀로 돌려준다.
 * 그대로 합성하면 뷰어에서 검은 사각형으로 보이므로 흰 배경 위에 평탄화한다.
 */
function flattenOverWhite(image: PNG): void {
  const data = image.data
  let hasTransparency = false
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      hasTransparency = true
      break
    }
  }
  if (!hasTransparency) return
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]
    if (alpha === 255) continue
    if (alpha === 0) {
      data[i] = 255
      data[i + 1] = 255
      data[i + 2] = 255
      data[i + 3] = 255
      continue
    }
    const a = alpha / 255
    data[i] = Math.round(data[i] * a + 255 * (1 - a))
    data[i + 1] = Math.round(data[i + 1] * a + 255 * (1 - a))
    data[i + 2] = Math.round(data[i + 2] * a + 255 * (1 - a))
    data[i + 3] = 255
  }
}

export class Canvas {
  private readonly png: PNG

  constructor(
    public readonly width: number,
    public readonly height: number
  ) {
    this.png = new PNG({ width, height })
    // 새 PNG 버퍼는 투명 검정으로 초기화된다. 캡쳐에 빠진 영역이 검게
    // 보이지 않도록 전체를 흰색 불투명으로 채운다.
    const whiteRow = Buffer.alloc(width * 4)
    whiteRow.fill(255)
    for (let y = 0; y < height; y += 1) {
      whiteRow.copy(this.png.data, y * width * 4)
    }
  }

  /** 기존 PNG 버퍼를 그대로 복사해 캔버스로 만든다. */
  static fromPNG(buffer: Buffer): Canvas {
    const image = PNG.sync.read(buffer)
    const canvas = new Canvas(image.width, image.height)
    image.data.copy(canvas.png.data)
    return canvas
  }

  draw(buffer: Buffer, dx: number, dy: number): Size {
    return this.drawImage(PNG.sync.read(buffer), 0, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, dx, dy)
  }

  /** 원본 이미지의 일부(sx,sy,sw,sh)를 대상 좌표(dx,dy)에 복사한다. */
  drawImage(
    image: PNG,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number
  ): Size {
    flattenOverWhite(image)
    const srcX = Math.max(0, Math.round(sx))
    const srcY = Math.max(0, Math.round(sy))
    const x = Math.max(0, Math.round(dx))
    const y = Math.max(0, Math.round(dy))
    const copyWidth = Math.min(Math.round(sw), image.width - srcX, this.width - x)
    const copyHeight = Math.min(Math.round(sh), image.height - srcY, this.height - y)
    if (copyWidth <= 0 || copyHeight <= 0) {
      return { width: 0, height: 0 }
    }
    for (let row = 0; row < copyHeight; row += 1) {
      const sourceStart = ((srcY + row) * image.width + srcX) * 4
      const targetStart = ((y + row) * this.width + x) * 4
      image.data.copy(this.png.data, targetStart, sourceStart, sourceStart + copyWidth * 4)
    }
    return { width: copyWidth, height: copyHeight }
  }

  toBuffer(): Buffer {
    return PNG.sync.write(this.png, PNG_WRITE_OPTIONS)
  }
}

/**
 * 긴 페이지를 높이 제한(maxPartHeight) 단위로 잘라 여러 PNG 조각으로 만든다.
 * 조각이 가득 차면 즉시 PNG 로 인코딩하고 버퍼를 해제해 최대 메모리를
 * 조각 크기 수준으로 유지한다. 입력은 위에서 아래 순서로 그려야 한다.
 */
export class StripedCanvas {
  private readonly parts: RasterPart[] = []
  private canvas: Canvas | null = null
  private canvasTop = 0
  private canvasHeight = 0
  private nextTop = 0

  constructor(
    private readonly width: number,
    private readonly totalHeight: number,
    private readonly maxPartHeight: number
  ) {}

  draw(buffer: Buffer, dx: number, dy: number): void {
    const image = PNG.sync.read(buffer)
    let globalY = Math.max(0, Math.round(dy))
    let srcY = 0
    let remaining = image.height

    while (remaining > 0) {
      this.ensureCanvas()
      if (!this.canvas) break
      const localY = globalY - this.canvasTop
      const space = this.canvasHeight - localY
      if (space <= 0) {
        this.finalize()
        continue
      }
      const take = Math.min(space, remaining)
      this.canvas.drawImage(image, 0, srcY, image.width, take, dx, localY)
      globalY += take
      srcY += take
      remaining -= take
      if (globalY - this.canvasTop >= this.canvasHeight) this.finalize()
    }
  }

  finish(): RasterPart[] {
    this.finalize()
    return this.parts
  }

  private ensureCanvas(): void {
    if (this.canvas || this.nextTop >= this.totalHeight) return
    this.canvasTop = this.nextTop
    this.canvasHeight = Math.min(this.maxPartHeight, this.totalHeight - this.nextTop)
    this.canvas = new Canvas(this.width, this.canvasHeight)
  }

  private finalize(): void {
    if (!this.canvas) return
    this.parts.push({ png: this.canvas.toBuffer(), width: this.width, height: this.canvasHeight })
    this.nextTop = this.canvasTop + this.canvasHeight
    this.canvas = null
  }
}

/** 분할된 조각들 위에 가상화 영역 이미지를 원래 위치대로 덮어쓴다. */
export function overlayParts(parts: RasterPart[], placements: PartPlacement[]): RasterPart[] {
  if (placements.length === 0) return parts
  const result = parts.map((part) => ({ ...part }))
  let partTop = 0
  for (const part of result) {
    const partBottom = partTop + part.height
    let canvas: Canvas | null = null
    for (const placement of placements) {
      const x = Math.round(placement.x)
      const y = Math.round(placement.y)
      const w = Math.round(placement.width)
      const h = Math.round(placement.height)
      if (x >= part.width || x + w <= 0 || y >= partBottom || y + h <= partTop) continue
      const overlapTop = Math.max(y, partTop)
      const overlapBottom = Math.min(y + h, partBottom)
      if (overlapBottom <= overlapTop) continue
      if (!canvas) {
        canvas = Canvas.fromPNG(part.png)
      }
      const image = PNG.sync.read(placement.png)
      canvas.drawImage(
        image,
        0,
        overlapTop - y,
        image.width,
        overlapBottom - overlapTop,
        x,
        overlapTop - partTop
      )
    }
    if (canvas) part.png = canvas.toBuffer()
    partTop = partBottom
  }
  return result
}

export function pngSize(buffer: Buffer): Size {
  const image = PNG.sync.read(buffer)
  return { width: image.width, height: image.height }
}
