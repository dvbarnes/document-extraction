import { request } from '../projects/api'

export const FIELD_TYPES = ['string', 'integer', 'decimal', 'boolean', 'date'] as const
export type FieldType = (typeof FIELD_TYPES)[number]

export type SchemaField = {
  key: string
  display_name: string
  instructions: string
  type: FieldType
  required: boolean
  allowed_values: string[]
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

export type SchemaDraft = { name: string; fields: SchemaField[] }

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/schemas`
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export function listSchemas(projectId: string, cursor: string | null, signal?: AbortSignal): Promise<SchemaPage> {
  const params = new URLSearchParams({ limit: '25' })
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
