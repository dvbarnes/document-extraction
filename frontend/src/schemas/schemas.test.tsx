import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp } from '../test-utils'
import type { Schema, SchemaField } from './api'
import { validateDraft } from './validation'

afterEach(() => vi.unstubAllGlobals())

const p = project(1)
const SCHEMAS = `/api/projects/${p.id}/schemas`

function schema(overrides: Partial<Schema> = {}): Schema {
  return {
    id: 's1',
    name: 'Invoice',
    created_at: '2026-12-16T10:00:00Z',
    updated_at: '2026-12-16T10:00:00Z',
    latest_version: {
      id: 'v1',
      version_number: 1,
      created_at: '2026-12-16T10:00:00Z',
      fields: [
        {
          key: 'total',
          display_name: 'Total',
          instructions: '',
          type: 'decimal',
          required: true,
          allowed_values: [],
        },
      ],
    },
    ...overrides,
  }
}

describe('validateDraft', () => {
  const field: SchemaField = {
    key: 'a',
    display_name: 'A',
    instructions: '',
    type: 'string',
    required: false,
    allowed_values: [],
  }

  it('accepts a valid draft', () => {
    expect(validateDraft({ name: 'X', fields: [field] })).toEqual({})
  })

  it('reports a missing name, bad key, duplicate key and missing display name', () => {
    const errors = validateDraft({
      name: ' ',
      fields: [field, { ...field, display_name: '' }, { ...field, key: 'Bad' }],
    })
    expect(errors.name).toBeDefined()
    expect(errors['fields[1].key']).toMatch(/already used/)
    expect(errors['fields[1].display_name']).toBeDefined()
    expect(errors['fields[2].key']).toMatch(/lowercase/)
  })

  it('rejects incompatible or invalid allowed values', () => {
    const errors = validateDraft({
      name: 'X',
      fields: [
        { ...field, key: 'b', type: 'boolean', allowed_values: ['x'] },
        { ...field, key: 'n', type: 'integer', allowed_values: ['1', 'one'] },
        { ...field, key: 'd', type: 'integer', allowed_values: ['1', '01'] },
      ],
    })
    expect(errors['fields[0].allowed_values']).toMatch(/not supported/)
    expect(errors['fields[1].allowed_values']).toMatch(/'one'/)
    expect(errors['fields[2].allowed_values']).toMatch(/twice/)
  })
})

describe('schema list', () => {
  it('shows the empty state and a create button for owners', async () => {
    mockApi((url) => (url.pathname === SCHEMAS ? json(200, { items: [], next_cursor: null }) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas`)
    expect(await screen.findByText(/No schemas yet/)).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'New schema' })).toBeInTheDocument()
  })

  it('shows an error and retries', async () => {
    let calls = 0
    mockApi((url) => {
      if (url.pathname !== SCHEMAS) return json(200, p)
      return ++calls === 1
        ? json(500, { detail: 'boom' })
        : json(200, {
            items: [{ id: 's1', name: 'Invoice', latest_version_number: 2, field_count: 1, updated_at: 'x' }],
            next_cursor: null,
          })
    })
    renderApp(`/projects/${p.id}/schemas`)
    expect(await screen.findByRole('alert')).toHaveTextContent('Schemas could not be loaded')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const list = await screen.findByRole('list', { name: 'Schemas' })
    expect(within(list).getByText('Version 2 · 1 field')).toBeInTheDocument()
  })
})

describe('schema editor', () => {
  it('loads a saved schema into the form', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Key of field 1')).toHaveValue('total')
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Total')
  })

  it('shows the empty state for a new schema', async () => {
    mockApi(() => json(200, p))
    renderApp(`/projects/${p.id}/schemas/new`)
    expect(await screen.findByText(/no fields yet/)).toBeInTheDocument()
  })

  it('blocks saving an invalid form and sends nothing', async () => {
    const fetchMock = mockApi(() => json(200, p))
    renderApp(`/projects/${p.id}/schemas/new`)
    await userEvent.type(await screen.findByLabelText(/Schema name/), 'Invoice')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Key of field 1'), 'a')
    await userEvent.type(screen.getByLabelText('Display name of field 1'), 'A')
    await userEvent.type(screen.getByLabelText('Key of field 2'), 'a')
    await userEvent.type(screen.getByLabelText('Display name of field 2'), 'B')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/already used by field 1/)).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('keeps the edits and shows the message when saving fails', async () => {
    mockApi((_url, init) => {
      if (init?.method === 'POST') return json(500, { detail: 'boom' })
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/new`)
    await userEvent.type(await screen.findByLabelText(/Schema name/), 'Invoice')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Key of field 1'), 'a')
    await userEvent.type(screen.getByLabelText('Display name of field 1'), 'A')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Request failed with status 500/)).toBeInTheDocument()
    expect(screen.getByLabelText('Key of field 1')).toHaveValue('a')
    expect(screen.getByLabelText(/Schema name/)).toHaveValue('Invoice')
  })

  it('shows server field errors next to the field', async () => {
    mockApi((url, init) => {
      if (init?.method === 'PUT') {
        return json(422, {
          detail: {
            code: 'validation_failed',
            message: 'The schema is not valid.',
            errors: [{ path: 'fields[0].allowed_values[1]', code: 'invalid_allowed_value', message: 'Server says no.' }],
          },
        })
      }
      return url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/s1`)
    await userEvent.type(await screen.findByLabelText('Instructions of field 1'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Server says no.')).toBeInTheDocument()
    expect(screen.getByText(/Nothing was saved/)).toBeInTheDocument()
  })

  it('sends the base version when saving an edit', async () => {
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'PUT') {
        const saved = schema()
        saved.latest_version = { ...saved.latest_version, id: 'v2', version_number: 2 }
        return json(200, saved)
      }
      return url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/s1`)
    await userEvent.type(await screen.findByLabelText('Instructions of field 1'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument()
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ base_version_number: 1, name: 'Invoice' })
  })

  it('is read-only for viewers', async () => {
    mockApi((url) =>
      url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, { ...p, role: 'viewer' }),
    )
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Key of field 1')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })
})
