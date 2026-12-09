import type { FullshotApi } from '../../shared/types'

declare global {
  interface Window {
    api: FullshotApi
  }
}

export {}
