import { request } from '../projects/api'

export const FIELD_TYPES = ['string', 'integer', 'decimal', 'boolean', 'date'] as const
export type FieldType = (typeof FIELD_TYPES)[number]

/** A saved field. `id` is a UUID assigned by the server; it never changes. */
export type SchemaField = {
  id: string
  display_name: string
  instructions: string
  type: FieldType
  required: boolean
  /** Strings only: the most characters a value may have. `null` means unrestricted (long text). */
  max_length: number | null
}

export type SchemaVersion = {
  id: string
  version_number: number
  fields: SchemaField[]
  created_at: string
}

export type Schema = {
  id: string
  name: string
  created_at: string
  updated_at: string
  latest_version: SchemaVersion
}

export type SchemaSummary = {
  id: string
  name: string
  latest_version_number: number
  field_count: number
  updated_at: string
}

export type SchemaPage = { items: SchemaSummary[]; next_cursor: string | null }

/** A field as sent when saving: existing fields keep their `id`, new ones have none. */
export type FieldDraft = Omit<SchemaField, 'id'> & { id?: string }

export type SchemaDraft = { name: string; fields: FieldDraft[] }

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/schemas`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const SCHEMA_SORTS = ['updated_at', 'name', 'version', 'fields'] as const
export type SchemaSort = (typeof SCHEMA_SORTS)[number]
export type SortOrder = 'asc' | 'desc'
/** The schema list's search, sort and page size. `q` matches part of the name. */
export type SchemaQuery = { q: string; sort: SchemaSort; order: SortOrder; limit: number }

export function listSchemas(
  projectId: string,
  query: SchemaQuery,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<SchemaPage> {
  const params = new URLSearchParams({ sort: query.sort, order: query.order, limit: String(query.limit) })
  if (query.q) params.set('q', query.q)
  if (cursor) params.set('cursor', cursor)
  return request(`${base(projectId)}?${params}`, { signal })
}

export function getSchema(projectId: string, schemaId: string, signal?: AbortSignal): Promise<Schema> {
  return request(`${base(projectId)}/${encodeURIComponent(schemaId)}`, { signal })
}

export function createSchema(projectId: string, draft: SchemaDraft): Promise<Schema> {
  return request(base(projectId), { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(draft) })
}

export function updateSchema(
  projectId: string,
  schemaId: string,
  baseVersionNumber: number,
  draft: SchemaDraft,
): Promise<Schema> {
  return request(`${base(projectId)}/${encodeURIComponent(schemaId)}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ base_version_number: baseVersionNumber, ...draft }),
  })
}

/** Permanently deletes a schema and its versions. 409 `schema_in_use` when a run used it. */
export function deleteSchema(projectId: string, schemaId: string): Promise<void> {
  return request(`${base(projectId)}/${encodeURIComponent(schemaId)}`, { method: 'DELETE' })
}
