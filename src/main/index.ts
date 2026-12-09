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
import { join } from 'node:path'
import type { CaptureOptions, CaptureResult, PageState } from '../shared/types'
import { DEFAULT_CAPTURE_OPTIONS } from '../shared/types'
import { CaptureEngine, type CancelToken } from './capture/engine'

const TOOLBAR_HEIGHT = 60
const PARTITION = 'persist:fullshot'
const SMOKE_TEST = process.argv.includes('--smoke-test')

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
let previewPath: string | null = null
let previewMime = 'image/png'
let lastCapture: {
  id: string
  buffer: Buffer
  format: 'png' | 'jpeg'
  result: CaptureResult
  tempPath: string
} | null = null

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
  void wc
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(WELCOME_HTML)}`)
    .catch(() => undefined)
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
    const extension = output.format === 'jpeg' ? 'jpg' : 'png'
    const tempPath = join(app.getPath('temp'), `fullshot-${id}.${extension}`)
    await fs.writeFile(tempPath, output.png)

    if (lastCapture) {
      await fs.unlink(lastCapture.tempPath).catch(() => undefined)
    }
    previewPath = tempPath
    previewMime = output.format === 'jpeg' ? 'image/jpeg' : 'image/png'

    const result: CaptureResult = {
      id,
      previewUrl: `fullshot://preview/${id}.${extension}`,
      width: output.width,
      height: output.height,
      pixelWidth: output.pixelWidth,
      pixelHeight: output.pixelHeight,
      format: output.format,
      bytes: output.png.length,
      stats: output.stats,
      warnings: output.warnings
    }
    lastCapture = { id, buffer: output.png, format: output.format, result, tempPath }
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

async function saveCapture(result: CaptureResult): Promise<string | null> {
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
  await fs.writeFile(dialogResult.filePath, lastCapture.buffer)
  return dialogResult.filePath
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
    if (!lastCapture) return false
    const image = nativeImage.createFromBuffer(lastCapture.buffer)
    if (image.isEmpty()) return false
    clipboard.writeImage(image)
    return true
  })
}

function registerPreviewProtocol(): void {
  protocol.handle('fullshot', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'preview' || !previewPath) {
        return new Response('Not found', { status: 404 })
      }
      const data = await fs.readFile(previewPath)
      return new Response(new Uint8Array(data), {
        headers: {
          'content-type': previewMime,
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

  if (SMOKE_TEST) {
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
    void fs.unlink(lastCapture.tempPath).catch(() => undefined)
  }
})

async function runSmokeTest(): Promise<void> {
  if (!pageView || !mainWindow) return
  try {
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    mainWindow.show()
    mainWindow.focus()
    mainWindow.moveTop()
    await new Promise((resolve) => setTimeout(resolve, 800))
    await pageView.webContents.loadFile(join(app.getAppPath(), 'test', 'smoke.html'))
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const engine = new CaptureEngine(pageView.webContents)
    const output = await engine.run(
      { ...DEFAULT_CAPTURE_OPTIONS, maxPixels: 200_000_000 },
      () => undefined,
      { cancelled: false }
    )
    const outDir = join(app.getAppPath(), 'test-output')
    await fs.mkdir(outDir, { recursive: true })
    await fs.writeFile(join(outDir, 'smoke.png'), output.png)
    console.log(
      'SMOKE_RESULT ' +
        JSON.stringify({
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
