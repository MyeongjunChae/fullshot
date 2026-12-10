/**
 * 이 파일의 함수들은 그대로 문자열화되어 페이지 안에서 실행됩니다.
 * 따라서 외부 스코프를 참조하면 안 되고, 인자로만 값을 받아야 합니다.
 */

export function buildCall(fn: (...args: never[]) => unknown, ...args: unknown[]): string {
  const serialized = args.map((arg) => JSON.stringify(arg)).join(', ')
  return `(${fn.toString()})(${serialized})`
}

export function pageInjectStyle(): boolean {
  const id = '__fullshot_style'
  let style = document.getElementById(id) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = id
    ;(document.head || document.documentElement).appendChild(style)
  }
  style.textContent = `
    html { scroll-behavior: auto !important; }
    *, *::before, *::after {
      animation-duration: 0s !important;
      animation-delay: 0s !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0s !important;
      transition-delay: 0s !important;
      caret-color: transparent !important;
    }
    ::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
  `
  document.documentElement.style.setProperty('scroll-behavior', 'auto', 'important')
  return true
}

export function pageAnalyze(maxNodes: number, timeBudgetMs: number): unknown {
  const KEY = '__fullshot_state__'
  const previous = (window as any)[KEY]
  const scrollX = previous?.scroll?.x ?? window.scrollX
  const scrollY = previous?.scroll?.y ?? window.scrollY

  const state: any = {
    els: new Map<number, Element>(),
    styles: [] as Array<[Element, string | null]>,
    saved: new WeakSet<Element>(),
    scrollTops: [] as Array<[HTMLElement, number]>,
    scroll: { x: scrollX, y: scrollY },
    nextId: 1
  }
  ;(window as any)[KEY] = state

  const doc = document.documentElement
  const body = document.body
  const docWidth = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0, doc.clientWidth)
  const docHeight = Math.max(doc.scrollHeight, body ? body.scrollHeight : 0, doc.clientHeight)

  const scrollables: unknown[] = []
  const iframes: unknown[] = []
  const fixed: unknown[] = []
  const warnings: string[] = []
  let nodeCount = 0
  let truncated = false
  const startedAt = performance.now()

  const roots: Array<Document | ShadowRoot> = [document]
  const elements: Element[] = []
  while (roots.length > 0) {
    const root = roots.shift() as Document | ShadowRoot
    const list = root.querySelectorAll('*')
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i]
      if (!el) continue
      elements.push(el)
      if ((el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot) {
        roots.push((el as Element & { shadowRoot: ShadowRoot }).shadowRoot)
      }
      nodeCount += 1
      if (nodeCount >= maxNodes || performance.now() - startedAt > timeBudgetMs) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }
  if (truncated) {
    warnings.push(
      `DOM 노드가 너무 많아 ${nodeCount}개까지만 분석했습니다. 일부 내부 스크롤 영역이 누락될 수 있습니다.`
    )
  }

  const skipTags = new Set([
    'SCRIPT',
    'STYLE',
    'LINK',
    'META',
    'NOSCRIPT',
    'TEMPLATE',
    'HEAD',
    'BR',
    'HR'
  ])

  for (const el of elements) {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) continue
    const tag = el.tagName.toUpperCase()
    if (skipTags.has(tag)) continue

    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') continue
    if (cs.opacity === '0') continue

    const rect = el.getBoundingClientRect()
    const position = cs.position

    if ((position === 'fixed' || position === 'sticky') && rect.width >= 2 && rect.height >= 2) {
      const id = state.nextId++
      state.els.set(id, el)
      el.setAttribute('data-fs-id', String(id))
      fixed.push({
        id,
        position,
        rect: {
          x: rect.left + scrollX,
          y: rect.top + scrollY,
          width: rect.width,
          height: rect.height
        }
      })
    }

    if (el === doc || el === body) continue
    if (tag === 'IFRAME') {
      if (rect.width >= 8 && rect.height >= 8) {
        iframes.push({
          rect: {
            x: rect.left + scrollX,
            y: rect.top + scrollY,
            width: rect.width,
            height: rect.height
          },
          src: (el as HTMLIFrameElement).src || ''
        })
      }
      continue
    }
    if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'INPUT') continue

    const canY =
      /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 8
    const canX =
      /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 8
    if (!canY && !canX) continue
    if (rect.width < 12 || rect.height < 12) continue
    if (el.clientWidth < 12 || el.clientHeight < 12) continue

    const id = state.nextId++
    state.els.set(id, el)
    el.setAttribute('data-fs-id', String(id))
    state.scrollTops.push([el as HTMLElement, el.scrollTop])

    // 가상화 리스트 판별: 내용 높이에 비해 실제로 DOM에 존재하는(절대 배치된)
    // 항목이 적을 때만 가상화로 본다. 일반 스크롤 컨테이너는 자식이 정상 흐름으로
    // 전체 높이를 채우므로 여기서 걸러진다.
    let absCount = 0
    let absHeight = 0
    if (canY && el.scrollHeight > 1000) {
      const descendants = el.querySelectorAll('*')
      const limit = Math.min(descendants.length, 800)
      for (let i = 0; i < limit; i += 1) {
        const child = descendants[i] as HTMLElement | null
        if (!child) continue
        const ccs = getComputedStyle(child)
        if (ccs.position !== 'absolute' && ccs.position !== 'fixed') continue
        const cr = child.getBoundingClientRect()
        if (cr.height <= 0) continue
        absCount += 1
        absHeight += cr.height
      }
    }
    const virtualized =
      canY &&
      el.scrollHeight > el.clientHeight * 3 &&
      el.scrollHeight > 1000 &&
      absCount >= 3 &&
      absHeight < el.scrollHeight * 0.85

    scrollables.push({
      id,
      tag: tag.toLowerCase(),
      rect: {
        x: rect.left + scrollX,
        y: rect.top + scrollY,
        width: rect.width,
        height: rect.height
      },
      client: { width: el.clientWidth, height: el.clientHeight },
      scroll: { width: el.scrollWidth, height: el.scrollHeight },
      canX,
      canY,
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      virtualized
    })
  }

  return {
    url: location.href,
    title: document.title,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    document: { width: docWidth, height: docHeight },
    scrollables,
    iframes,
    fixed,
    nodeCount,
    truncated,
    warnings
  }
}

export function pageMeasure(): unknown {
  const doc = document.documentElement
  const body = document.body
  return {
    width: Math.max(doc.scrollWidth, body ? body.scrollWidth : 0, doc.clientWidth),
    height: Math.max(doc.scrollHeight, body ? body.scrollHeight : 0, doc.clientHeight),
    viewport: { width: window.innerWidth, height: window.innerHeight },
    dpr: window.devicePixelRatio,
    scroll: { x: window.scrollX, y: window.scrollY },
    readyState: document.readyState
  }
}

export async function pageScrollDocument(options: {
  stepRatio: number
  waitMs: number
  stableRounds: number
  maxSteps: number
  maxMs: number
}): Promise<unknown> {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  const startedAt = performance.now()
  window.scrollTo(0, 0)
  await sleep(50)

  let stable = 0
  let steps = 0
  let lastHeight = 0
  let y = 0

  while (steps < options.maxSteps && performance.now() - startedAt < options.maxMs) {
    const height = Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0
    )
    const viewportHeight = window.innerHeight || 800
    const atBottom = window.scrollY + viewportHeight >= height - 4
    if (atBottom && height <= lastHeight + 2) stable += 1
    else {
      stable = 0
      lastHeight = height
    }
    if (atBottom && stable >= options.stableRounds) break

    const remainingSteps = Math.max(1, options.maxSteps - steps)
    const remainingHeight = Math.max(0, height - y)
    // 단계 수 한도 안에서 문서 끝까지 도달하도록 보폭을 자동 확대한다.
    const stride = Math.max(
      Math.floor(viewportHeight * options.stepRatio),
      Math.ceil(remainingHeight / remainingSteps)
    )
    const step = Math.max(200, stride)
    y = Math.min(y + step, height)
    window.scrollTo(0, y)
    await sleep(options.waitMs)
    steps += 1

    if (y >= height - viewportHeight - 2) {
      await sleep(options.waitMs * 2)
    }
  }

  window.scrollTo(0, 0)
  await sleep(50)
  return { steps, height: lastHeight, durationMs: Math.round(performance.now() - startedAt) }
}

export async function pageScrollContainers(options: {
  maxContainers: number
  waitMs: number
  budgetMs: number
}): Promise<unknown> {
  const KEY = '__fullshot_state__'
  const state = (window as any)[KEY]
  if (!state) return { count: 0 }
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const startedAt = performance.now()
  let count = 0

  for (const el of state.els.values() as Iterable<HTMLElement>) {
    if (count >= options.maxContainers || performance.now() - startedAt > options.budgetMs) break
    if (!(el instanceof HTMLElement) || !el.isConnected) continue
    if (el.scrollHeight <= el.clientHeight + 48) continue
    if (el === document.documentElement || el === document.body) continue
    const original = el.scrollTop
    el.scrollTop = el.scrollHeight
    count += 1
    await sleep(options.waitMs)
    el.scrollTop = original
  }
  return { count, durationMs: Math.round(performance.now() - startedAt) }
}

export function pageDefix(ids: number[]): number {
  const state = (window as any).__fullshot_state__
  if (!state) return 0
  let changed = 0
  for (const id of ids) {
    const el = state.els.get(id) as HTMLElement | undefined
    if (!el || !el.isConnected) continue
    const cs = getComputedStyle(el)
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue
    const rect = el.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) continue
    if (!state.saved.has(el)) {
      state.saved.add(el)
      state.styles.push([el, el.getAttribute('style')])
    }
    if (cs.position === 'fixed') {
      el.style.setProperty('position', 'absolute', 'important')
      el.style.setProperty('top', `${rect.top + window.scrollY}px`, 'important')
      el.style.setProperty('left', `${rect.left + window.scrollX}px`, 'important')
      el.style.setProperty('right', 'auto', 'important')
      el.style.setProperty('bottom', 'auto', 'important')
      el.style.setProperty('width', `${rect.width}px`, 'important')
      el.style.setProperty('height', `${rect.height}px`, 'important')
    } else {
      el.style.setProperty('position', 'static', 'important')
    }
    changed += 1
  }
  return changed
}

export async function pageExpandContainers(options: {
  maxContainers: number
  maxExtraHeight: number
  maxExtraWidth: number
  budgetMs: number
}): Promise<unknown> {
  const KEY = '__fullshot_state__'
  const state = (window as any)[KEY]
  if (!state) return { expanded: 0, skipped: [] }
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const skipped: string[] = []

  const candidates: Array<{ id: number; el: HTMLElement; dy: number; dx: number }> = []
  for (const [id, el] of state.els as Map<number, Element>) {
    if (!(el instanceof HTMLElement) || !el.isConnected) continue
    if (el.tagName === 'IFRAME' || el === document.documentElement || el === document.body) continue
    const cs = getComputedStyle(el)
    const yScroll = /(auto|scroll|overlay)/.test(cs.overflowY)
    const xScroll = /(auto|scroll|overlay)/.test(cs.overflowX)
    if (!yScroll && !xScroll) continue
    const dy = yScroll ? el.scrollHeight - el.clientHeight : 0
    const dx = xScroll ? el.scrollWidth - el.clientWidth : 0
    if (dy < 8 && dx < 8) continue
    if (el.clientHeight < 12 || el.clientWidth < 12) continue
    candidates.push({ id, el, dy, dx })
  }

  candidates.sort((a, b) => b.dy + b.dx - (a.dy + a.dx))
  const selected = candidates.slice(0, options.maxContainers)
  const startedAt = performance.now()

  for (const item of selected) {
    if (performance.now() - startedAt > options.budgetMs) {
      skipped.push('시간 예산 초과')
      break
    }
    const { el, dy, dx } = item
    if (dy > options.maxExtraHeight || dx > options.maxExtraWidth) {
      skipped.push(`${el.tagName.toLowerCase()} (+${dy}px / +${dx}px)`)
      continue
    }
    if (!state.saved.has(el)) {
      state.saved.add(el)
      state.styles.push([el, el.getAttribute('style')])
    }
    if (dy >= 8) {
      el.style.setProperty('overflow-y', 'visible', 'important')
      el.style.setProperty('height', `${el.scrollHeight}px`, 'important')
      el.style.setProperty('max-height', 'none', 'important')
    }
    if (dx >= 8) {
      el.style.setProperty('overflow-x', 'visible', 'important')
      el.style.setProperty('width', `${el.scrollWidth}px`, 'important')
      el.style.setProperty('max-width', 'none', 'important')
    }
  }

  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false
    for (const item of selected) {
      const el = item.el
      if (!el.isConnected || !el.style) continue
      if (item.dy >= 8) {
        const target = el.scrollHeight
        const current = parseFloat(el.style.height) || 0
        if (target > current + 2) {
          el.style.setProperty('height', `${target}px`, 'important')
          el.style.setProperty('max-height', 'none', 'important')
          changed = true
        }
      }
      if (item.dx >= 8) {
        const target = el.scrollWidth
        const current = parseFloat(el.style.width) || 0
        if (target > current + 2) {
          el.style.setProperty('width', `${target}px`, 'important')
          el.style.setProperty('max-width', 'none', 'important')
          changed = true
        }
      }
    }
    if (!changed) break
    await sleep(60)
  }

  return { expanded: selected.length, skipped }
}

export function pageUnlockScroll(): number {
  const state = (window as any).__fullshot_state__
  if (!state) return 0
  const targets = [document.documentElement, document.body]
  let changed = 0
  for (const el of targets) {
    if (!el) continue
    const cs = getComputedStyle(el)
    const hasOverflow = el.scrollHeight > el.clientHeight + 4
    if (!hasOverflow) continue
    const locked =
      cs.overflowY === 'hidden' ||
      cs.overflowY === 'clip' ||
      cs.position === 'fixed' ||
      cs.height === '100%'
    if (!locked) continue
    if (!state.saved.has(el)) {
      state.saved.add(el)
      state.styles.push([el, el.getAttribute('style')])
    }
    el.style.setProperty('overflow-y', 'visible', 'important')
    el.style.setProperty('overflow-x', 'visible', 'important')
    el.style.setProperty('height', 'auto', 'important')
    el.style.setProperty('max-height', 'none', 'important')
    if (cs.position === 'fixed') el.style.setProperty('position', 'static', 'important')
    changed += 1
  }
  return changed
}

export function pageRestore(): boolean {
  const KEY = '__fullshot_state__'
  const state = (window as any)[KEY]
  if (state) {
    for (const entry of state.styles as Array<[Element, string | null]>) {
      const el = entry[0]
      const original = entry[1]
      try {
        if (!el || !el.isConnected) continue
        if (original === null) el.removeAttribute('style')
        else el.setAttribute('style', original)
      } catch {
        // ignore
      }
    }
    for (const entry of state.scrollTops as Array<[HTMLElement, number]>) {
      try {
        if (entry[0] && entry[0].isConnected) entry[0].scrollTop = entry[1]
      } catch {
        // ignore
      }
    }
    try {
      window.scrollTo(state.scroll.x || 0, state.scroll.y || 0)
    } catch {
      // ignore
    }
    try {
      delete (window as any)[KEY]
    } catch {
      // ignore
    }
  }
  const style = document.getElementById('__fullshot_style')
  if (style) style.remove()
  document.documentElement.style.removeProperty('scroll-behavior')
  return true
}

export function pageElementRect(id: number): unknown {
  const state = (window as any).__fullshot_state__
  const el = state?.els?.get(id) as HTMLElement | undefined
  if (!el || !el.isConnected) return null
  const rect = el.getBoundingClientRect()
  return {
    x: rect.left + window.scrollX,
    y: rect.top + window.scrollY,
    width: rect.width,
    height: rect.height
  }
}

export function pageSetScroll(id: number, top: number): number {
  const state = (window as any).__fullshot_state__
  const el = state?.els?.get(id) as HTMLElement | undefined
  if (!el || !el.isConnected) return -1
  el.scrollTop = top
  return el.scrollTop
}

export function pageElementScrollSize(id: number): unknown {
  const state = (window as any).__fullshot_state__
  const el = state?.els?.get(id) as HTMLElement | undefined
  if (!el || !el.isConnected) return null
  return {
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth
  }
}

export async function pageScrollFrame(waitMs: number): Promise<number> {
  const doc = document.documentElement
  const body = document.body
  const height = Math.max(doc.scrollHeight, body ? body.scrollHeight : 0)
  const viewportHeight = window.innerHeight || 600
  const originalY = window.scrollY
  const step = Math.max(200, Math.floor(viewportHeight * 0.9))
  const steps = Math.min(20, Math.max(1, Math.ceil(height / step)))
  for (let i = 1; i <= steps; i += 1) {
    window.scrollTo(0, Math.min(height, i * step))
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }
  window.scrollTo(0, originalY)
  return height
}

export function pageOriginScroll(): string {
  return `(() => { window.scrollTo(0, 0); return true })()`
}
