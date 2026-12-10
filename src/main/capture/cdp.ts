import type { WebContents } from 'electron'

export interface FrameInfo {
  id: string
  parentId?: string
  url: string
  name: string
  depth: number
}

export class CdpError extends Error {}

export class CdpClient {
  private attached = false

  constructor(private readonly wc: WebContents) {}

  get isAttached(): boolean {
    return this.wc.debugger.isAttached()
  }

  async attach(): Promise<void> {
    if (this.isAttached) {
      this.attached = true
      return
    }
    try {
      this.wc.debugger.attach('1.3')
    } catch (error) {
      throw new CdpError(
        `CDP에 연결하지 못했습니다. DevTools가 열려 있으면 닫고 다시 시도하세요. (${(error as Error).message})`
      )
    }
    this.attached = true
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('DOM.enable')
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.isAttached) {
      return Promise.reject(new CdpError('CDP 세션이 연결되어 있지 않습니다.'))
    }
    return this.wc.debugger.sendCommand(method, params) as Promise<T>
  }

  async evaluate<T = unknown>(
    expression: string,
    options: { contextId?: number; awaitPromise?: boolean; timeoutMs?: number; returnByValue?: boolean } = {}
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 30_000
    const response = await withTimeout(
      this.send<{
        result: { value?: T; description?: string }
        exceptionDetails?: { text: string; exception?: { description?: string } }
      }>('Runtime.evaluate', {
        expression,
        contextId: options.contextId,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue ?? true,
        userGesture: false,
        allowUnsafeEvalBlockedByCSP: true
      }),
      timeoutMs,
      'Runtime.evaluate'
    )
    if (response.exceptionDetails) {
      const detail =
        response.exceptionDetails.exception?.description ||
        response.exceptionDetails.text ||
        '알 수 없는 페이지 스크립트 오류'
      throw new CdpError(`페이지 스크립트 오류: ${detail}`)
    }
    return response.result.value as T
  }

  async evaluateInFrame<T = unknown>(
    frameId: string,
    expression: string,
    options: { timeoutMs?: number } = {}
  ): Promise<T> {
    const { executionContextId } = await this.send<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      {
        frameId,
        worldName: 'fullshot',
        grantUniveralAccess: false
      }
    )
    return this.evaluate<T>(expression, { ...options, contextId: executionContextId })
  }

  async screenshot(params: Record<string, unknown>, timeoutMs = 60_000): Promise<Buffer> {
    const response = await withTimeout(
      this.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        // fromSurface 는 클립 배율/미도색 타일 문제로 멈추거나 투명 영역을
        // 돌려주는 경우가 있어 뷰 기반 캡쳐를 사용한다.
        fromSurface: false,
        ...params
      }),
      timeoutMs,
      'Page.captureScreenshot'
    )
    return Buffer.from(response.data, 'base64')
  }

  async frames(): Promise<FrameInfo[]> {
    const { frameTree } = await this.send<{
      frameTree: {
        frame: { id: string; parentId?: string; url: string; name?: string }
        childFrames?: unknown[]
      }
    }>('Page.getFrameTree')

    const result: FrameInfo[] = []
    const walk = (node: typeof frameTree, depth: number): void => {
      result.push({
        id: node.frame.id,
        parentId: node.frame.parentId,
        url: node.frame.url,
        name: node.frame.name ?? '',
        depth
      })
      const children = (node.childFrames ?? []) as typeof frameTree[]
      for (const child of children) walk(child, depth + 1)
    }
    walk(frameTree, 0)
    return result
  }

  detach(): void {
    if (this.wc.debugger.isAttached()) {
      try {
        this.wc.debugger.detach()
      } catch {
        // ignore
      }
    }
    this.attached = false
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new CdpError(`${label} 시간 초과 (${ms}ms)`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
