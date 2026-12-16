import { useRef, useState } from 'react'
import { ApiError } from '../projects/api'
import { completeUpload, initiateUpload, putFile, type UploadStart } from './api'
import { useInvalidateDocuments } from './queries'

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

export type UploadItem = {
  id: number
  file: File
  phase: 'uploading' | 'finishing' | 'done' | 'error'
  progress: number | null
  message?: string
  /** What the user can do about an error. */
  retry?: 'complete' | 'restart'
  start?: UploadStart
}

/** The browser-side checks. The server stays the authority. */
export function checkFile(file: File): string | null {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
  if (!isPdf) return 'Only PDF files can be uploaded.'
  if (file.size < 1) return 'The file is empty.'
  if (file.size > MAX_UPLOAD_BYTES) return 'The file is larger than the 50 MB limit.'
  return null
}

export function useUploads(projectId: string) {
  const [items, setItems] = useState<UploadItem[]>([])
  const nextId = useRef(0)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const invalidate = useInvalidateDocuments(projectId)

  function patch(id: number, changes: Partial<UploadItem>) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...changes } : item)))
  }

  async function finish(item: UploadItem, start: UploadStart) {
    patch(item.id, { phase: 'finishing', progress: null, message: undefined, retry: undefined })
    try {
      await completeUpload(start.complete_url)
      patch(item.id, { phase: 'done' })
    } catch (error) {
      if (error instanceof ApiError && (error.status === 503 || error.status === 409)) {
        patch(item.id, { phase: 'error', message: error.message, retry: 'complete', start })
      } else if (error instanceof ApiError && error.status === 410) {
        patch(item.id, { phase: 'error', message: error.message, retry: 'restart' })
      } else {
        patch(item.id, { phase: 'error', message: messageOf(error) })
      }
    }
    await invalidate()
  }

  async function run(item: UploadItem) {
    patch(item.id, { phase: 'uploading', progress: 0, message: undefined, retry: undefined })
    let start: UploadStart
    try {
      start = await initiateUpload(projectId, item.file)
      await putFile(start, item.file, (fraction) => patch(item.id, { progress: fraction }))
    } catch (error) {
      patch(item.id, { phase: 'error', message: messageOf(error) })
      return
    }
    await finish(item, start)
  }

  function enqueue(task: () => Promise<void>) {
    queue.current = queue.current.then(task, task)
  }

  function add(files: File[]) {
    for (const file of files) {
      const item: UploadItem = { id: nextId.current++, file, phase: 'uploading', progress: 0 }
      const problem = checkFile(file)
      if (problem) {
        setItems((current) => [...current, { ...item, phase: 'error', progress: null, message: problem }])
        continue
      }
      setItems((current) => [...current, item])
      enqueue(() => run(item))
    }
  }

  function retry(item: UploadItem) {
    if (item.retry === 'complete' && item.start) {
      const start = item.start
      enqueue(() => finish(item, start))
    } else {
      enqueue(() => run(item))
    }
  }

  function dismiss(id: number) {
    setItems((current) => current.filter((item) => item.id !== id))
  }

  return { items, add, retry, dismiss }
}

export type Uploads = ReturnType<typeof useUploads>

function messageOf(error: unknown): string {
  return error instanceof ApiError ? error.message : 'The upload failed. Please try again.'
}
