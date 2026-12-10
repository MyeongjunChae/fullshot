import { nativeImage } from 'electron'
import type { WebContents } from 'electron'
import type { CaptureOptions, CaptureProgress } from '../../shared/types'
import { CdpClient, delay } from './cdp'
import { expandIframes, restoreIframes, type IframeRestore } from './expander'
import { captureVirtualizedRegions, computeRegionPlacements } from './region'
import {
  buildCall,
  pageAnalyze,
  pageDefix,
  pageExpandContainers,
  pageInjectStyle,
  pageMeasure,
  pageRestore,
  pageScrollContainers,
  pageScrollDocument,
  pageScrollFrame,
  pageUnlockScroll
} from './scripts'
import { overlayParts, StripedCanvas, type RasterPart } from './stitcher'
import type { PageAnalysis, PageMeasure, RegionShot, RunOutput, RunPart } from './types'

export class CaptureCancelledError extends Error {
  constructor() {
    super('캡쳐가 취소되었습니다.')
  }
}

export interface CancelToken {
  cancelled: boolean
}

export type ProgressFn = (progress: CaptureProgress) => void

const MAX_TILES = 1200
const MAX_TOTAL_HEIGHT = 600_000
const SEGMENT_HEIGHT = 30_000

function pngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** 뷰 캡쳐는 기기 픽셀(예: 1.1x)로 오므로 출력 배율에 맞춰 축소한다. */
function fitShot(buffer: Buffer, width: number, height: number): Buffer {
  const size = pngDimensions(buffer)
  if (!size) return buffer
  const targetWidth = Math.max(1, Math.round(width))
  const targetHeight = Math.max(1, Math.round(height))
  if (size.width === targetWidth && size.height === targetHeight) return buffer
  const image = nativeImage.createFromBuffer(buffer)
  if (image.isEmpty()) return buffer
  return image.resize({ width: targetWidth, height: targetHeight, quality: 'best' }).toPNG()
}

export class CaptureEngine {
  constructor(private readonly wc: WebContents) {}

  async run(options: CaptureOptions, onProgress: ProgressFn, token: CancelToken): Promise<RunOutput> {
    const cdp = new CdpClient(this.wc)
    const warnings: string[] = []
    const startedAt = Date.now()
    const check = (): void => {
      if (token.cancelled) throw new CaptureCancelledError()
    }
    const report = (percent: number, phase: string, message: string): void => {
      onProgress({ percent: Math.max(0, Math.min(100, Math.round(percent))), phase, message })
    }

    let rasterParts: RasterPart[] = []
    let mode: 'single' | 'tiled' = 'tiled'
    let tiles = 0
    let effScale: number = options.scale
    let contentWidth = 0
    let contentHeight = 0
    let expandedContainers = 0
    let expandedIframes = 0
    const iframeRestores: IframeRestore[] = []
    let regions: RegionShot[] = []

    try {
      await cdp.attach()
      report(2, 'prepare', 'CDP 연결')
      await cdp.send('Page.bringToFront').catch(() => undefined)
      await this.waitReady(cdp, check)
      report(5, 'prepare', '페이지 준비 완료')
      check()

      await cdp.evaluate(buildCall(pageInjectStyle), { timeoutMs: 10_000 })

      report(8, 'analyze', 'DOM 구조 분석')
      const analysis = await cdp.evaluate<PageAnalysis>(buildCall(pageAnalyze, 15_000, 2_500), {
        timeoutMs: 40_000
      })
      warnings.push(...analysis.warnings)
      const deviceScale =
        (await cdp.evaluate<number>('window.devicePixelRatio').catch(() => 1)) || 1

      // lazy-load 유도는 항상 문서 최상단에서 시작한다.
      await cdp.evaluate('(() => { window.scrollTo(0, 0); return true })()')

      if (options.autoScroll) {
        report(14, 'lazy', '문서 스크롤로 지연 콘텐츠 로드')
        const lazy = await cdp.evaluate<{ steps: number; height: number }>(
          buildCall(pageScrollDocument, {
            stepRatio: 0.85,
            waitMs: options.scrollWaitMs,
            stableRounds: 3,
            maxSteps: options.maxScrollSteps,
            maxMs: 60_000
          }),
          { timeoutMs: 90_000 }
        )
        if (lazy?.steps) {
          warnings.push(`지연 로딩 스크롤 ${lazy.steps}단계 수행 (문서 높이 ${lazy.height}px).`)
        }
        check()

        report(26, 'lazy', '내부 스크롤 영역의 지연 콘텐츠 로드')
        await cdp.evaluate(
          buildCall(pageScrollContainers, {
            maxContainers: 16,
            waitMs: Math.max(60, options.scrollWaitMs),
            budgetMs: 8_000
          }),
          { timeoutMs: 20_000 }
        )
        check()

        report(32, 'lazy', 'iframe 내부 지연 콘텐츠 로드')
        await this.lazyIframes(cdp, warnings, check)
        check()
      }

      report(38, 'prepare', '고정 요소 정리')
      if (options.defix && analysis.fixed.length > 0) {
        const ids = analysis.fixed.map((item) => item.id)
        const changed = await cdp.evaluate<number>(buildCall(pageDefix, ids), { timeoutMs: 20_000 })
        if (changed) warnings.push(`고정/스티키 요소 ${changed}개를 문서 흐름에 배치했습니다.`)
      }
      check()

      if (options.captureVirtualized) {
        report(42, 'regions', '가상화 리스트 수집')
        regions = await captureVirtualizedRegions(
          cdp,
          analysis,
          options.scale,
          deviceScale,
          warnings,
          check
        )
        if (regions.length > 0) {
          warnings.push(`가상화 리스트 ${regions.length}개를 별도로 수집했습니다.`)
        }
      }
      check()

      if (options.expandContainers) {
        report(50, 'expand', '내부 스크롤 컨테이너 펼치기')
        const expand = await cdp.evaluate<{ expanded: number; skipped: string[] }>(
          buildCall(pageExpandContainers, {
            maxContainers: 90,
            maxExtraHeight: options.scale === 2 ? 12_000 : 24_000,
            maxExtraWidth: 6_000,
            budgetMs: 25_000
          }),
          { timeoutMs: 50_000 }
        )
        expandedContainers = expand?.expanded ?? 0
        if (expand?.skipped?.length) {
          warnings.push(`너무 큰 내부 스크롤 ${expand.skipped.length}개는 펼치지 않았습니다.`)
        }
        if (expandedContainers) {
          warnings.push(`내부 스크롤 컨테이너 ${expandedContainers}개를 펼쳤습니다.`)
        }
      }
      check()

      if (options.expandIframes) {
        report(56, 'expand', 'iframe 내부 문서 펼치기')
        const result = await expandIframes(cdp, warnings, check)
        expandedIframes = result.expanded
        iframeRestores.push(...result.restores)
        if (expandedIframes) warnings.push(`iframe ${expandedIframes}개를 펼쳤습니다.`)
      }
      check()

      await delay(300)
      report(62, 'prepare', '캡쳐 환경 설정')
      await cdp.send('Emulation.setScrollbarsHidden', { hidden: true }).catch(() => undefined)
      // 페이지가 투명 배경인 영역(미도색 타일)이 검게 저장되지 않도록 흰색으로 고정.
      await cdp
        .send('Emulation.setDefaultBackgroundColorOverride', {
          color: { r: 255, g: 255, b: 255, a: 1 }
        })
        .catch(() => undefined)

      const preMeasure = await cdp.evaluate<PageMeasure>(buildCall(pageMeasure), { timeoutMs: 10_000 })
      const viewport = {
        width: Math.max(1, Math.round(preMeasure.viewport.width)),
        height: Math.max(1, Math.round(preMeasure.viewport.height))
      }

      let metrics = await this.readMetrics(cdp)
      contentWidth = Math.max(1, Math.ceil(metrics.width))
      contentHeight = Math.max(1, Math.ceil(metrics.height))

      // 스크롤이 잠긴 페이지는 임시로 해제한다.
      if (contentHeight > viewport.height + 4 && (await this.isScrollLocked(cdp))) {
        const unlocked = await cdp.evaluate<number>(buildCall(pageUnlockScroll), { timeoutMs: 10_000 })
        if (unlocked) {
          warnings.push('페이지의 스크롤 잠금(overflow hidden / fixed body)을 임시 해제했습니다.')
          await delay(200)
          metrics = await this.readMetrics(cdp)
          contentWidth = Math.max(1, Math.ceil(metrics.width))
          contentHeight = Math.max(1, Math.ceil(metrics.height))
        }
      }

      // 픽셀 예산에 맞게 배율을 자동 조정한다.
      let pixelWidth = Math.ceil(contentWidth * effScale)
      let pixelHeight = Math.ceil(contentHeight * effScale)
      if (pixelWidth * pixelHeight > options.maxPixels) {
        if (effScale > 1) {
          effScale = 1
          warnings.push('이미지가 너무 커서 출력 배율을 1x로 낮췄습니다.')
        }
        pixelWidth = Math.ceil(contentWidth * effScale)
        pixelHeight = Math.ceil(contentHeight * effScale)
      }
      if (pixelWidth * pixelHeight > options.maxPixels) {
        const factor = Math.sqrt(options.maxPixels / (contentWidth * contentHeight))
        effScale = Math.max(0.1, Math.floor(factor * 100) / 100)
        warnings.push(`이미지가 너무 커서 출력 배율을 ${effScale}x로 낮췄습니다.`)
        pixelWidth = Math.ceil(contentWidth * effScale)
        pixelHeight = Math.ceil(contentHeight * effScale)
      }
      if (pixelWidth * pixelHeight > options.maxPixels) {
        throw new Error(
          `페이지가 너무 커서 캡쳐할 수 없습니다 (${contentWidth}x${contentHeight}px).`
        )
      }
      if (pixelHeight > MAX_TOTAL_HEIGHT) {
        throw new Error(
          `출력 이미지가 너무 깁니다 (${pixelWidth}x${pixelHeight}px). 최대 ${MAX_TOTAL_HEIGHT.toLocaleString()}px 까지 지원합니다.`
        )
      }

      report(68, 'capture', `캡쳐 준비 (${contentWidth}x${contentHeight}px)`)
      check()

      const clipScale = effScale / deviceScale

      mode = 'tiled'
      const vw = viewport.width
      const vh = viewport.height
      const cols = Math.max(1, Math.ceil(contentWidth / vw))
      const rows = Math.max(1, Math.ceil(contentHeight / vh))
      if (cols * rows > MAX_TILES) {
        throw new Error(
          `타일 수가 너무 많습니다 (${cols * rows}개). 배율을 낮추거나 최대 픽셀을 조정하세요.`
        )
      }
      if (rows > 1 && (await this.isScrollLocked(cdp))) {
        throw new Error(
          '페이지가 스크롤을 허용하지 않아 전체 페이지를 캡쳐할 수 없습니다. (스크롤 잠금 페이지)'
        )
      }

      const builder = new StripedCanvas(pixelWidth, pixelHeight, SEGMENT_HEIGHT)
      let done = 0
      let warnedScroll = false
      for (let row = 0; row < rows; row += 1) {
        check()
        const targetY = Math.min(row * vh, Math.max(0, contentHeight - vh))
        for (let col = 0; col < cols; col += 1) {
          check()
          const targetX = Math.min(col * vw, Math.max(0, contentWidth - vw))
          const actual = await cdp.evaluate<{ x: number; y: number }>(
            `(() => { window.scrollTo(${targetX}, ${targetY}); return { x: window.scrollX, y: window.scrollY } })()`,
            { timeoutMs: 10_000 }
          )
          if (!warnedScroll && targetY > 0 && actual.y < targetY - 4) {
            warnedScroll = true
            warnings.push('페이지 스크롤이 일부만 동작해 타일이 겹칠 수 있습니다.')
          }
          await this.settleFrames(cdp)
          const clipWidth = Math.max(1, Math.min(vw, contentWidth - actual.x))
          const clipHeight = Math.max(1, Math.min(vh, contentHeight - actual.y))
          let shot = await cdp.screenshot(
            {
              format: 'png',
              captureBeyondViewport: false,
              optimizeForSpeed: true,
              clip: {
                x: actual.x,
                y: actual.y,
                width: clipWidth,
                height: clipHeight,
                scale: clipScale
              }
            },
            60_000
          )
          shot = fitShot(shot, clipWidth * effScale, clipHeight * effScale)
          builder.draw(shot, Math.round(actual.x * effScale), Math.round(actual.y * effScale))
          done += 1
          report(70 + (23 * done) / (rows * cols), 'capture', `타일 ${done}/${rows * cols}`)
        }
      }
      rasterParts = builder.finish()
      if (regions.length > 0) {
        report(92, 'capture', '가상화 영역 합성')
        const placements = await computeRegionPlacements(
          cdp,
          regions,
          options.scale,
          effScale,
          warnings
        )
        rasterParts = overlayParts(rasterParts, placements)
      }
      tiles = done

      if (rasterParts.length === 0 || rasterParts.every((part) => part.png.length === 0)) {
        throw new Error('캡쳐 이미지가 비어 있습니다.')
      }
    } finally {
      try {
        await restoreIframes(cdp, iframeRestores)
      } catch {
        // ignore
      }
      try {
        await cdp.evaluate(buildCall(pageRestore), { timeoutMs: 10_000 })
      } catch {
        // ignore
      }
      try {
        await cdp.send('Emulation.setDefaultBackgroundColorOverride', {}).catch(() => undefined)
        await cdp.send('Emulation.setScrollbarsHidden', { hidden: false })
      } catch {
        // ignore
      }
      cdp.detach()
    }

    if (rasterParts.length === 0) throw new Error('캡쳐 결과가 없습니다.')

    report(96, 'encode', '이미지 인코딩')
    const parts: RunPart[] = []
    let outputFormat: 'png' | 'jpeg' = 'png'
    for (let index = 0; index < rasterParts.length; index += 1) {
      const part = rasterParts[index]!
      let buffer = part.png
      let format: 'png' | 'jpeg' = 'png'
      if (options.format === 'jpeg') {
        try {
          const image = nativeImage.createFromBuffer(part.png)
          const jpeg = image.toJPEG(Math.max(1, Math.min(100, options.quality)))
          if (jpeg.length > 0) {
            buffer = jpeg
            format = 'jpeg'
          } else {
            warnings.push('JPEG 변환에 실패해 PNG로 저장합니다.')
          }
        } catch {
          warnings.push('JPEG 변환에 실패해 PNG로 저장합니다.')
        }
      }
      parts.push({
        png: buffer,
        format,
        pixelWidth: part.width,
        pixelHeight: part.height
      })
      report(96 + (3 * (index + 1)) / rasterParts.length, 'encode', `조각 인코딩 ${index + 1}/${rasterParts.length}`)
    }
    outputFormat = parts.every((part) => part.format === 'jpeg') ? 'jpeg' : 'png'

    const first = parts[0]
    if (!first || !first.pixelWidth || !first.pixelHeight) {
      throw new Error('출력 이미지를 해석하지 못했습니다.')
    }

    report(100, 'done', '완료')

    return {
      parts,
      format: outputFormat,
      width: contentWidth,
      height: contentHeight,
      pixelWidth: Math.max(...parts.map((part) => part.pixelWidth)),
      pixelHeight: parts.reduce((sum, part) => sum + part.pixelHeight, 0),
      stats: {
        mode,
        tiles,
        durationMs: Date.now() - startedAt,
        contentWidth,
        contentHeight,
        outputScale: effScale,
        expandedContainers,
        expandedIframes,
        regions: regions.length
      },
      warnings: Array.from(new Set(warnings))
    }
  }

  private async waitReady(cdp: CdpClient, check: () => void): Promise<void> {
    const startedAt = Date.now()
    while (Date.now() - startedAt < 30_000) {
      check()
      const state = await cdp
        .evaluate<string>('document.readyState', { timeoutMs: 5_000 })
        .catch(() => null)
      if (state === 'complete') break
      await delay(200)
    }
    await cdp
      .evaluate('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true', {
        timeoutMs: 10_000
      })
      .catch(() => null)
    await delay(120)
  }

  private async lazyIframes(
    cdp: CdpClient,
    warnings: string[],
    check: () => void
  ): Promise<void> {
    const frames = await cdp.frames().catch(() => [])
    const targets = frames
      .filter((frame) => frame.depth > 0)
      .filter((frame) => /^(https?:|data:|about:blank)/.test(frame.url))
      .slice(0, 12)
    for (const frame of targets) {
      check()
      try {
        await cdp.evaluateInFrame(frame.id, buildCall(pageScrollFrame, 100), { timeoutMs: 20_000 })
      } catch (error) {
        warnings.push(`iframe 스크롤 실패: ${(error as Error).message}`)
      }
    }
  }

  private async readMetrics(cdp: CdpClient): Promise<{ width: number; height: number }> {
    try {
      const metrics = await cdp.send<{
        cssContentSize?: { width: number; height: number }
        contentSize: { width: number; height: number }
      }>('Page.getLayoutMetrics')
      const size = metrics.cssContentSize ?? metrics.contentSize
      return { width: size.width, height: size.height }
    } catch {
      const measure = await cdp.evaluate<PageMeasure>(buildCall(pageMeasure), { timeoutMs: 10_000 })
      return { width: measure.width, height: measure.height }
    }
  }

  private async isScrollLocked(cdp: CdpClient): Promise<boolean> {
    try {
      const scrolled = await cdp.evaluate<number>(
        '(() => { const before = window.scrollY; window.scrollTo(0, 200); const after = window.scrollY; window.scrollTo(0, before); return after })()',
        { timeoutMs: 5000 }
      )
      return scrolled < 40
    } catch {
      return false
    }
  }

  private async settleFrames(cdp: CdpClient): Promise<void> {
    void cdp
    await delay(90)
  }
}
