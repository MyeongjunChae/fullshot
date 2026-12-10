export interface ScrollableInfo {
  id: number
  tag: string
  rect: { x: number; y: number; width: number; height: number }
  client: { width: number; height: number }
  scroll: { width: number; height: number }
  canX: boolean
  canY: boolean
  scrollTop: number
  scrollLeft: number
  virtualized: boolean
}

export interface IframeInfo {
  src: string
  rect: { x: number; y: number; width: number; height: number }
}

export interface FixedInfo {
  id: number
  position: string
  rect: { x: number; y: number; width: number; height: number }
}

export interface PageAnalysis {
  url: string
  title: string
  viewport: { width: number; height: number; dpr: number }
  document: { width: number; height: number }
  scrollables: ScrollableInfo[]
  iframes: IframeInfo[]
  fixed: FixedInfo[]
  nodeCount: number
  truncated: boolean
  warnings: string[]
}

export interface PageMeasure {
  width: number
  height: number
  viewport: { width: number; height: number }
  dpr: number
  scroll: { x: number; y: number }
  readyState: string
}

export interface ExpandResult {
  expanded: number
  skipped: string[]
}

export interface RegionShot {
  id: number
  png: Buffer
  width: number
  height: number
}

export interface RunPart {
  png: Buffer
  format: 'png' | 'jpeg'
  pixelWidth: number
  pixelHeight: number
}

export interface RunOutput {
  parts: RunPart[]
  format: 'png' | 'jpeg'
  width: number
  height: number
  pixelWidth: number
  pixelHeight: number
  stats: {
    mode: 'single' | 'tiled'
    tiles: number
    durationMs: number
    contentWidth: number
    contentHeight: number
    outputScale: number
    expandedContainers: number
    expandedIframes: number
    regions: number
  }
  warnings: string[]
}
