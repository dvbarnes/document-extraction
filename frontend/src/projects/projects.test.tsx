import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp } from '../test-utils'

afterEach(() => vi.unstubAllGlobals())

describe('projects list', () => {
  it('renders projects and loads the next page', async () => {
    const fetchMock = mockApi((url) => {
      if (url.searchParams.get('cursor') === 'c2') {
        return json(200, { items: [project(3)], next_cursor: null })
      }
      return json(200, { items: [project(1, 'First one'), project(2)], next_cursor: 'c2' })
    })
    renderApp('/')
    const list = await screen.findByRole('list', { name: 'Projects' })
    expect(within(list).getByText('First one')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Project 3')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
    const urls = fetchMock.mock.calls.map(([u]) => String(u))
    expect(urls.some((u) => u.includes('cursor=c2'))).toBe(true)
    expect(urls.every((u) => !u.includes('user_id') && !u.includes('workspace_id'))).toBe(true)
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
    await userEvent.type(screen.getByLabelText(/Name/), '   ')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('Name is required.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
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
    const name = screen.getByLabelText(/Name/)
    expect(name).toHaveFocus()
    await userEvent.type(name, '  Project 9  ')
    await userEvent.type(screen.getByLabelText('Description'), 'desc')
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
    await userEvent.type(screen.getByLabelText(/Name/), 'Keep me')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText('Server says no')).toBeInTheDocument()
    expect(screen.getByLabelText(/Name/)).toHaveValue('Keep me')
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  it('shows an alert in the dialog for other errors and keeps the input', async () => {
    mockApi((_, init) =>
      init?.method === 'POST' ? json(500, { detail: 'x' }) : json(200, emptyList),
    )
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create project' }))[0])
    await userEvent.type(screen.getByLabelText(/Name/), 'Keep me')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be created')
    expect(screen.getByLabelText(/Name/)).toHaveValue('Keep me')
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
