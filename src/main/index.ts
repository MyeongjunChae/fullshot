import {
  app,
  BrowserWindow,
  WebContentsView,
  session,
  protocol,
  ipcMain,
  dialog,
  clipboard,
  nativeImage,
  Menu,
  shell
} from 'electron'
import { promises as fs } from 'node:fs'
import { join, parse as parsePath } from 'node:path'
import type { CaptureOptions, CapturePart, CaptureResult, PageState } from '../shared/types'
import { DEFAULT_CAPTURE_OPTIONS } from '../shared/types'
import { CaptureEngine, type CancelToken } from './capture/engine'

const TOOLBAR_HEIGHT = 60
const PARTITION = 'persist:fullshot'
const SMOKE_TEST = process.argv.includes('--smoke-test')
const ANALYZE_ONLY = process.argv.includes('--analyze')
const RAW_MODE = process.argv.includes('--raw')
const CAPTURE_URL_ARG = process.argv
  .find((arg) => arg.startsWith('--url='))
  ?.slice('--url='.length)
  .trim()

const WELCOME_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8" />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: radial-gradient(1200px 600px at 50% -10%, #1a2233, #0b0d12 60%);
    color: #e6ebf5; font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  .card { max-width: 680px; padding: 48px 40px; }
  h1 { margin: 0 0 8px; font-size: 34px; letter-spacing: -0.5px; }
  h1 span { color: #6ea8ff; }
  p.lead { margin: 0 0 28px; color: #9aa6bb; font-size: 15px; line-height: 1.7; }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 12px; }
  li { display: flex; gap: 12px; padding: 14px 16px; border: 1px solid #232a38; border-radius: 12px; background: #11141b; }
  li b { color: #cfe0ff; font-weight: 600; }
  li small { display: block; color: #8591a6; margin-top: 3px; line-height: 1.5; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #6ea8ff; margin-top: 7px; flex: none; box-shadow: 0 0 12px #6ea8ff; }
  kbd { padding: 1px 6px; border-radius: 5px; border: 1px solid #333c4e; background: #1a1f2a; font-size: 12px; }
</style></head>
<body><div class="card">
  <h1>Full<span>shot</span></h1>
  <p class="lead">주소창에 URL을 입력하고 <kbd>Enter</kbd>. 상단의 <b>캡쳐</b> 버튼을 누르면
  화면 밖 영역까지 한 번에 저장합니다.</p>
  <ul>
    <li><span class="dot"></span><div><b>내부 스크롤 펼치기</b><small>overflow:auto 영역을 실제 높이로 확장해 전부 담습니다.</small></div></li>
    <li><span class="dot"></span><div><b>iframe 내부까지</b><small>cross-origin iframe도 CDP로 측정하고 확장합니다.</small></div></li>
    <li><span class="dot"></span><div><b>가상화 리스트</b><small>화면에만 존재하는 항목을 스크롤하며 수집해 합성합니다.</small></div></li>
    <li><span class="dot"></span><div><b>16,000px 초과</b><small>안전 한도를 넘으면 타일로 나눠 촬영 후 이어 붙입니다.</small></div></li>
  </ul>
</div></body></html>`

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'fullshot',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
])

app.commandLine.appendSwitch('force-color-profile', 'srgb')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

let mainWindow: BrowserWindow | null = null
let pageView: WebContentsView | null = null
let pageVisible = true
let captureToken: CancelToken | null = null
const previewMap = new Map<string, { path: string; mime: string }>()
let lastCapture: {
  id: string
  format: 'png' | 'jpeg'
  result: CaptureResult
  parts: Array<{
    buffer: Buffer
    format: 'png' | 'jpeg'
    tempPath: string
    previewPath: string
    previewMime: string
  }>
} | null = null
const PREVIEW_WIDTH = 800

function layout(): void {
  if (!mainWindow || !pageView) return
  const [width, height] = mainWindow.getContentSize()
  if (!pageVisible) {
    pageView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: 0, height: 0 })
    return
  }
  pageView.setBounds({
    x: 0,
    y: TOOLBAR_HEIGHT,
    width,
    height: Math.max(0, height - TOOLBAR_HEIGHT)
  })
}

function sendPageState(): void {
  if (!mainWindow || !pageView) return
  const wc = pageView.webContents
  const url = wc.getURL()
  const state: PageState = {
    url: url.startsWith('data:') ? '' : url,
    title: wc.getTitle(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    loading: wc.isLoading()
  }
  mainWindow.webContents.send('page:state', state)
}

function normalizeUrl(input: string): string {
  const value = String(input ?? '').trim()
  if (!value) return ''
  if (/^(https?|file|about|data|view-source):/i.test(value)) return value
  if (/^[\w.-]+:\d+(\/|$)/.test(value)) return `http://${value}`
  if (/^localhost(\/|$)/i.test(value)) return `http://${value}`
  if (/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)(:\d+)?(\/|$)/.test(value)) {
    return `http://${value}`
  }
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(value)) return `https://${value}`
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: 'Fullshot',
    backgroundColor: '#0b0d12',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('resize', layout)
  mainWindow.on('closed', () => {
    pageView = null
    mainWindow = null
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createPageView(): void {
  if (!mainWindow) return
  pageView = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  })
  mainWindow.contentView.addChildView(pageView)
  const wc = pageView.webContents
  wc.setBackgroundThrottling(false)

  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      void wc.loadURL(url).catch(() => undefined)
    } else {
      void shell.openExternal(url).catch(() => undefined)
    }
    return { action: 'deny' }
  })

  wc.on('did-start-loading', sendPageState)
  wc.on('did-stop-loading', sendPageState)
  wc.on('did-navigate', sendPageState)
  wc.on('did-navigate-in-page', sendPageState)
  wc.on('page-title-updated', sendPageState)
  wc.on('dom-ready', sendPageState)

  wc.on('context-menu', (_event, params) => {
    if (!mainWindow) return
    const menu = Menu.buildFromTemplate([
      {
        label: '뒤로',
        enabled: wc.navigationHistory.canGoBack(),
        click: () => wc.navigationHistory.goBack()
      },
      {
        label: '앞으로',
        enabled: wc.navigationHistory.canGoForward(),
        click: () => wc.navigationHistory.goForward()
      },
      { label: '새로고침', click: () => wc.reload() },
      { type: 'separator' },
      { label: '요소 검사', click: () => wc.inspectElement(params.x, params.y) }
    ])
    menu.popup({ window: mainWindow })
  })

  layout()
  if (!SMOKE_TEST && !CAPTURE_URL_ARG) {
    void wc
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(WELCOME_HTML)}`)
      .catch(() => undefined)
  }
}

async function startCapture(options: CaptureOptions): Promise<CaptureResult> {
  if (!mainWindow || !pageView) throw new Error('브라우저 창이 준비되지 않았습니다.')
  if (captureToken) throw new Error('이미 캡쳐가 진행 중입니다.')

  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  pageVisible = true
  layout()

  const wc = pageView.webContents
  if (wc.isDevToolsOpened()) {
    wc.closeDevTools()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }

  const token: CancelToken = { cancelled: false }
  captureToken = token
  const engine = new CaptureEngine(wc)
  const onProgress = (progress: { percent: number; phase: string; message: string }): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('capture:progress', progress)
    }
  }
  const navigationGuard = (
    _event: Electron.Event,
    _url: string,
    _isInPlace: boolean,
    isMainFrame: boolean
  ): void => {
    if (isMainFrame && captureToken === token) token.cancelled = true
  }

  wc.on('did-start-navigation', navigationGuard)

  try {
    const output = await engine.run(options, onProgress, token)
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const multi = output.parts.length > 1
    const stored: Array<{
      buffer: Buffer
      format: 'png' | 'jpeg'
      tempPath: string
      previewPath: string
      previewMime: string
    }> = []
    const captureParts: CapturePart[] = []
    let totalBytes = 0

    for (let index = 0; index < output.parts.length; index += 1) {
      const part = output.parts[index]!
      const extension = part.format === 'jpeg' ? 'jpg' : 'png'
      const key = multi ? `${id}-${index + 1}` : id
      const tempPath = join(app.getPath('temp'), `fullshot-${key}.${extension}`)
      await fs.writeFile(tempPath, part.png)
      totalBytes += part.png.length

      // 미리보기는 화면 표시용으로 축소해 메모리 사용을 억제한다.
      let previewPath = tempPath
      let previewMime = part.format === 'jpeg' ? 'image/jpeg' : 'image/png'
      try {
        const image = nativeImage.createFromBuffer(part.png)
        if (!image.isEmpty() && image.getSize().width > PREVIEW_WIDTH) {
          const preview = image.resize({ width: PREVIEW_WIDTH, quality: 'good' }).toPNG()
          if (preview.length > 0) {
            previewPath = join(app.getPath('temp'), `fullshot-${key}-preview.png`)
            await fs.writeFile(previewPath, preview)
            previewMime = 'image/png'
          }
        }
      } catch {
        // 미리보기 축소 실패 시 원본을 그대로 사용한다.
      }

      stored.push({ buffer: part.png, format: part.format, tempPath, previewPath, previewMime })
      captureParts.push({
        id: key,
        previewUrl: `fullshot://preview/${key}`,
        pixelWidth: part.pixelWidth,
        pixelHeight: part.pixelHeight,
        bytes: part.png.length
      })
    }

    if (lastCapture) {
      for (const part of lastCapture.parts) {
        await fs.unlink(part.tempPath).catch(() => undefined)
        if (part.previewPath !== part.tempPath) {
          await fs.unlink(part.previewPath).catch(() => undefined)
        }
      }
    }
    previewMap.clear()
    for (let index = 0; index < captureParts.length; index += 1) {
      const item = stored[index]!
      previewMap.set(captureParts[index]!.id, {
        path: item.previewPath,
        mime: item.previewMime
      })
    }

    const result: CaptureResult = {
      id,
      previewUrl: captureParts[0]!.previewUrl,
      parts: captureParts,
      width: output.width,
      height: output.height,
      pixelWidth: output.pixelWidth,
      pixelHeight: output.pixelHeight,
      format: output.format,
      bytes: totalBytes,
      stats: output.stats,
      warnings: output.warnings
    }
    lastCapture = { id, format: output.format, result, parts: stored }
    return result
  } finally {
    wc.removeListener('did-start-navigation', navigationGuard)
    if (captureToken === token) captureToken = null
  }
}

function defaultFileName(): string {
  let host = 'page'
  try {
    const url = new URL(pageView?.webContents.getURL() ?? '')
    host = url.hostname.replace(/[^\w.-]+/g, '-') || 'page'
  } catch {
    // ignore
  }
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const extension = lastCapture?.format === 'jpeg' ? 'jpg' : 'png'
  return `fullshot-${host}-${stamp}.${extension}`
}

async function saveCapture(result: CaptureResult): Promise<string[] | null> {
  if (!lastCapture || lastCapture.id !== result.id || !mainWindow) {
    throw new Error('저장할 캡쳐가 없습니다.')
  }
  const extension = lastCapture.format === 'jpeg' ? 'jpg' : 'png'
  const dialogResult = await dialog.showSaveDialog(mainWindow, {
    title: '캡쳐 저장',
    defaultPath: join(app.getPath('pictures'), defaultFileName()),
    filters: [
      {
        name: extension === 'jpg' ? 'JPEG 이미지' : 'PNG 이미지',
        extensions: [extension]
      },
      { name: '모든 파일', extensions: ['*'] }
    ]
  })
  if (dialogResult.canceled || !dialogResult.filePath) return null

  if (lastCapture.parts.length === 1) {
    await fs.writeFile(dialogResult.filePath, lastCapture.parts[0]!.buffer)
    return [dialogResult.filePath]
  }

  const parsed = parsePath(dialogResult.filePath)
  const written: string[] = []
  for (let index = 0; index < lastCapture.parts.length; index += 1) {
    const part = lastCapture.parts[index]!
    const partExtension = part.format === 'jpeg' ? 'jpg' : 'png'
    const fileName = `${parsed.name}-${index + 1}.${partExtension}`
    const filePath = join(parsed.dir, fileName)
    await fs.writeFile(filePath, part.buffer)
    written.push(filePath)
  }
  return written
}

function registerIpc(): void {
  ipcMain.handle('browser:navigate', async (_event, input: string) => {
    if (!pageView) return
    const url = normalizeUrl(input)
    if (!url) return
    pageVisible = true
    layout()
    await pageView.webContents.loadURL(url)
  })

  ipcMain.handle('browser:back', () => {
    if (pageView?.webContents.navigationHistory.canGoBack()) {
      pageView.webContents.navigationHistory.goBack()
    }
  })

  ipcMain.handle('browser:forward', () => {
    if (pageView?.webContents.navigationHistory.canGoForward()) {
      pageView.webContents.navigationHistory.goForward()
    }
  })

  ipcMain.handle('browser:reload', () => {
    pageView?.webContents.reload()
  })

  ipcMain.handle('browser:stop', () => {
    pageView?.webContents.stop()
  })

  ipcMain.handle('ui:pageVisible', (_event, visible: boolean) => {
    pageVisible = Boolean(visible)
    layout()
    return true
  })

  ipcMain.handle('capture:start', (_event, options: CaptureOptions) => startCapture(options))
  ipcMain.handle('capture:cancel', () => {
    if (captureToken) captureToken.cancelled = true
    return true
  })

  ipcMain.handle('capture:save', (_event, result: CaptureResult) => saveCapture(result))

  ipcMain.handle('capture:copy', () => {
    if (!lastCapture || lastCapture.parts.length === 0) return false
    const image = nativeImage.createFromBuffer(lastCapture.parts[0]!.buffer)
    if (image.isEmpty()) return false
    clipboard.writeImage(image)
    return true
  })
}

function registerPreviewProtocol(): void {
  protocol.handle('fullshot', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'preview') {
        return new Response('Not found', { status: 404 })
      }
      const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      const entry = previewMap.get(key)
      if (!entry) {
        return new Response('Not found', { status: 404 })
      }
      const data = await fs.readFile(entry.path)
      return new Response(new Uint8Array(data), {
        headers: {
          'content-type': entry.mime,
          'cache-control': 'no-store'
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

function configurePageSession(): void {
  const pageSession = session.fromPartition(PARTITION)
  pageSession.setUserAgent(
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
  )
  pageSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
}

app.whenReady().then(() => {
  configurePageSession()
  registerPreviewProtocol()
  registerIpc()
  createWindow()
  createPageView()

  if (SMOKE_TEST || CAPTURE_URL_ARG) {
    void runSmokeTest()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
      createPageView()
    }
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', () => {
  if (lastCapture) {
    for (const part of lastCapture.parts) {
      void fs.unlink(part.tempPath).catch(() => undefined)
      if (part.previewPath !== part.tempPath) {
        void fs.unlink(part.previewPath).catch(() => undefined)
      }
    }
  }
})

async function runSmokeTest(): Promise<void> {
  if (!pageView || !mainWindow) return
  const targetUrl = CAPTURE_URL_ARG
  try {
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    mainWindow.show()
    mainWindow.focus()
    mainWindow.moveTop()
    await new Promise((resolve) => setTimeout(resolve, 800))

    if (targetUrl) {
      await pageView.webContents.loadURL(targetUrl)
    } else {
      await pageView.webContents.loadFile(join(app.getAppPath(), 'test', 'smoke.html'))
    }
    // 네트워크/이미지 로딩이 끝날 시간을 넉넉히 준다.
    await new Promise((resolve) => setTimeout(resolve, targetUrl ? 6000 : 1500))

    if (ANALYZE_ONLY) {
      const info = await pageView.webContents.executeJavaScript(
        `(() => {
          const all = [...document.querySelectorAll('*')]
          const scrollables = all
            .filter((el) => {
              const cs = getComputedStyle(el)
              return /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 8
            })
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              cls: (el.className && String(el.className).slice(0, 60)) || '',
              id: el.id || '',
              scrollH: el.scrollHeight,
              clientH: el.clientHeight
            }))
            .sort((a, b) => b.scrollH - a.scrollH)
            .slice(0, 20)
          return {
            url: location.href,
            title: document.title,
            docHeight: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
            bodyHeight: document.body ? document.body.scrollHeight : 0,
            viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
            imgCount: document.images.length,
            iframes: document.querySelectorAll('iframe').length,
            scrollables
          }
        })()`,
        true
      )
      console.log('PAGE_INFO ' + JSON.stringify(info))
      app.quit()
      return
    }

    const options = RAW_MODE
      ? {
          ...DEFAULT_CAPTURE_OPTIONS,
          autoScroll: false,
          expandContainers: false,
          expandIframes: false,
          defix: false,
          captureVirtualized: false,
          maxPixels: 300_000_000
        }
      : { ...DEFAULT_CAPTURE_OPTIONS, maxPixels: 300_000_000 }

    const engine = new CaptureEngine(pageView.webContents)
    const output = await engine.run(options, () => undefined, { cancelled: false })
    const outDir = join(app.getAppPath(), 'test-output')
    await fs.mkdir(outDir, { recursive: true })
    const baseName = targetUrl ? 'capture' : 'smoke'
    const files: string[] = []
    for (let index = 0; index < output.parts.length; index += 1) {
      const part = output.parts[index]!
      const extension = part.format === 'jpeg' ? 'jpg' : 'png'
      const fileName =
        output.parts.length > 1 ? `${baseName}-${index + 1}.${extension}` : `${baseName}.${extension}`
      await fs.writeFile(join(outDir, fileName), part.png)
      files.push(fileName)
    }
    console.log(
      'SMOKE_RESULT ' +
        JSON.stringify({
          url: targetUrl ?? 'test/smoke.html',
          files,
          parts: output.parts.map((part) => ({
            width: part.pixelWidth,
            height: part.pixelHeight,
            bytes: part.png.length
          })),
          width: output.width,
          height: output.height,
          pixelWidth: output.pixelWidth,
          pixelHeight: output.pixelHeight,
          format: output.format,
          stats: output.stats,
          warnings: output.warnings
        })
    )
  } catch (error) {
    console.error('SMOKE_FAILED', error)
    process.exitCode = 1
  } finally {
    app.quit()
  }
}
