import { CdpClient, delay } from './cdp'
import { buildCall, pageElementRect, pageElementScrollSize, pageSetScroll } from './scripts'
import { Canvas, type PartPlacement } from './stitcher'
import type { PageAnalysis, RegionShot } from './types'

const MAX_REGIONS = 3
const MAX_REGION_HEIGHT = 20_000
const MAX_REGION_PIXELS = 60_000_000
const MAX_STEPS_PER_REGION = 90
const REGION_BUDGET_MS = 25_000

/**
 * 가상화 리스트(react-window 등)는 DOM에 전체 항목이 없어서 단순 확장으로는
 * 내용이 비어 보일 수 있다. 확장 전에 컨테이너를 직접 스크롤하며 화면에 보이는
 * 조각을 모아 하나의 큰 이미지로 만든 뒤, 본 캡쳐 위에 덮어쓴다.
 */
export async function captureVirtualizedRegions(
  cdp: CdpClient,
  analysis: PageAnalysis,
  scale: number,
  deviceScale: number,
  warnings: string[],
  check: () => void
): Promise<RegionShot[]> {
  const candidates = analysis.scrollables
    .filter((item) => item.virtualized && item.canY)
    .filter((item) => item.scroll.height > item.client.height * 3)
    .slice(0, MAX_REGIONS)

  if (candidates.length === 0) return []

  const viewport = await cdp
    .evaluate<{ width: number; height: number }>(
      '({ width: window.innerWidth, height: window.innerHeight })',
      { timeoutMs: 5000 }
    )
    .catch(() => null)
  if (!viewport) return []

  const regions: RegionShot[] = []
  const startedAt = Date.now()
  const clipScale = scale / (deviceScale || 1)

  await cdp.evaluate('(() => { window.scrollTo(0, 0); return true })()')

  for (const item of candidates) {
    check()
    const rect = await cdp
      .evaluate<{ x: number; y: number; width: number; height: number } | null>(
        buildCall(pageElementRect, item.id),
        { timeoutMs: 5000 }
      )
      .catch(() => null)
    if (!rect) continue

    const sizes = await cdp
      .evaluate<{
        scrollHeight: number
        clientHeight: number
        scrollWidth: number
        clientWidth: number
      } | null>(buildCall(pageElementScrollSize, item.id), { timeoutMs: 5000 })
      .catch(() => null)
    if (!sizes) continue

    const width = rect.width
    const viewHeight = rect.height
    const height = sizes.scrollHeight
    if (width < 8 || viewHeight < 8 || height <= viewHeight + 8) continue
    if (Date.now() - startedAt > REGION_BUDGET_MS) {
      warnings.push('가상화 영역 캡쳐 시간 예산을 초과해 일부 영역을 건너뛰었습니다.')
      break
    }
    if (height > MAX_REGION_HEIGHT) {
      warnings.push(`가상화 영역이 너무 높아 건너뛰었습니다 (${Math.round(height)}px).`)
      continue
    }
    if (width > viewport.width - 4 || viewHeight > viewport.height - 4) {
      warnings.push('가상화 영역이 뷰포트보다 커서 별도 수집을 건너뛰었습니다.')
      continue
    }
    if (width * height * scale * scale > MAX_REGION_PIXELS) {
      warnings.push('가상화 영역이 너무 커서 건너뛰었습니다.')
      continue
    }
    const steps = Math.ceil(height / viewHeight)
    if (steps > MAX_STEPS_PER_REGION) {
      warnings.push(`가상화 영역 스크롤 단계가 너무 많아 건너뛰었습니다 (${steps}단계).`)
      continue
    }

    try {
      const canvas = new Canvas(Math.round(width * scale), Math.round(height * scale))
      let top = 0
      for (let step = 0; step < steps; step += 1) {
        check()
        const clamped = Math.min(top, height - viewHeight)
        let applied = -1
        for (let attempt = 0; attempt < 3; attempt += 1) {
          applied = await cdp.evaluate<number>(buildCall(pageSetScroll, item.id, clamped), {
            timeoutMs: 10_000
          })
          if (applied < 0) break
          if (Math.abs(applied - clamped) <= 1) break
          await delay(80)
        }
        if (applied < 0) break

        const visibleHeight = Math.min(viewHeight, height - clamped)
        const liveRect =
          (await cdp
            .evaluate<{ x: number; y: number; width: number; height: number } | null>(
              buildCall(pageElementRect, item.id),
              { timeoutMs: 5000 }
            )
            .catch(() => null)) || rect
        const pageY = Math.max(
          0,
          Math.min(liveRect.y - 12, Math.max(0, liveRect.y + visibleHeight - viewport.height))
        )
        const pageX = Math.max(
          0,
          Math.min(liveRect.x - 12, Math.max(0, liveRect.x + width - viewport.width))
        )
        const actual = await cdp.evaluate<{ x: number; y: number }>(
          `(() => { window.scrollTo(${pageX}, ${pageY}); return { x: window.scrollX, y: window.scrollY } })()`,
          { timeoutMs: 10_000 }
        )
        await delay(90)

        const insideViewport =
          liveRect.x >= actual.x &&
          liveRect.y >= actual.y &&
          liveRect.x + width <= actual.x + viewport.width + 1 &&
          liveRect.y + visibleHeight <= actual.y + viewport.height + 1
        if (!insideViewport) {
          warnings.push('가상화 영역을 뷰포트 안으로 옮기지 못해 수집을 건너뛰었습니다.')
          break
        }

        const shot = await cdp.screenshot(
          {
            format: 'png',
            captureBeyondViewport: false,
            optimizeForSpeed: true,
            clip: {
              x: liveRect.x,
              y: liveRect.y,
              width,
              height: visibleHeight,
              scale: clipScale
            }
          },
          30_000
        )
        canvas.draw(shot, 0, Math.round(clamped * scale))
        top += viewHeight
        if (clamped >= height - viewHeight) break
      }
      await cdp.evaluate(buildCall(pageSetScroll, item.id, item.scrollTop), { timeoutMs: 5000 })
      await cdp.evaluate('(() => { window.scrollTo(0, 0); return true })()')
      regions.push({ id: item.id, png: canvas.toBuffer(), width, height })
    } catch (error) {
      warnings.push(`가상화 영역 캡쳐 실패: ${(error as Error).message}`)
    }
  }

  await cdp.evaluate('(() => { window.scrollTo(0, 0); return true })()').catch(() => undefined)
  return regions
}

export async function computeRegionPlacements(
  cdp: CdpClient,
  regions: RegionShot[],
  scale: number,
  effectiveScale: number,
  warnings: string[]
): Promise<PartPlacement[]> {
  const placements: PartPlacement[] = []
  for (const region of regions) {
    try {
      if (Math.abs(effectiveScale - scale) > 0.001) {
        warnings.push('출력 배율이 조정되어 가상화 영역 오버레이를 생략했습니다.')
        continue
      }
      const rect = await cdp.evaluate<{
        x: number
        y: number
        width: number
        height: number
      } | null>(buildCall(pageElementRect, region.id), { timeoutMs: 5000 })
      if (!rect) continue
      if (rect.width < region.width - 2 || rect.height < region.height - 2) {
        warnings.push('가상화 영역 레이아웃이 달라져 오버레이를 생략했습니다.')
        continue
      }
      placements.push({
        png: region.png,
        width: Math.round(region.width * effectiveScale),
        height: Math.round(region.height * effectiveScale),
        x: Math.round(rect.x * effectiveScale),
        y: Math.round(rect.y * effectiveScale)
      })
    } catch (error) {
      warnings.push(`가상화 영역 합성 실패: ${(error as Error).message}`)
    }
  }
  return placements
}
