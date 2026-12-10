import './style.css'
import {
  DEFAULT_CAPTURE_OPTIONS,
  type CaptureOptions,
  type CaptureResult
} from '../../shared/types'

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T

const urlInput = $<HTMLInputElement>('urlInput')
const backBtn = $<HTMLButtonElement>('backBtn')
const forwardBtn = $<HTMLButtonElement>('forwardBtn')
const reloadBtn = $<HTMLButtonElement>('reloadBtn')
const statusEl = $<HTMLSpanElement>('status')
const captureBtn = $<HTMLButtonElement>('captureBtn')
const optionsBtn = $<HTMLButtonElement>('optionsBtn')
const previewBtn = $<HTMLButtonElement>('previewBtn')
const progressBar = $<HTMLDivElement>('progressBar')

const overlay = $<HTMLDivElement>('overlay')
const optionsPanel = $<HTMLElement>('optionsPanel')
const previewPanel = $<HTMLElement>('previewPanel')
const previewList = $<HTMLDivElement>('previewList')
const previewMeta = $<HTMLParagraphElement>('previewMeta')
const previewWarnings = $<HTMLDivElement>('previewWarnings')
const previewScroll = document.querySelector('.preview-scroll') as HTMLDivElement

const optScale = $<HTMLSelectElement>('optScale')
const optFormat = $<HTMLSelectElement>('optFormat')
const optQuality = $<HTMLInputElement>('optQuality')
const qualityValue = $<HTMLElement>('qualityValue')
const qualityRow = $<HTMLElement>('qualityRow')
const optMaxSteps = $<HTMLInputElement>('optMaxSteps')
const optMaxPixels = $<HTMLInputElement>('optMaxPixels')
const optAutoScroll = $<HTMLInputElement>('optAutoScroll')
const optExpandContainers = $<HTMLInputElement>('optExpandContainers')
const optExpandIframes = $<HTMLInputElement>('optExpandIframes')
const optDefix = $<HTMLInputElement>('optDefix')
const optVirtualized = $<HTMLInputElement>('optVirtualized')

const STORAGE_KEY = 'fullshot.options.v1'
let capturing = false
let lastResult: CaptureResult | null = null
let options = loadOptions()
let statusTimer: number | undefined

function loadOptions(): CaptureOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_CAPTURE_OPTIONS }
    const parsed = JSON.parse(raw) as Partial<CaptureOptions>
    return {
      ...DEFAULT_CAPTURE_OPTIONS,
      ...parsed,
      scale: parsed.scale === 2 ? 2 : 1,
      format: parsed.format === 'jpeg' ? 'jpeg' : 'png'
    }
  } catch {
    return { ...DEFAULT_CAPTURE_OPTIONS }
  }
}

function saveOptions(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(options))
}

function syncForm(): void {
  optScale.value = String(options.scale)
  optFormat.value = options.format
  optQuality.value = String(options.quality)
  qualityValue.textContent = String(options.quality)
  optMaxSteps.value = String(options.maxScrollSteps)
  optMaxPixels.value = String(Math.round(options.maxPixels / 1_000_000))
  optAutoScroll.checked = options.autoScroll
  optExpandContainers.checked = options.expandContainers
  optExpandIframes.checked = options.expandIframes
  optDefix.checked = options.defix
  optVirtualized.checked = options.captureVirtualized
  updateQualityVisibility()
}

function updateQualityVisibility(): void {
  qualityRow.classList.toggle('hidden', optFormat.value !== 'jpeg')
}

function readForm(): CaptureOptions {
  const maxSteps = Number(optMaxSteps.value)
  const maxPixels = Number(optMaxPixels.value)
  return {
    ...options,
    scale: optScale.value === '2' ? 2 : 1,
    format: optFormat.value === 'jpeg' ? 'jpeg' : 'png',
    quality: Number(optQuality.value) || 90,
    maxScrollSteps: Number.isFinite(maxSteps) ? Math.min(2000, Math.max(10, Math.round(maxSteps))) : 240,
    maxPixels: (Number.isFinite(maxPixels) ? Math.min(500, Math.max(10, maxPixels)) : 120) * 1_000_000,
    autoScroll: optAutoScroll.checked,
    expandContainers: optExpandContainers.checked,
    expandIframes: optExpandIframes.checked,
    defix: optDefix.checked,
    captureVirtualized: optVirtualized.checked
  }
}

function setStatus(message: string, error = false): void {
  statusEl.textContent = message
  statusEl.title = message
  statusEl.classList.toggle('error', error)
  if (statusTimer) window.clearTimeout(statusTimer)
  if (error) {
    statusTimer = window.setTimeout(() => statusEl.classList.remove('error'), 6000)
  }
}

function setBusy(busy: boolean): void {
  capturing = busy
  captureBtn.textContent = busy ? '취소' : '캡쳐'
  captureBtn.classList.toggle('primary', !busy)
  captureBtn.classList.toggle('ghost', busy)
  optionsBtn.disabled = busy
  previewBtn.disabled = busy || !lastResult
  backBtn.disabled = busy || backBtn.dataset.enabled !== '1'
  forwardBtn.disabled = busy || forwardBtn.dataset.enabled !== '1'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

async function navigate(): Promise<void> {
  const value = urlInput.value.trim()
  if (!value) return
  setStatus('이동 중...')
  try {
    await window.api.navigate(value)
    urlInput.blur()
  } catch (error) {
    setStatus(cleanError(error), true)
  }
}

async function doCapture(): Promise<void> {
  if (capturing) {
    await window.api.cancel()
    setStatus('취소 요청...')
    return
  }
  if (!urlInput.value && !lastResult) {
    urlInput.focus()
    return
  }
  closeOverlay(false)
  setBusy(true)
  setStatus('캡쳐 준비...')
  progressBar.style.width = '0%'
  try {
    const result = await window.api.capture(options)
    lastResult = result
    previewBtn.disabled = false
    await showPreview(result)
  } catch (error) {
    const message = cleanError(error)
    setStatus(message, true)
  } finally {
    setBusy(false)
    window.setTimeout(() => {
      progressBar.style.width = '0%'
    }, 900)
  }
}

async function showPreview(result: CaptureResult): Promise<void> {
  previewList.innerHTML = ''
  const multi = result.parts.length > 1
  for (let index = 0; index < result.parts.length; index += 1) {
    const part = result.parts[index]!
    if (multi) {
      const label = document.createElement('div')
      label.className = 'part-label'
      label.textContent = `조각 ${index + 1} / ${result.parts.length}`
      previewList.appendChild(label)
    }
    const img = document.createElement('img')
    img.alt = multi ? `캡쳐 결과 ${index + 1}` : '캡쳐 결과'
    img.loading = 'lazy'
    img.decoding = 'async'
    img.src = `${part.previewUrl}?v=${result.id}`
    previewList.appendChild(img)
  }
  const dimensions = `${result.pixelWidth.toLocaleString()} × ${result.pixelHeight.toLocaleString()} px`
  const cssSize = `${result.width.toLocaleString()} × ${result.height.toLocaleString()} CSS px`
  const duration = `${(result.stats.durationMs / 1000).toFixed(1)}s`
  const mode = result.stats.mode === 'tiled' ? `타일 ${result.stats.tiles}개` : '단일 샷'
  const split = multi ? ` · ${result.parts.length}개 분할` : ''
  previewMeta.textContent = `${dimensions} · ${cssSize} · ${formatBytes(result.bytes)} · ${duration} · ${mode}${split}`
  previewWarnings.innerHTML = ''
  if (result.warnings.length > 0) {
    previewWarnings.classList.remove('hidden')
    for (const warning of result.warnings) {
      const line = document.createElement('div')
      line.textContent = warning
      previewWarnings.appendChild(line)
    }
  } else {
    previewWarnings.classList.add('hidden')
  }
  overlay.classList.remove('hidden')
  previewPanel.classList.remove('hidden')
  optionsPanel.classList.add('hidden')
  previewScroll.scrollTop = 0
  previewScroll.scrollLeft = 0
  await window.api.setPageVisible(false)
}

async function closePreview(): Promise<void> {
  overlay.classList.add('hidden')
  previewList.innerHTML = ''
  await window.api.setPageVisible(true)
}

async function openOptions(): Promise<void> {
  syncForm()
  overlay.classList.remove('hidden')
  optionsPanel.classList.remove('hidden')
  previewPanel.classList.add('hidden')
  await window.api.setPageVisible(false)
}

async function closeOptions(applyChanges: boolean): Promise<void> {
  if (applyChanges) {
    options = readForm()
    saveOptions()
  }
  overlay.classList.add('hidden')
  await window.api.setPageVisible(true)
}

function closeOverlay(restorePage: boolean): void {
  overlay.classList.add('hidden')
  previewList.innerHTML = ''
  if (restorePage) void window.api.setPageVisible(true)
}

window.api.onPageState((state) => {
  if (document.activeElement !== urlInput) {
    urlInput.value = state.url
  }
  backBtn.dataset.enabled = state.canGoBack ? '1' : '0'
  forwardBtn.dataset.enabled = state.canGoForward ? '1' : '0'
  backBtn.disabled = capturing || !state.canGoBack
  forwardBtn.disabled = capturing || !state.canGoForward
  document.title = state.title ? `${state.title} — Fullshot` : 'Fullshot'
})

window.api.onProgress((progress) => {
  progressBar.style.width = `${progress.percent}%`
  setStatus(`${progress.message} (${progress.percent}%)`)
})

urlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    void navigate()
  }
})

backBtn.addEventListener('click', () => void window.api.back())
forwardBtn.addEventListener('click', () => void window.api.forward())
reloadBtn.addEventListener('click', () => void window.api.reload())
captureBtn.addEventListener('click', () => void doCapture())
optionsBtn.addEventListener('click', () => void openOptions())
previewBtn.addEventListener('click', () => {
  if (lastResult) void showPreview(lastResult)
})

$('optionsClose').addEventListener('click', () => void closeOptions(true))
$('optionsApply').addEventListener('click', () => void closeOptions(true))
$('optionsReset').addEventListener('click', () => {
  options = { ...DEFAULT_CAPTURE_OPTIONS }
  syncForm()
  saveOptions()
})
$('previewClose').addEventListener('click', () => void closePreview())

$('saveBtn').addEventListener('click', async () => {
  if (!lastResult) return
  try {
    const files = await window.api.save(lastResult)
    if (files && files.length === 1) setStatus(`저장됨: ${files[0]}`)
    else if (files && files.length > 1) setStatus(`저장됨: ${files.length}개 조각 · ${files[0]} …`)
  } catch (error) {
    setStatus(cleanError(error), true)
  }
})

$('copyBtn').addEventListener('click', async () => {
  try {
    const copied = await window.api.copy()
    const multi = (lastResult?.parts.length ?? 1) > 1
    if (copied) {
      setStatus(multi ? '첫 번째 조각을 클립보드에 복사했습니다.' : '클립보드에 복사했습니다.')
    } else {
      setStatus('클립보드 복사에 실패했습니다.', true)
    }
  } catch (error) {
    setStatus(cleanError(error), true)
  }
})

optFormat.addEventListener('change', () => {
  updateQualityVisibility()
})
optQuality.addEventListener('input', () => {
  qualityValue.textContent = optQuality.value
})

window.addEventListener('keydown', (event) => {
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && event.key.toLowerCase() === 'l') {
    event.preventDefault()
    urlInput.focus()
    urlInput.select()
    return
  }
  if (modifier && event.shiftKey && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void doCapture()
    return
  }
  if (event.key === 'Escape' && !overlay.classList.contains('hidden')) {
    event.preventDefault()
    if (!previewPanel.classList.contains('hidden')) void closePreview()
    else void closeOptions(false)
  }
})

syncForm()
setStatus('준비')
