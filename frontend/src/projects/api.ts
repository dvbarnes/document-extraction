import { API_BASE_URL } from '../api'

export type Project = {
  id: string
  name: string
  description: string | null
  role: 'owner' | 'admin' | 'reviewer' | 'viewer'
  created_at: string
  updated_at: string
}

export type ProjectPage = { items: Project[]; next_cursor: string | null }

export type NewProject = { name: string; description?: string | null }

/** One FastAPI validation error entry (default 422 shape). */
export type ValidationIssue = { loc: (string | number)[]; msg: string }

export type FieldError = { path: string; code: string; message: string }

export class ApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly issues: ValidationIssue[]
  /** Field-specific errors from a `validation_failed` response. */
  readonly fieldErrors: FieldError[]

  constructor(
    status: number,
    code: string | null,
    message: string,
    issues: ValidationIssue[] = [],
    fieldErrors: FieldError[] = [],
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.issues = issues
    this.fieldErrors = fieldErrors
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    credentials: 'include',
    ...init,
    headers: { Accept: 'application/json', ...init?.headers },
  })
  if (response.status === 204) return undefined as T
  if (response.ok) return (await response.json()) as T

  let code: string | null = null
  let message = `Request failed with status ${response.status}`
  let issues: ValidationIssue[] = []
  let fieldErrors: FieldError[] = []
  try {
    const body = (await response.json()) as { detail?: unknown }
    if (Array.isArray(body.detail)) {
      issues = body.detail as ValidationIssue[]
    } else if (body.detail && typeof body.detail === 'object') {
      const detail = body.detail as { code?: string; message?: string; errors?: FieldError[] }
      code = detail.code ?? null
      fieldErrors = detail.errors ?? []
      message = detail.message ?? message
    }
  } catch {
    // The body was not JSON; keep the generic message.
  }
  throw new ApiError(response.status, code, message, issues, fieldErrors)
}

export function listProjects(cursor: string | null, signal?: AbortSignal): Promise<ProjectPage> {
  const params = new URLSearchParams({ limit: '25' })
  if (cursor) params.set('cursor', cursor)
  return request(`/api/projects?${params}`, { signal })
}

export function getProject(id: string, signal?: AbortSignal): Promise<Project> {
  return request(`/api/projects/${encodeURIComponent(id)}`, { signal })
}

export function createProject(project: NewProject): Promise<Project> {
  return request('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(project),
  })
}

export function deleteProject(id: string): Promise<void> {
  return request(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function updateProject(id: string, changes: NewProject): Promise<Project> {
  return request(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  })
}
