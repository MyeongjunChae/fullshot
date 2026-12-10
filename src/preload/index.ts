import { contextBridge, ipcRenderer } from 'electron'
import type {
  CaptureOptions,
  CaptureProgress,
  CaptureResult,
  FullshotApi,
  PageState
} from '../shared/types'

const api: FullshotApi = {
  navigate: (url: string) => ipcRenderer.invoke('browser:navigate', url),
  back: () => ipcRenderer.invoke('browser:back'),
  forward: () => ipcRenderer.invoke('browser:forward'),
  reload: () => ipcRenderer.invoke('browser:reload'),
  stop: () => ipcRenderer.invoke('browser:stop'),
  capture: (options: CaptureOptions) => ipcRenderer.invoke('capture:start', options) as Promise<CaptureResult>,
  cancel: () => ipcRenderer.invoke('capture:cancel'),
  save: (result: CaptureResult) => ipcRenderer.invoke('capture:save', result) as Promise<string[] | null>,
  copy: () => ipcRenderer.invoke('capture:copy') as Promise<boolean>,
  setPageVisible: (visible: boolean) => ipcRenderer.invoke('ui:pageVisible', visible),
  onPageState: (callback: (state: PageState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: PageState): void => callback(state)
    ipcRenderer.on('page:state', listener)
    return () => ipcRenderer.removeListener('page:state', listener)
  },
  onProgress: (callback: (progress: CaptureProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: CaptureProgress): void =>
      callback(progress)
    ipcRenderer.on('capture:progress', listener)
    return () => ipcRenderer.removeListener('capture:progress', listener)
  }
}

contextBridge.exposeInMainWorld('api', api)
