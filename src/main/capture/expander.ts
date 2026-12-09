import { CdpClient, delay } from './cdp'
import type { ExpandResult } from './types'

export interface IframeRestore {
  objectId: string
  originalStyle: string | null
}

interface FrameSize {
  contentWidth: number
  contentHeight: number
}

interface OwnerMetrics {
  width: number
  height: number
  clientWidth: number
  clientHeight: number
}

const MAX_FRAMES = 24
const MAX_EXTRA_WIDTH = 8000

function measureScript(): string {
  return `(() => {
    const d = document.documentElement
    const b = document.body
    return {
      contentWidth: Math.max(d.scrollWidth, b ? b.scrollWidth : 0),
      contentHeight: Math.max(d.scrollHeight, b ? b.scrollHeight : 0)
    }
  })()`
}

export async function expandIframes(
  cdp: CdpClient,
  warnings: string[],
  check: () => void
): Promise<{ expanded: number; restores: IframeRestore[] }> {
  let frames = await cdp.frames()
  frames = frames
    .filter((frame) => frame.depth > 0)
    .sort((a, b) => b.depth - a.depth)
    .slice(0, MAX_FRAMES)

  const restores: IframeRestore[] = []
  let expanded = 0

  for (const frame of frames) {
    check()
    if (!frame.url || frame.url === 'about:blank') continue
    if (frame.url.startsWith('devtools://')) continue

    try {
      const size = await cdp.evaluateInFrame<FrameSize>(frame.id, measureScript(), {
        timeoutMs: 8000
      })
      if (!size || size.contentWidth <= 0 || size.contentHeight <= 0) continue

      const owner = await cdp.send<{ backendNodeId: number }>('DOM.getFrameOwner', {
        frameId: frame.id
      })
      if (!owner || typeof owner.backendNodeId !== 'number') continue

      const resolved = await cdp.send<{ object: { objectId: string } }>('DOM.resolveNode', {
        backendNodeId: owner.backendNodeId
      })
      const objectId = resolved?.object?.objectId
      if (!objectId) continue

      const metrics = await cdp.send<{ result: { value: OwnerMetrics } }>('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          const r = this.getBoundingClientRect()
          return { width: r.width, height: r.height, clientWidth: this.clientWidth, clientHeight: this.clientHeight }
        }`,
        returnByValue: true
      })
      const ownerSize = metrics?.result?.value
      if (!ownerSize) continue

      let targetHeight = Math.max(size.contentHeight, ownerSize.clientHeight)
      let targetWidth = 0
      if (
        size.contentWidth > ownerSize.clientWidth + 8 &&
        size.contentWidth <= MAX_EXTRA_WIDTH
      ) {
        targetWidth = size.contentWidth
      }

      const needsHeight = targetHeight > ownerSize.height + 4
      const needsWidth = targetWidth > ownerSize.clientWidth + 4
      if (!needsHeight && !needsWidth) continue

      const original = await cdp.send<{ result: { value: string | null } }>(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: 'function () { return this.getAttribute("style") }',
          returnByValue: true
        }
      )
      restores.push({ objectId, originalStyle: original?.result?.value ?? null })

      await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function (width, height) {
          if (height > 0) {
            this.style.setProperty('height', height + 'px', 'important')
            this.style.setProperty('max-height', 'none', 'important')
          }
          if (width > 0) {
            this.style.setProperty('width', width + 'px', 'important')
            this.style.setProperty('max-width', 'none', 'important')
          }
          this.style.setProperty('overflow', 'visible', 'important')
        }`,
        arguments: [{ value: targetWidth }, { value: targetHeight }]
      })
      expanded += 1
      await delay(120)

      const after = await cdp.evaluateInFrame<FrameSize>(frame.id, measureScript(), {
        timeoutMs: 8000
      }).catch(() => null)
      if (after && after.contentHeight > targetHeight + 4) {
        await cdp.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function (height) {
            this.style.setProperty('height', height + 'px', 'important')
            this.style.setProperty('max-height', 'none', 'important')
          }`,
          arguments: [{ value: after.contentHeight }]
        })
      }
    } catch (error) {
      warnings.push(`iframe 확장 실패 (${frame.url.slice(0, 80)}): ${(error as Error).message}`)
    }
  }

  return { expanded, restores }
}

export async function restoreIframes(cdp: CdpClient, restores: IframeRestore[]): Promise<void> {
  for (const item of restores) {
    try {
      await cdp.send('Runtime.callFunctionOn', {
        objectId: item.objectId,
        functionDeclaration: `function (style) {
          if (style === null) this.removeAttribute('style')
          else this.setAttribute('style', style)
        }`,
        arguments: [{ value: item.originalStyle }]
      })
    } catch {
      // frame or element may be gone
    }
  }
}
