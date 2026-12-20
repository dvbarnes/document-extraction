import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp } from '../test-utils'

afterEach(() => vi.unstubAllGlobals())

describe('projects list', () => {
  const LIST = '/api/projects'
  const listCalls = (fetchMock: ReturnType<typeof mockApi>) =>
    fetchMock.mock.calls
      .map(([u]) => new URL(String(u), 'http://localhost'))
      .filter((u) => u.pathname === LIST)
  // Once sorted, a header's name also includes the sort icon's label.
  const header = (name: string) =>
    screen.getByRole('columnheader', { name: new RegExp(`^${name}`) })

  it('renders projects in a grid and pages with the cursor', async () => {
    const fetchMock = mockApi((url) => {
      if (url.searchParams.get('cursor') === 'c2') {
        return json(200, { items: [project(3)], next_cursor: null })
      }
      return json(200, { items: [project(1, 'First one'), project(2)], next_cursor: 'c2' })
    })
    renderApp('/')
    const grid = await screen.findByRole('grid', { name: 'Projects' })
    expect(await within(grid).findByText('First one')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument()
    // Actions come first.
    expect(within(grid).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Actions',
      'Name',
      'Description',
      'Your role',
      'Created',
      'Updated',
    ])
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('created_at')

    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByText('Project 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled()
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('cursor')).toBe('c2')
    await userEvent.click(screen.getByRole('button', { name: /previous page/i }))
    expect(await screen.findByText('First one')).toBeInTheDocument()
    const urls = fetchMock.mock.calls.map(([u]) => String(u))
    expect(urls.every((u) => !u.includes('user_id') && !u.includes('workspace_id'))).toBe(true)
  })

  it('sorts on the server from the column headers and keeps the sort in the URL', async () => {
    const fetchMock = mockApi(() => json(200, { items: [project(1), project(2)], next_cursor: null }))
    renderApp('/projects')
    await screen.findByRole('grid', { name: 'Projects' })

    await userEvent.click(within(header('Name')).getByText('Name'))
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('name'))
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('order')).toBe('asc')
    expect(screen.getByTestId('location')).toHaveTextContent('sort=name&order=asc')

    await userEvent.click(within(header('Updated')).getByText('Updated'))
    await waitFor(() =>
      expect(listCalls(fetchMock).at(-1)?.searchParams.get('sort')).toBe('updated_at'),
    )
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('order')).toBe('desc')
  })

  it('does not offer sorting on description or role', async () => {
    mockApi(() => json(200, { items: [project(1)], next_cursor: null }))
    renderApp('/projects')
    await screen.findByRole('grid', { name: 'Projects' })
    expect(within(header('Description')).queryByLabelText(/^Sort/)).not.toBeInTheDocument()
    expect(within(header('Your role')).queryByLabelText(/^Sort/)).not.toBeInTheDocument()
  })

  it('filters by name from the column menu', async () => {
    const fetchMock = mockApi((url) =>
      json(200, { items: url.searchParams.get('q') ? [] : [project(1)], next_cursor: null }),
    )
    renderApp('/projects')
    await screen.findByRole('grid', { name: 'Projects' })
    await userEvent.click(within(header('Name')).getByLabelText('Name column menu'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Filter' }))
    const panel = await screen.findByRole('dialog', { name: 'Show filters' })
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Value' }), 'zzz')
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('q')).toBe('zzz'))
    expect(await screen.findByText('No projects match this filter')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('q=zzz')

    await userEvent.keyboard('{Escape}')
    await userEvent.click(await screen.findByRole('button', { name: 'Clear filter' }))
    expect(await screen.findByText('Project 1')).toBeInTheDocument()
    expect(listCalls(fetchMock).at(-1)?.searchParams.has('q')).toBe(false)
    expect(screen.getByTestId('location')).not.toHaveTextContent('q=')
  })

  it('filters by role from the column menu', async () => {
    const fetchMock = mockApi(() => json(200, { items: [project(1)], next_cursor: null }))
    renderApp('/projects')
    await screen.findByRole('grid', { name: 'Projects' })
    await userEvent.click(within(header('Your role')).getByLabelText('Your role column menu'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Filter' }))
    const panel = await screen.findByRole('dialog', { name: 'Show filters' })
    await userEvent.click(within(panel).getByPlaceholderText('Filter value'))
    await userEvent.click(await screen.findByRole('option', { name: 'viewer' }))
    await waitFor(() => expect(listCalls(fetchMock).at(-1)?.searchParams.get('role')).toBe('viewer'))
    expect(screen.getByTestId('location')).toHaveTextContent('role=viewer')
  })

  it('reads the sort, filter and page size from the URL', async () => {
    const fetchMock = mockApi(() => json(200, { items: [project(1)], next_cursor: null }))
    renderApp('/projects?q=inv&sort=name&order=desc&limit=50')
    await screen.findByRole('grid', { name: 'Projects' })
    const call = listCalls(fetchMock).at(-1)!
    expect(Object.fromEntries(call.searchParams)).toEqual({
      q: 'inv',
      sort: 'name',
      order: 'desc',
      limit: '50',
    })
    expect(within(header('Name')).getByLabelText('Show filters')).toBeInTheDocument()
  })

  it('reads a role filter from the URL and ignores unknown roles', async () => {
    const fetchMock = mockApi(() => json(200, { items: [project(1)], next_cursor: null }))
    renderApp('/projects?role=admin,boss,viewer')
    await screen.findByRole('grid', { name: 'Projects' })
    expect(listCalls(fetchMock).at(-1)?.searchParams.get('role')).toBe('admin,viewer')
    expect(within(header('Your role')).getByLabelText('Show filters')).toBeInTheDocument()
  })

  it('shows the empty state and opens the dialog from it', async () => {
    mockApi(() => json(200, { items: [], next_cursor: null }))
    renderApp('/projects')
    expect(await screen.findByText('No projects yet')).toBeInTheDocument()
    const buttons = screen.getAllByRole('button', { name: 'Create project' })
    await userEvent.click(buttons[1])
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('shows an error and retries', async () => {
    let calls = 0
    mockApi(() =>
      ++calls === 1
        ? json(500, { detail: 'boom' })
        : json(200, { items: [project(1)], next_cursor: null }),
    )
    renderApp('/projects')
    expect(await screen.findByRole('alert')).toHaveTextContent('Projects could not be loaded')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Project 1')).toBeInTheDocument()
  })

  it('links each row to its project page', async () => {
    const p = project(1)
    mockApi((url) =>
      url.pathname === `/api/projects/${p.id}`
        ? json(200, p)
        : json(200, { items: [p], next_cursor: null }),
    )
    renderApp('/projects')
    const link = await screen.findByRole('link', { name: /Project 1/ })
    expect(link).toHaveAttribute('href', `/projects/${p.id}`)
    await userEvent.click(link)
    expect(await screen.findByRole('heading', { level: 1, name: 'Project 1' })).toBeInTheDocument()
  })
})

describe('create project dialog', () => {
  const emptyList = { items: [], next_cursor: null }

  it('validates the name on the client without calling the API', async () => {
    const fetchMock = mockApi(() => json(200, emptyList))
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create project' }))[0])
    await userEvent.type(within(screen.getByRole('dialog')).getByLabelText(/Name/), '   ')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('Name is required.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('limits field length and shows a character count', async () => {
    mockApi(() => json(200, emptyList))
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create project' }))[0])
    const name = within(screen.getByRole('dialog')).getByLabelText(/Name/)
    const description = within(screen.getByRole('dialog')).getByLabelText(/Description/)
    expect(name).toHaveAttribute('maxlength', '200')
    expect(description).toHaveAttribute('maxlength', '1000')
    expect(screen.getByText('0/200')).toBeInTheDocument()
    await userEvent.type(name, 'Acme')
    expect(screen.getByText('4/200')).toBeInTheDocument()
    expect(screen.getByText('0/1000')).toBeInTheDocument()
  })

  it('disables controls while saving, then shows the snackbar with Open', async () => {
    const created = project(9, 'desc')
    let release: (r: Response) => void = () => {}
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'POST') {
        return new Promise<Response>((resolve) => (release = resolve)) as unknown as Response
      }
      if (url.pathname === `/api/projects/${created.id}`) return json(200, created)
      return json(200, emptyList)
    })
    renderApp('/projects')
    const trigger = (await screen.findAllByRole('button', { name: 'Create project' }))[0]
    await userEvent.click(trigger)
    const name = within(screen.getByRole('dialog')).getByLabelText(/Name/)
    expect(name).toHaveFocus()
    await userEvent.type(name, '  Project 9  ')
    await userEvent.type(within(screen.getByRole('dialog')).getByLabelText('Description'), 'desc')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(screen.getByRole('button', { name: /Create/ })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: 'Project 9', description: 'desc' })

    release(json(201, created))
    expect(await screen.findByText('Project created')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Project 9' })).toBeInTheDocument()
  })

  it('keeps the input and maps server field errors', async () => {
    mockApi((_, init) =>
      init?.method === 'POST'
        ? json(422, { detail: [{ loc: ['body', 'name'], msg: 'Server says no' }] })
        : json(200, emptyList),
    )
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create project' }))[0])
    await userEvent.type(within(screen.getByRole('dialog')).getByLabelText(/Name/), 'Keep me')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('Server says no')).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByLabelText(/Name/)).toHaveValue('Keep me')
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  it('shows an alert in the dialog for other errors and keeps the input', async () => {
    mockApi((_, init) =>
      init?.method === 'POST' ? json(500, { detail: 'x' }) : json(200, emptyList),
    )
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create project' }))[0])
    await userEvent.type(within(screen.getByRole('dialog')).getByLabelText(/Name/), 'Keep me')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be created')
    expect(within(screen.getByRole('dialog')).getByLabelText(/Name/)).toHaveValue('Keep me')
  })
})

describe('project page', () => {
  it('shows the same not-found state for a 404', async () => {
    mockApi(() =>
      json(404, { detail: { code: 'not_found', message: 'Project not found.' } }),
    )
    renderApp('/projects/not-a-uuid')
    expect(
      await screen.findByText("This project doesn't exist or you don't have access"),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute(
      'href',
      '/projects',
    )
  })

  it('shows a retry alert on other errors', async () => {
    mockApi(() => json(500, { detail: 'x' }))
    renderApp('/projects/abc')
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

describe('project page', () => {
  it('has no delete button, even for the owner', async () => {
    const p = project(5)
    mockApi(() => json(200, p))
    renderApp(`/projects/${p.id}`)

    expect(await screen.findByRole('heading', { name: 'Project 5' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument()
  })
})

describe('delete from the list', () => {
  it('deletes a project from its row after confirming', async () => {
    const keep = project(1)
    const doomed = project(2)
    let deleted = false
    const fetchMock = mockApi((_, init) => {
      if (init?.method === 'DELETE') {
        deleted = true
        return new Response(null, { status: 204 })
      }
      return json(200, { items: deleted ? [keep] : [keep, doomed], next_cursor: null })
    })
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Delete Project 2' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete project?' })
    expect(within(dialog).getByText(/Project 2/)).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByText('Project deleted')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Project 2')).not.toBeInTheDocument())
    expect(screen.getByText('Project 1')).toBeInTheDocument()
    const deleteCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')
    expect(String(deleteCall?.[0])).toBe(`/api/projects/${doomed.id}`)
  })

  it('goes back a page after deleting the last row of a page', async () => {
    let deleted = false
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'DELETE') {
        deleted = true
        return new Response(null, { status: 204 })
      }
      if (url.searchParams.get('cursor') === 'c2') {
        return json(200, { items: deleted ? [] : [project(2)], next_cursor: null })
      }
      return json(200, { items: [project(1)], next_cursor: deleted ? null : 'c2' })
    })
    renderApp('/projects')
    await screen.findByText('Project 1')
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Project 2' }))
    await userEvent.click(
      within(screen.getByRole('dialog', { name: 'Delete project?' })).getByRole('button', {
        name: 'Delete',
      }),
    )
    expect(await screen.findByText('Project deleted')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled())
    expect(await screen.findByText('Project 1')).toBeInTheDocument()
    const last = fetchMock.mock.calls.map(([u]) => String(u)).at(-1)!
    expect(last).not.toContain('cursor=')
  })

  it('shows the delete icon only on projects the user owns', async () => {
    const owned = project(1)
    const shared = { ...project(2), role: 'viewer' }
    mockApi(() => json(200, { items: [owned, shared], next_cursor: null }))
    renderApp('/projects')

    expect(await screen.findByRole('button', { name: 'Delete Project 1' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Project 2' })).not.toBeInTheDocument()
  })

  it('cancelling leaves the project in place', async () => {
    const p = project(3)
    const fetchMock = mockApi(() => json(200, { items: [p], next_cursor: null }))
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Delete Project 3' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByText('Project 3')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  })

  it('keeps the dialog open with an error when the delete fails', async () => {
    const p = project(8)
    mockApi((_, init) =>
      init?.method === 'DELETE'
        ? json(403, { detail: { code: 'forbidden', message: 'Only the project owner can delete it.' } })
        : json(200, { items: [p], next_cursor: null }),
    )
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Delete Project 8' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    const dialog = screen.getByRole('dialog', { name: 'Delete project?' })
    expect(await within(dialog).findByText('Only the project owner can delete it.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled()
  })
})

describe('edit from the list', () => {
  it('opens with the current values and saves the changes', async () => {
    let current = project(4, 'Old description')
    const fetchMock = mockApi(async (_, init) => {
      if (init?.method === 'PATCH') {
        const changes = JSON.parse(String(init.body)) as { name: string; description: string | null }
        current = { ...current, ...changes }
        return json(200, current)
      }
      return json(200, { items: [current], next_cursor: null })
    })
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Edit Project 4' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit project' })
    const name = within(dialog).getByLabelText(/Name/)
    const description = within(dialog).getByLabelText(/Description/)
    expect(name).toHaveValue('Project 4')
    expect(description).toHaveValue('Old description')

    await userEvent.clear(name)
    await userEvent.type(name, '  Renamed  ')
    await userEvent.clear(description)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Project saved')).toBeInTheDocument()
    expect(await screen.findByText('Renamed')).toBeInTheDocument()
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')
    expect(String(patch?.[0])).toBe(`/api/projects/${current.id}`)
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ name: 'Renamed', description: null })
  })

  it('validates on the client and keeps the dialog open', async () => {
    const fetchMock = mockApi(() => json(200, { items: [project(5)], next_cursor: null }))
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Edit Project 5' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit project' })
    await userEvent.clear(within(dialog).getByLabelText(/Name/))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByText('Name is required.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false)
  })

  it('shows a server error and keeps what was typed', async () => {
    mockApi((_, init) =>
      init?.method === 'PATCH'
        ? json(403, { detail: { code: 'forbidden', message: 'x' } })
        : json(200, { items: [project(6)], next_cursor: null }),
    )
    renderApp('/projects')

    await userEvent.click(await screen.findByRole('button', { name: 'Edit Project 6' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit project' })
    const name = within(dialog).getByLabelText(/Name/)
    await userEvent.type(name, ' edited')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(
      await within(dialog).findByText('Only owners and admins can edit this project.'),
    ).toBeInTheDocument()
    expect(name).toHaveValue('Project 6 edited')
  })

  it('shows edit to owners and admins only, and delete to owners only', async () => {
    const items = [
      { ...project(1), role: 'owner' },
      { ...project(2), role: 'admin' },
      { ...project(3), role: 'reviewer' },
    ]
    mockApi(() => json(200, { items, next_cursor: null }))
    renderApp('/projects')

    expect(await screen.findByRole('button', { name: 'Edit Project 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete Project 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit Project 2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Project 2' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit Project 3' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Project 3' })).not.toBeInTheDocument()
  })
})

describe('long project text', () => {
  it('keeps the full name available when it is cut off', async () => {
    const longName = 'x'.repeat(200)
    mockApi(() => json(200, { items: [{ ...project(1), name: longName }], next_cursor: null }))
    renderApp('/projects')

    const link = await screen.findByRole('link', { name: longName })
    expect(link).toHaveTextContent(longName)
    expect(screen.getByRole('button', { name: `Edit ${longName}` })).toBeInTheDocument()
  })
})
