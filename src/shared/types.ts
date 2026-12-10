export type CaptureFormat = 'png' | 'jpeg'

export interface CaptureOptions {
  scale: 1 | 2
  format: CaptureFormat
  quality: number
  autoScroll: boolean
  expandContainers: boolean
  expandIframes: boolean
  defix: boolean
  captureVirtualized: boolean
  maxScrollSteps: number
  scrollWaitMs: number
  maxPixels: number
}

export const DEFAULT_CAPTURE_OPTIONS: CaptureOptions = {
  scale: 1,
  format: 'png',
  quality: 90,
  autoScroll: true,
  expandContainers: true,
  expandIframes: true,
  defix: true,
  captureVirtualized: true,
  maxScrollSteps: 240,
  scrollWaitMs: 120,
  maxPixels: 120_000_000
}

export interface PageState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

export interface CaptureProgress {
  percent: number
  phase: string
  message: string
}

export interface CaptureStats {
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

export interface CapturePart {
  id: string
  previewUrl: string
  pixelWidth: number
  pixelHeight: number
  bytes: number
}

export interface CaptureResult {
  id: string
  previewUrl: string
  parts: CapturePart[]
  width: number
  height: number
  pixelWidth: number
  pixelHeight: number
  format: CaptureFormat
  bytes: number
  stats: CaptureStats
  warnings: string[]
}

export interface FullshotApi {
  navigate(url: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  capture(options: CaptureOptions): Promise<CaptureResult>
  cancel(): Promise<void>
  save(result: CaptureResult): Promise<string[] | null>
  copy(): Promise<boolean>
  setPageVisible(visible: boolean): Promise<void>
  onPageState(callback: (state: PageState) => void): () => void
  onProgress(callback: (progress: CaptureProgress) => void): () => void
}
