import { request } from '../projects/api'

export type FieldType = 'string' | 'integer' | 'decimal' | 'boolean' | 'date'

/** PDF points from the top-left of the page at 0° rotation. */
export type BBox = { x: number; y: number; width: number; height: number }

export type Evidence = {
  page: number | null
  quote: string | null
  source: 'native' | 'ocr' | null
  bbox: BBox | null
  page_width: number | null
  page_height: number | null
}

/** A value as held by the form: text for most types, a boolean, or `null` for none. */
export type FieldValue = string | number | boolean | null

export type ReviewField = {
  id: string
  display_name: string
  type: FieldType
  required: boolean
  max_length: number | null
  suggestion: FieldValue
  confidence: string | null
  evidence: Evidence | null
  value: FieldValue
  edited: boolean
  missing: boolean
  error: { code: string; message: string } | null
}

export type Review = {
  document_id: string
  title: string
  file_name: string
  /** `null` until the first extraction finishes. `run.id` identifies a save; never show it. */
  run: {
    id: string
    extracted_at: string | null
    schema_id: string
    schema_name: string
    schema_version_number: number
  } | null
  revision: { revision_number: number; status: 'draft' | 'approved'; created_at: string } | null
  fields: ReviewField[]
  rerun: { status: 'queued' | 'processing' | 'failed'; percent: number; error: { code: string; message: string } | null } | null
  can_edit: boolean
}

export type SaveBody = {
  run_id: string
  base_revision_number: number
  values: Record<string, FieldValue>
}

const base = (projectId: string, documentId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}/review`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export function getReview(projectId: string, documentId: string, signal?: AbortSignal): Promise<Review> {
  return request(base(projectId, documentId), { signal })
}

export function saveDraft(projectId: string, documentId: string, body: SaveBody): Promise<Review> {
  return request(base(projectId, documentId), { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) })
}

export function approve(projectId: string, documentId: string, body: SaveBody): Promise<Review> {
  return request(`${base(projectId, documentId)}/approve`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  })
}

/** Starts a new extraction. Omit `schemaId` to use the latest version of the current schema. */
export function rerun(projectId: string, documentId: string, schemaId: string | null): Promise<Review> {
  return request(`${base(projectId, documentId)}/rerun`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ schema_id: schemaId }),
  })
}

export function getFileUrl(projectId: string, documentId: string): Promise<{ url: string; expires_in_seconds: number }> {
  return request(`${base(projectId, documentId)}/file`)
}
