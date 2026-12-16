import type { DocumentStatus } from './api'

export const STATUS_LABELS: Record<DocumentStatus, string> = {
  pending_upload: 'Uploading',
  ready: 'Ready',
  rejected: 'Rejected',
  expired: 'Expired',
}

export const STATUS_COLORS: Record<DocumentStatus, 'default' | 'success' | 'error' | 'warning'> = {
  pending_upload: 'warning',
  ready: 'success',
  rejected: 'error',
  expired: 'default',
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
