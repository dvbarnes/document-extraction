import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp } from '../test-utils'
import type { FieldDraft, Schema } from './api'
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
          id: '11111111-1111-4111-8111-111111111111',
          display_name: 'Total',
          instructions: '',
          type: 'decimal',
          required: true,
        },
      ],
    },
    ...overrides,
  }
}

describe('validateDraft', () => {
  const field: FieldDraft = {
    display_name: 'A',
    instructions: '',
    type: 'string',
    required: false,
  }

  it('accepts a valid draft', () => {
    expect(validateDraft({ name: 'X', fields: [field] })).toEqual({})
  })

  it('reports a missing name and missing display name', () => {
    const errors = validateDraft({ name: ' ', fields: [field, { ...field, display_name: '' }] })
    expect(errors.name).toBeDefined()
    expect(errors['fields[1].display_name']).toBeDefined()
  })

  it('limits display names to 50 characters', () => {
    expect(validateDraft({ name: 'X', fields: [{ ...field, display_name: 'y'.repeat(50) }] })).toEqual({})
    const errors = validateDraft({ name: 'X', fields: [{ ...field, display_name: 'y'.repeat(51) }] })
    expect(errors['fields[0].display_name']).toMatch(/50/)
  })

  it('limits instructions to 500 characters', () => {
    expect(validateDraft({ name: 'X', fields: [{ ...field, instructions: 'x'.repeat(500) }] })).toEqual({})
    const errors = validateDraft({ name: 'X', fields: [{ ...field, instructions: 'x'.repeat(501) }] })
    expect(errors['fields[0].instructions']).toMatch(/500/)
  })

  it('allows two fields with the same display name', () => {
    expect(validateDraft({ name: 'X', fields: [field, field] })).toEqual({})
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
    const grid = await screen.findByRole('grid', { name: 'Schemas' })
    expect(within(grid).getByRole('link', { name: 'Invoice' })).toHaveAttribute('href', `/projects/${p.id}/schemas/s1`)
  })

  const listCalls = (fetchMock: ReturnType<typeof mockApi>) =>
    fetchMock.mock.calls
      .map(([u]) => new URL(String(u), 'http://localhost'))
      .filter((u) => u.pathname === SCHEMAS)
  const summaries = [
    { id: 's1', name: 'Invoice', latest_version_number: 2, field_count: 1, updated_at: '2026-12-16T10:00:00Z' },
    { id: 's2', name: 'Receipt', latest_version_number: 1, field_count: 5, updated_at: '2026-12-15T10:00:00Z' },
  ]
  // Once sorted, a header's name also includes the sort icon's label.
  const header = (name: string) => screen.getByRole('columnheader', { name: new RegExp(`^${name}`) })

  it('sorts on the server from the column headers and keeps the sort in the URL', async () => {
    const fetchMock = mockApi((url) =>
      url.pathname === SCHEMAS ? json(200, { items: summaries, next_cursor: null }) : json(200, p),
    )
    renderApp(`/projects/${p.id}/schemas`)
    await screen.findByRole('grid', { name: 'Schemas' })
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('updated_at')

    await userEvent.click(within(header('Fields')).getByText('Fields'))
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('fields'))
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('order')).toBe('desc')
    expect(screen.getByTestId('location')).toHaveTextContent('sort=fields&order=desc')

    await userEvent.click(within(header('Name')).getByText('Name'))
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('name'))
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('order')).toBe('asc')
  })

  it('filters by name on the server from the column menu', async () => {
    const fetchMock = mockApi((url) => {
      if (url.pathname !== SCHEMAS) return json(200, p)
      const q = url.searchParams.get('q')
      return json(200, { items: q ? [] : summaries, next_cursor: null })
    })
    renderApp(`/projects/${p.id}/schemas`)
    await screen.findByRole('grid', { name: 'Schemas' })
    await userEvent.click(within(header('Name')).getByLabelText('Name column menu'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Filter' }))
    const panel = await screen.findByRole('dialog', { name: 'Show filters' })
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Value' }), 'zzz')
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('q')).toBe('zzz'))
    expect(await screen.findByText('No schemas match this filter')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('q=zzz')
  })

  it('reads the sort and search from the URL', async () => {
    const fetchMock = mockApi((url) =>
      url.pathname === SCHEMAS ? json(200, { items: [summaries[0]], next_cursor: null }) : json(200, p),
    )
    renderApp(`/projects/${p.id}/schemas?q=inv&sort=version&order=asc&limit=50`)
    await screen.findByRole('grid', { name: 'Schemas' })
    const call = listCalls(fetchMock).at(-1)!
    expect(Object.fromEntries(call.searchParams)).toEqual({ q: 'inv', sort: 'version', order: 'asc', limit: '50' })
    expect(within(header('Name')).getByLabelText('Show filters')).toBeInTheDocument()
  })

  it('pages with the cursor from the previous page', async () => {
    const fetchMock = mockApi((url) => {
      if (url.pathname !== SCHEMAS) return json(200, p)
      return url.searchParams.get('cursor') === 'c2'
        ? json(200, { items: [summaries[1]], next_cursor: null })
        : json(200, { items: [summaries[0]], next_cursor: 'c2' })
    })
    renderApp(`/projects/${p.id}/schemas`)
    await screen.findByRole('link', { name: 'Invoice' })
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByRole('link', { name: 'Receipt' })).toBeInTheDocument()
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('cursor')).toBe('c2')
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled()
  })
})

describe('deleting a schema', () => {
  const summary = { id: 's1', name: 'Invoice', latest_version_number: 2, field_count: 1, updated_at: 'x' }

  it('deletes after confirmation and refreshes the list', async () => {
    let deleted = false
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'DELETE') {
        deleted = true
        return new Response(null, { status: 204 })
      }
      if (url.pathname === SCHEMAS) return json(200, { items: deleted ? [] : [summary], next_cursor: null })
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas`)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Invoice' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete schema?' })
    expect(dialog).toHaveTextContent('“Invoice” and all its versions')
    expect(dialog).toHaveTextContent("You can't undo this")
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/No schemas yet/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')
    expect(String(call?.[0])).toBe(`${SCHEMAS}/s1`)
  })

  it('shows schema_in_use in the dialog', async () => {
    mockApi((url, init) => {
      if (init?.method === 'DELETE') {
        return json(409, {
          detail: {
            code: 'schema_in_use',
            message: "This schema has been used for extractions and can't be deleted.",
          },
        })
      }
      if (url.pathname === SCHEMAS) return json(200, { items: [summary], next_cursor: null })
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas`)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Invoice' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('used for extractions')
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled()
  })

  it('offers no delete to reviewers and viewers', async () => {
    mockApi((url) =>
      url.pathname === SCHEMAS
        ? json(200, { items: [summary], next_cursor: null })
        : json(200, { ...p, role: 'reviewer' }),
    )
    renderApp(`/projects/${p.id}/schemas`)
    expect(await screen.findByText('Invoice')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Invoice' })).not.toBeInTheDocument()
  })
})

describe('schema editor', () => {
  it('loads a saved schema into the form', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Display name of field 1')).toHaveValue('Total')
    expect(screen.getByLabelText('Display name of field 1')).toHaveAttribute('maxLength', '50')
    // The field's id is the system's; there is nothing for the user to type.
    expect(screen.queryByLabelText(/Key of field/)).not.toBeInTheDocument()
  })

  it('edits instructions in a multi-line box capped at 500 characters, with a count', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    const box = await screen.findByLabelText('Instructions of field 1')
    expect(box.tagName).toBe('TEXTAREA')
    expect(box).toHaveAttribute('maxLength', '500')
    expect(screen.getByText('0/500')).toBeInTheDocument()
    await userEvent.type(box, 'Grand total')
    expect(screen.getByText('11/500')).toBeInTheDocument()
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
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Enter a display name.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('sends new fields without an id', async () => {
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'POST' || url.pathname === `${SCHEMAS}/s1`) return json(200, schema())
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/new`)
    await userEvent.type(await screen.findByLabelText(/Schema name/), 'Invoice')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Display name of field 1'), 'Total')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    // After saving, the editor opens the new schema.
    expect(await screen.findByRole('heading', { name: 'Invoice' })).toBeInTheDocument()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body)) as { fields: Record<string, unknown>[] }
    expect(body.fields[0]).not.toHaveProperty('id')
    expect(body.fields[0]).toMatchObject({ display_name: 'Total' })
  })

  it('keeps the edits and shows the message when saving fails', async () => {
    mockApi((_url, init) => {
      if (init?.method === 'POST') return json(500, { detail: 'boom' })
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/new`)
    await userEvent.type(await screen.findByLabelText(/Schema name/), 'Invoice')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Display name of field 1'), 'A')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Request failed with status 500/)).toBeInTheDocument()
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('A')
    expect(screen.getByLabelText(/Schema name/)).toHaveValue('Invoice')
  })

  it('shows server field errors next to the field', async () => {
    mockApi((url, init) => {
      if (init?.method === 'PUT') {
        return json(422, {
          detail: {
            code: 'validation_failed',
            message: 'The schema is not valid.',
            errors: [{ path: 'fields[0].instructions', code: 'too_long', message: 'Server says no.' }],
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
    const body = JSON.parse(String(put?.[1]?.body)) as { fields: { id?: string }[] }
    expect(body).toMatchObject({ base_version_number: 1, name: 'Invoice' })
    // An existing field goes back with its id, so the server keeps its identity.
    expect(body.fields[0].id).toBe('11111111-1111-4111-8111-111111111111')
  })

  function twoFields() {
    const two = schema()
    two.latest_version.fields = [
      ...two.latest_version.fields,
      {
        id: '22222222-2222-4222-8222-222222222222',
        display_name: 'Due date',
        instructions: '',
        type: 'date',
        required: false,
      },
    ]
    return two
  }

  it('lists the fields and edits one at a time in the side panel', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, twoFields()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    const grid = await screen.findByRole('grid', { name: 'Fields' })
    expect(within(grid).getByText('Due date')).toBeInTheDocument()
    // The first field is open; the panel shows only one field.
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Total')
    expect(screen.queryByLabelText('Display name of field 2')).not.toBeInTheDocument()

    await userEvent.click(within(grid).getByText('Due date'))
    expect(screen.getByLabelText('Display name of field 2')).toHaveValue('Due date')

    // Moving a field keeps the panel on it.
    await userEvent.click(screen.getByRole('button', { name: 'Move field 2 up' }))
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Due date')
    expect(within(grid).getAllByRole('row')[1]).toHaveTextContent('Due date')
  })

  it('sorts the list without reordering the fields', async () => {
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'PUT') return json(200, twoFields())
      return url.pathname === `${SCHEMAS}/s1` ? json(200, twoFields()) : json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/s1`)
    const grid = await screen.findByRole('grid', { name: 'Fields' })
    await userEvent.click(within(within(grid).getByRole('columnheader', { name: /^Name/ })).getByText('Name'))
    const rows = within(grid).getAllByRole('row')
    expect(rows[1]).toHaveTextContent('Due date')
    expect(rows[2]).toHaveTextContent('Total')

    // While sorted, positions keep their saved numbers and moving is off.
    expect(rows[1]).toHaveTextContent(/^2/)
    expect(screen.getByRole('button', { name: 'Move field 1 down' })).toBeDisabled()
    expect(screen.getByText('Clear sorting and filters to reorder.')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/Saved as version/)
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    const body = JSON.parse(String(put?.[1]?.body)) as { fields: { display_name: string }[] }
    expect(body.fields.map((f) => f.display_name)).toEqual(['Total', 'Due date'])
  })

  it('filters the list from the column menu', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, twoFields()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    const grid = await screen.findByRole('grid', { name: 'Fields' })
    await userEvent.click(within(grid).getByLabelText('Name column menu'))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Filter' }))
    const panel = await screen.findByRole('dialog', { name: 'Show filters' })
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Value' }), 'due')
    await waitFor(() => expect(within(grid).queryByText('Total')).not.toBeInTheDocument())
    expect(within(grid).getByText('Due date')).toBeInTheDocument()
  })

  it('opens the new field and, on a failed check, the first field with an error', async () => {
    mockApi((url) => (url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, p)))
    renderApp(`/projects/${p.id}/schemas/s1`)
    const grid = await screen.findByRole('grid', { name: 'Fields' })
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    expect(screen.getByLabelText('Display name of field 2')).toHaveValue('')

    await userEvent.click(within(grid).getByText('Total'))
    expect(screen.getByLabelText('Display name of field 1')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Enter a display name.')).toBeInTheDocument()
    expect(screen.getByLabelText('Display name of field 2')).toBeInTheDocument()
    expect(within(grid).getByTitle('Needs attention')).toBeInTheDocument()
  })

  it('is read-only for viewers', async () => {
    mockApi((url) =>
      url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, { ...p, role: 'viewer' }),
    )
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Display name of field 1')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })
})
