import { ApiError, request } from '../projects/api'

export type DocumentStatus = 'pending_upload' | 'ready' | 'rejected' | 'expired'
export const DOCUMENT_STATUSES: DocumentStatus[] = ['pending_upload', 'ready', 'rejected', 'expired']

export type DocumentItem = {
  id: string
  title: string
  created_at: string
  /** A finished extraction exists, so the review page has values to show. */
  review_available: boolean
  latest_version: {
    id: string
    version_number: number
    status: DocumentStatus
    original_filename: string
    size_bytes: number
    rejection: { code: string; message: string } | null
    created_at: string
  }
}

export type DocumentPage = { items: DocumentItem[]; next_cursor: string | null }

export type SortField = 'uploaded_at' | 'title' | 'size'
export type SortOrder = 'asc' | 'desc'

export type DocumentQuery = {
  q: string
  status: DocumentStatus[]
  from: string
  to: string
  sort: SortField
  order: SortOrder
  limit: number
}

export type UploadStart = {
  document_id: string
  version_id: string
  upload_url: string
  upload_headers: Record<string, string>
  complete_url: string
}

export function listDocuments(
  projectId: string,
  query: DocumentQuery,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<DocumentPage> {
  const params = new URLSearchParams({
    sort: query.sort,
    order: query.order,
    limit: String(query.limit),
  })
  if (query.q) params.set('q', query.q)
  if (query.status.length) params.set('status', query.status.join(','))
  if (query.from) params.set('uploaded_from', query.from)
  if (query.to) params.set('uploaded_to', query.to)
  if (cursor) params.set('cursor', cursor)
  return request(`/api/projects/${encodeURIComponent(projectId)}/documents?${params}`, { signal })
}

export function initiateUpload(
  projectId: string,
  file: { name: string; size: number },
): Promise<UploadStart> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename: file.name,
      size_bytes: file.size,
      content_type: 'application/pdf',
    }),
  })
}

export function completeUpload(completeUrl: string): Promise<DocumentItem> {
  return request(completeUrl, { method: 'POST' })
}

export function deleteDocument(projectId: string, documentId: string): Promise<void> {
  return request(
    `/api/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}`,
    { method: 'DELETE' },
  )
}

/** PUTs the file straight to storage. XHR is used for upload progress events. */
export function putFile(
  start: UploadStart,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', start.upload_url)
    for (const [name, value] of Object.entries(start.upload_headers)) {
      xhr.setRequestHeader(name, value)
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total)
    }
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new ApiError(xhr.status, null, 'The file could not be uploaded.'))
    xhr.onerror = () => reject(new ApiError(0, null, 'The file could not be uploaded.'))
    xhr.send(file)
  })
}

