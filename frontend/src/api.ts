// The dev server proxies /api to the backend (see vite.config.ts). In other
// environments set VITE_API_BASE_URL to the API's origin.
const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? ''

export type Readiness = {
  status: 'ok' | 'unavailable'
  checks: Record<string, 'ok' | 'unavailable'>
}

export async function fetchReadiness(signal?: AbortSignal): Promise<Readiness> {
  const response = await fetch(`${API_BASE_URL}/api/health/ready`, { signal })
  // 503 still carries a readiness body describing which check failed.
  if (response.ok || response.status === 503) {
    return (await response.json()) as Readiness
  }
  throw new Error(`Unexpected response from API: ${response.status}`)
}

export type RunStatus = 'queued' | 'processing' | 'ready_for_review' | 'failed' | 'canceled'

export type QueueRun = {
  run_id: string
  document_id: string
  document_title: string
  version_number: number
  filename: string
  status: RunStatus
  current_stage: string | null
  progress: { completed_stages: number; total_stages: number; percent: number }
  error: { code: string; message: string } | null
  review_ready: boolean
  can_retry: boolean
  retry_of_run_id: string | null
  retried_by_run_id: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

export type QueuePage = { items: QueueRun[]; next_cursor: string | null }

// Until authentication exists (DVB-39) the caller names the workspace and user.
export type Actor = { workspaceId: string; userId: string }

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function failure(response: Response): Promise<ApiError> {
  let message = `The request failed (${response.status}).`
  try {
    const body = (await response.json()) as { detail?: unknown }
    const detail = body.detail
    if (typeof detail === 'string') message = detail
    else if (detail && typeof detail === 'object' && 'message' in detail) {
      message = String((detail as { message: unknown }).message)
    }
  } catch {
    // Keep the generic message when the body is not JSON.
  }
  return new ApiError(message, response.status)
}

export async function fetchQueue(
  actor: Actor,
  options: { statuses?: RunStatus[]; limit?: number; cursor?: string | null },
  signal?: AbortSignal,
): Promise<QueuePage> {
  const params = new URLSearchParams({ workspace_id: actor.workspaceId, user_id: actor.userId })
  for (const status of options.statuses ?? []) params.append('status', status)
  if (options.limit) params.set('limit', String(options.limit))
  if (options.cursor) params.set('cursor', options.cursor)
  const response = await fetch(`${API_BASE_URL}/api/document-queue?${params}`, { signal })
  if (!response.ok) throw await failure(response)
  return (await response.json()) as QueuePage
}

// Safe to repeat: the API returns the run created by the first request.
export async function retryRun(actor: Actor, runId: string): Promise<{ id: string }> {
  const response = await fetch(`${API_BASE_URL}/api/extraction-runs/${runId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace_id: actor.workspaceId, user_id: actor.userId }),
  })
  if (!response.ok) throw await failure(response)
  return (await response.json()) as { id: string }
}
