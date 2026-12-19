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
          max_length: null,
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
    max_length: null,
  }

  it('accepts a valid draft', () => {
    expect(validateDraft({ name: 'X', fields: [field] })).toEqual({})
  })

  it('reports a missing name and missing display name', () => {
    const errors = validateDraft({ name: ' ', fields: [field, { ...field, display_name: '' }] })
    expect(errors.name).toBeDefined()
    expect(errors['fields[1].display_name']).toBeDefined()
  })

  it('limits schema names to 50 characters', () => {
    expect(validateDraft({ name: 'n'.repeat(50), fields: [] })).toEqual({})
    expect(validateDraft({ name: 'n'.repeat(51), fields: [] }).name).toBe('At most 50 characters.')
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

  it('allows a max length from 1 to 10,000 on strings only', () => {
    expect(validateDraft({ name: 'X', fields: [{ ...field, max_length: 1 }] })).toEqual({})
    expect(validateDraft({ name: 'X', fields: [{ ...field, max_length: 10_000 }] })).toEqual({})
    expect(validateDraft({ name: 'X', fields: [{ ...field, max_length: 0 }] })['fields[0].max_length']).toMatch(
      /1 to 10,000/,
    )
    expect(
      validateDraft({ name: 'X', fields: [{ ...field, max_length: 10_001 }] })['fields[0].max_length'],
    ).toBeDefined()
    expect(
      validateDraft({ name: 'X', fields: [{ ...field, type: 'date', max_length: 5 }] })['fields[0].max_length'],
    ).toMatch(/Only string fields/)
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
    // One page only: there is no next page to go to.
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled()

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
  function twoFields(): Schema {
    const two = schema()
    two.latest_version.fields = [
      ...two.latest_version.fields,
      {
        id: '22222222-2222-4222-8222-222222222222',
        display_name: 'Due date',
        instructions: '',
        type: 'date',
        required: false,
        max_length: null,
      },
    ]
    return two
  }

  type Put = { base_version_number: number; name?: string; fields: (FieldDraft & { id?: string })[] }

  /** A fake API that applies each PUT as the next version, like the real server. */
  function server(initial: Schema, respond?: (body: Put) => Response | undefined) {
    let current = initial
    let created = 0
    const puts: Put[] = []
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Put
        puts.push(body)
        const override = respond?.(body)
        if (override) return override
        const version = current.latest_version.version_number + 1
        current = {
          ...current,
          name: body.name ?? current.name,
          latest_version: {
            ...current.latest_version,
            id: `v${version}`,
            version_number: version,
            fields: body.fields.map((f) => ({ ...f, id: f.id ?? `created-${++created}` })),
          },
        }
        return json(200, current)
      }
      return url.pathname === `${SCHEMAS}/s1` ? json(200, current) : json(200, p)
    })
    return { puts, fetchMock }
  }

  const grid = () => screen.getByRole('grid', { name: 'Fields' })
  const saveField = () => screen.getByRole('button', { name: 'Save field' })

  it('loads a saved schema into the form', async () => {
    server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Display name of field 1')).toHaveValue('Total')
    expect(screen.getByLabelText('Display name of field 1')).toHaveAttribute('maxLength', '50')
    // The field's id is the system's; there is nothing for the user to type.
    expect(screen.queryByLabelText(/Key of field/)).not.toBeInTheDocument()
    // Nothing to save until something changes.
    expect(saveField()).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    // Fields can't be reordered.
    expect(screen.queryByRole('button', { name: /Move field/ })).not.toBeInTheDocument()
  })

  it('edits instructions in a multi-line box capped at 500 characters, with a count', async () => {
    server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    const box = await screen.findByLabelText('Instructions of field 1')
    expect(box.tagName).toBe('TEXTAREA')
    expect(box).toHaveAttribute('maxLength', '500')
    expect(screen.getByText('0/500')).toBeInTheDocument()
    await userEvent.type(box, 'Grand total')
    expect(screen.getByText('11/500')).toBeInTheDocument()
  })

  it('creates a new schema from its name, then opens it to add fields', async () => {
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'POST' || url.pathname === `${SCHEMAS}/s1`) return json(200, schema())
      return json(200, p)
    })
    renderApp(`/projects/${p.id}/schemas/new`)
    expect(await screen.findByText(/Name the schema to create it/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add field' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Create schema' }))
    expect(await screen.findByText('Enter a name.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)

    await userEvent.type(screen.getByLabelText(/Schema name/), '  Invoice ')
    await userEvent.click(screen.getByRole('button', { name: 'Create schema' }))
    // After creating, the editor opens the new schema.
    expect(await screen.findByRole('heading', { name: 'Invoice' })).toBeInTheDocument()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: 'Invoice', fields: [] })
  })

  it('caps the schema name at 50 characters and shows a counter', async () => {
    mockApi(() => json(200, p))
    renderApp(`/projects/${p.id}/schemas/new`)
    const input = await screen.findByLabelText(/Schema name/)
    expect(input).toHaveAttribute('maxLength', '50')
    expect(screen.getByText('0/50')).toBeInTheDocument()
    await userEvent.type(input, 'Invoice')
    expect(screen.getByText('7/50')).toBeInTheDocument()
  })

  it('saves one field as a new version and leaves the others as saved', async () => {
    const { puts } = server(twoFields())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await userEvent.type(await screen.findByLabelText('Instructions of field 1'), 'Grand total')
    expect(within(grid()).getByText('Unsaved')).toBeInTheDocument()
    await userEvent.click(saveField())
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument()
    expect(puts).toHaveLength(1)
    expect(puts[0].base_version_number).toBe(1)
    expect(puts[0].name).toBe('Invoice')
    expect(puts[0].fields.map((f) => [f.id, f.instructions])).toEqual([
      ['11111111-1111-4111-8111-111111111111', 'Grand total'],
      ['22222222-2222-4222-8222-222222222222', ''],
    ])
    expect(within(grid()).queryByText('Unsaved')).not.toBeInTheDocument()
    expect(saveField()).toBeDisabled()
  })

  it('keeps unsaved edits per field and saves only the open one', async () => {
    const { puts } = server(twoFields())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await userEvent.type(await screen.findByLabelText('Instructions of field 1'), 'draft')
    await userEvent.click(within(grid()).getByText('Due date'))
    await userEvent.click(screen.getByLabelText('Required'))
    await userEvent.click(saveField())
    await screen.findByText('Saved as version 2.')
    // Field 1 went out as saved; its draft stays in the editor.
    expect(puts[0].fields[0].instructions).toBe('')
    expect(puts[0].fields[1].required).toBe(true)
    expect(within(grid()).getAllByText('Unsaved')).toHaveLength(1)
    await userEvent.click(within(grid()).getByText('Total'))
    expect(screen.getByLabelText('Instructions of field 1')).toHaveValue('draft')
  })

  it('cancels a field back to its saved value', async () => {
    server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    const name = await screen.findByLabelText('Display name of field 1')
    await userEvent.type(name, ' due')
    const panel = screen.getByRole('region', { name: 'Field 1' })
    await userEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Total')
    expect(within(grid()).queryByText('Unsaved')).not.toBeInTheDocument()
    // Typing back to the saved value also leaves nothing to save.
    await userEvent.type(screen.getByLabelText('Display name of field 1'), 'x{Backspace}')
    expect(saveField()).toBeDisabled()
  })

  it('adds a field as a draft and saves it without an id', async () => {
    const { puts } = server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    expect(screen.getByLabelText('Display name of field 2')).toHaveValue('')
    await userEvent.click(saveField())
    expect(await screen.findByText('Enter a display name.')).toBeInTheDocument()
    expect(puts).toHaveLength(0)

    await userEvent.type(screen.getByLabelText('Display name of field 2'), 'Code')
    const limit = screen.getByLabelText('Character limit of field 2')
    expect(within(grid()).getByText('string · long')).toBeInTheDocument()
    // Only digits are kept.
    await userEvent.type(limit, '1a2')
    expect(limit).toHaveValue('12')
    await userEvent.click(saveField())
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument()
    expect(puts[0].fields[1]).not.toHaveProperty('id')
    expect(puts[0].fields[1]).toMatchObject({ display_name: 'Code', max_length: 12 })
    // The panel stays on the new field, now saved.
    expect(screen.getByLabelText('Display name of field 2')).toHaveValue('Code')
    expect(within(grid()).getByText('string · 12')).toBeInTheDocument()
    expect(within(grid()).queryByText('Unsaved')).not.toBeInTheDocument()
  })

  it('discards a new field and clears the limit for other types', async () => {
    const { puts } = server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Character limit of field 2'), '5')
    await userEvent.click(screen.getByLabelText('Type of field 2'))
    await userEvent.click(await screen.findByRole('option', { name: 'date' }))
    expect(screen.queryByLabelText('Character limit of field 2')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByLabelText('Display name of field 2')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Total')
    expect(puts).toHaveLength(0)
  })

  it('blocks a max length of 0', async () => {
    const { puts } = server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(screen.getByRole('button', { name: 'Add field' }))
    await userEvent.type(screen.getByLabelText('Display name of field 2'), 'Code')
    await userEvent.type(screen.getByLabelText('Character limit of field 2'), '0')
    await userEvent.click(saveField())
    expect(await screen.findByText('Enter a whole number from 1 to 10,000.')).toBeInTheDocument()
    expect(within(grid()).getByTitle('Needs attention')).toBeInTheDocument()
    expect(puts).toHaveLength(0)
  })

  it('shows server field errors next to the field', async () => {
    server(twoFields(), () =>
      json(422, {
        detail: {
          code: 'validation_failed',
          message: 'The schema is not valid.',
          errors: [{ path: 'fields[1].instructions', code: 'too_long', message: 'Server says no.' }],
        },
      }),
    )
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(within(grid()).getByText('Due date'))
    await userEvent.type(screen.getByLabelText('Instructions of field 2'), 'x')
    await userEvent.click(saveField())
    expect(await screen.findByText('Server says no.')).toBeInTheDocument()
    expect(screen.getByText(/Nothing was saved/)).toBeInTheDocument()
  })

  it('keeps the edit and shows the message when saving fails', async () => {
    server(schema(), () => json(500, { detail: 'boom' }))
    renderApp(`/projects/${p.id}/schemas/s1`)
    await userEvent.type(await screen.findByLabelText('Instructions of field 1'), 'x')
    await userEvent.click(saveField())
    expect(await screen.findByText(/Request failed with status 500/)).toBeInTheDocument()
    expect(screen.getByLabelText('Instructions of field 1')).toHaveValue('x')
    expect(within(grid()).getByText('Unsaved')).toBeInTheDocument()
  })

  it('removes a field after confirmation', async () => {
    const { puts } = server(twoFields())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(screen.getByRole('button', { name: 'Remove field 1' }))
    const dialog = screen.getByRole('dialog', { name: 'Remove field?' })
    expect(dialog).toHaveTextContent('“Total” will be removed and the schema saved as version 2')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument()
    expect(puts[0].fields.map((f) => f.display_name)).toEqual(['Due date'])
    expect(screen.getByLabelText('Display name of field 1')).toHaveValue('Due date')
  })

  it('renames the schema with its own save', async () => {
    const { puts } = server(schema())
    renderApp(`/projects/${p.id}/schemas/s1`)
    const input = await screen.findByLabelText(/Schema name/)
    expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled()
    await userEvent.clear(input)
    await userEvent.type(input, 'Bill')
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }))
    expect(await screen.findByRole('heading', { name: 'Bill' })).toBeInTheDocument()
    expect(puts[0]).toMatchObject({ base_version_number: 1, name: 'Bill' })
    expect(puts[0].fields[0].id).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('sorts the list without reordering the fields', async () => {
    server(twoFields())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(within(within(grid()).getByRole('columnheader', { name: /^Name/ })).getByText('Name'))
    const rows = within(grid()).getAllByRole('row')
    expect(rows[1]).toHaveTextContent('Due date')
    expect(rows[2]).toHaveTextContent('Total')
    // While sorted, positions keep their saved numbers.
    expect(rows[1]).toHaveTextContent(/^2/)
  })

  it('filters the list from the column menu', async () => {
    server(twoFields())
    renderApp(`/projects/${p.id}/schemas/s1`)
    await screen.findByLabelText('Display name of field 1')
    await userEvent.click(within(grid()).getByLabelText('Name column menu'))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Filter' }))
    const panel = await screen.findByRole('dialog', { name: 'Show filters' })
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Value' }), 'due')
    await waitFor(() => expect(within(grid()).queryByText('Total')).not.toBeInTheDocument())
    expect(within(grid()).getByText('Due date')).toBeInTheDocument()
  })

  it('is read-only for viewers', async () => {
    mockApi((url) =>
      url.pathname === `${SCHEMAS}/s1` ? json(200, schema()) : json(200, { ...p, role: 'viewer' }),
    )
    renderApp(`/projects/${p.id}/schemas/s1`)
    expect(await screen.findByLabelText('Display name of field 1')).toBeDisabled()
    for (const name of ['Save field', 'Add field', 'Save name', 'Remove field 1']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })
})
