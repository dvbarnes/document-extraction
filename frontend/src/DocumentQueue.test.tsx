import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueuePage, QueueRun } from './api'
import DocumentQueue from './DocumentQueue'
import { mergeRefresh } from './queueMerge'

const actor = { workspaceId: 'ws-1', userId: 'user-1' }

function run(id: string, overrides: Partial<QueueRun> = {}): QueueRun {
  return {
    run_id: id,
    document_id: `doc-${id}`,
    document_title: `Document ${id}`,
    version_number: 1,
    filename: `${id}.pdf`,
    status: 'ready_for_review',
    current_stage: null,
    progress: { completed_stages: 3, total_stages: 3, percent: 100 },
    error: null,
    review_ready: true,
    can_retry: false,
    retry_of_run_id: null,
    retried_by_run_id: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    completed_at: null,
    ...overrides,
  }
}

const failed = (id: string) =>
  run(id, {
    status: 'failed',
    review_ready: false,
    can_retry: true,
    current_stage: 'parsing',
    error: { code: 'parse_failed', message: 'The PDF could not be read.' },
  })

const processing = (id: string, percent = 33) =>
  run(id, {
    status: 'processing',
    review_ready: false,
    current_stage: 'extraction',
    progress: { completed_stages: 1, total_stages: 3, percent },
  })

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>

function mockApi(handler: Handler) {
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(handler(new URL(String(input), 'http://localhost'), init)),
  )
  vi.stubGlobal('fetch', fn)
  return fn
}

const page = (items: QueueRun[], next_cursor: string | null = null): QueuePage => ({
  items,
  next_cursor,
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DocumentQueue states', () => {
  it('shows loading, then the populated list with state and review readiness', async () => {
    mockApi(() => json(page([run('a'), processing('b')])))
    render(<DocumentQueue actor={actor} />)
    expect(screen.getByText('Loading documents…')).toBeInTheDocument()
    const list = await screen.findByRole('list', { name: 'Documents' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getAllByText('Ready for review').length).toBeGreaterThan(0)
    expect(within(rows[1]).getByText('Processing')).toBeInTheDocument()
    expect(within(rows[1]).getByText(/Stage: extraction/)).toBeInTheDocument()
    expect(within(rows[1]).getByRole('progressbar')).toHaveAttribute('value', '33')
    expect(screen.queryByText('Loading documents…')).not.toBeInTheDocument()
  })

  it('sends the workspace and user to the API', async () => {
    const api = mockApi(() => json(page([run('a')])))
    render(<DocumentQueue actor={actor} />)
    await screen.findByRole('list')
    const url = new URL(String(api.mock.calls[0][0]), 'http://localhost')
    expect(url.pathname).toBe('/api/document-queue')
    expect(url.searchParams.get('workspace_id')).toBe('ws-1')
    expect(url.searchParams.get('user_id')).toBe('user-1')
  })

  it('shows an empty state', async () => {
    mockApi(() => json(page([])))
    render(<DocumentQueue actor={actor} />)
    expect(await screen.findByText('No documents yet.')).toBeInTheDocument()
  })

  it('shows the server error and lets the user try again', async () => {
    let calls = 0
    mockApi(() =>
      ++calls === 1
        ? json({ detail: { code: 'forbidden', message: 'You cannot do that in this workspace.' } }, 403)
        : json(page([run('a')])),
    )
    render(<DocumentQueue actor={actor} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not load documents: You cannot do that in this workspace.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('list')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders failures with stage, safe message and code', async () => {
    mockApi(() => json(page([failed('f')])))
    render(<DocumentQueue actor={actor} />)
    const row = (await screen.findByRole('listitem')) as HTMLElement
    expect(row).toHaveTextContent('Failed during parsing: The PDF could not be read.')
    expect(row).toHaveTextContent('parse_failed')
    expect(within(row).getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  it('links each row to its document', async () => {
    mockApi(() => json(page([run('a')])))
    render(<DocumentQueue actor={actor} />)
    const link = await screen.findByRole('link', { name: /Open/ })
    expect(link).toHaveAttribute('href', '#/documents/doc-a?run=a')
  })
})

describe('filtering and pagination', () => {
  it('refetches with the chosen status and drops rows from the old filter', async () => {
    const api = mockApi((url) =>
      url.searchParams.get('status') === 'failed'
        ? json(page([failed('f')]))
        : json(page([run('a')])),
    )
    render(<DocumentQueue actor={actor} />)
    await screen.findByText('Document a', { selector: 'strong' })
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'failed' } })
    await screen.findByText('Document f', { selector: 'strong' })
    expect(screen.queryByText('Document a', { selector: 'strong' })).not.toBeInTheDocument()
    const last = new URL(String(api.mock.calls.at(-1)![0]), 'http://localhost')
    expect(last.searchParams.getAll('status')).toEqual(['failed'])
  })

  it('shows a filter-specific empty state', async () => {
    mockApi((url) => json(page(url.searchParams.has('status') ? [] : [run('a')])))
    render(<DocumentQueue actor={actor} />)
    await screen.findByText('Document a', { selector: 'strong' })
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'canceled' } })
    expect(await screen.findByText('No documents match this filter.')).toBeInTheDocument()
  })

  it('ignores a slow response that arrives after the filter changed', async () => {
    let releaseSlow: (response: Response) => void = () => undefined
    mockApi((url) =>
      url.searchParams.get('status') === 'failed'
        ? json(page([failed('f')]))
        : (new Promise<Response>((resolve) => (releaseSlow = resolve)) as unknown as Response),
    )
    render(<DocumentQueue actor={actor} />)
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'failed' } })
    await screen.findByText('Document f', { selector: 'strong' })
    releaseSlow(json(page([run('stale')])))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Document stale', { selector: 'strong' })).not.toBeInTheDocument()
  })

  it('loads more with the cursor and never shows a record twice', async () => {
    const api = mockApi((url) =>
      url.searchParams.get('cursor') === 'c1'
        ? json(page([run('b'), run('c')]))
        : json(page([run('a'), run('b')], 'c1')),
    )
    render(<DocumentQueue actor={actor} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await screen.findByText('Document c', { selector: 'strong' })
    expect(screen.getAllByRole('listitem').map((li) => li.textContent?.slice(0, 10))).toEqual([
      'Document a',
      'Document b',
      'Document c',
    ])
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('keeps the list and reports a failed page load', async () => {
    mockApi((url) =>
      url.searchParams.has('cursor')
        ? json({ detail: 'Gateway timeout' }, 504)
        : json(page([run('a')], 'c1')),
    )
    render(<DocumentQueue actor={actor} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load more: Gateway timeout')
    expect(screen.getByText('Document a', { selector: 'strong' })).toBeInTheDocument()
  })
})

describe('mergeRefresh', () => {
  it('replaces the head, keeps the tail and does not duplicate', () => {
    const existing = [run('a'), run('b'), run('c'), run('d')]
    const fresh = [run('z'), run('a', { status: 'failed' }), run('b')]
    const merged = mergeRefresh(existing, fresh, 'fresh-cursor', 'old-cursor')
    expect(merged.items.map((r) => r.run_id)).toEqual(['z', 'a', 'b', 'c', 'd'])
    expect(merged.cursor).toBe('old-cursor')
  })

  it('adopts the fresh cursor when the refresh covered everything loaded', () => {
    const merged = mergeRefresh([run('a')], [run('a'), run('b')], 'fresh', 'old')
    expect(merged.cursor).toBe('fresh')
  })
})

describe('refreshing', () => {
  it('polls while work is active and updates progress, then stops when nothing is active', async () => {
    let n = 0
    const api = mockApi(() => {
      n += 1
      return json(page([n < 3 ? processing('a', 10 * n) : run('a')]))
    })
    render(<DocumentQueue actor={actor} refreshMs={10} />)
    await screen.findByText('Processing')
    await screen.findByText('Ready for review', { selector: '.status' })
    const calls = api.mock.calls.length
    expect(calls).toBe(3)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(api).toHaveBeenCalledTimes(calls)
  })

  it('does not poll at all when nothing is in progress', async () => {
    const api = mockApi(() => json(page([run('a'), failed('f')])))
    render(<DocumentQueue actor={actor} refreshMs={10} />)
    await screen.findByRole('list')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('stops polling on unmount', async () => {
    const api = mockApi(() => json(page([processing('a')])))
    const view = render(<DocumentQueue actor={actor} refreshMs={10} />)
    await waitFor(() => expect(api.mock.calls.length).toBeGreaterThan(2))
    view.unmount()
    const calls = api.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(api).toHaveBeenCalledTimes(calls)
  })

  it('pauses after the refresh limit and resumes on manual refresh', async () => {
    const api = mockApi(() => json(page([processing('a')])))
    render(<DocumentQueue actor={actor} refreshMs={5} maxRefreshes={3} />)
    expect(await screen.findByText(/Automatic refresh is paused/)).toBeInTheDocument()
    expect(api).toHaveBeenCalledTimes(4) // first load + 3 refreshes
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(api.mock.calls.length).toBeGreaterThan(5))
  })

  it('pauses after repeated refresh failures but keeps the data', async () => {
    let n = 0
    mockApi(() => (++n === 1 ? json(page([processing('a')])) : json({ detail: 'down' }, 500)))
    render(<DocumentQueue actor={actor} refreshMs={5} />)
    expect(await screen.findByText(/Automatic refresh is paused/)).toBeInTheDocument()
    expect(screen.getByText('Document a', { selector: 'strong' })).toBeInTheDocument()
  })
})

describe('retry', () => {
  it('sends one request for rapid duplicate clicks and refreshes the list', async () => {
    let release: () => void = () => undefined
    let retried = false
    const api = mockApi((_url, init) => {
      if (init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          release = () => {
            retried = true
            resolve(json({ id: 'new', status: 'queued', status_url: '' }, 202))
          }
        }) as unknown as Response
      }
      return json(
        page(
          retried
            ? [run('new', { status: 'queued', review_ready: false, retry_of_run_id: 'f' }),
               { ...failed('f'), can_retry: false, retried_by_run_id: 'new' }]
            : [failed('f')],
        ),
      )
    })
    render(<DocumentQueue actor={actor} refreshMs={1000} />)
    const button = await screen.findByRole('button', { name: 'Retry' })
    fireEvent.click(button)
    fireEvent.click(button)
    fireEvent.click(button)
    expect(await screen.findByRole('button', { name: 'Retrying…' })).toBeDisabled()
    release()
    await screen.findByText('Retried')
    const posts = api.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(String(posts[0][0])).toBe('/api/extraction-runs/f/retry')
    expect(JSON.parse(String(posts[0][1]?.body))).toEqual({
      workspace_id: 'ws-1',
      user_id: 'user-1',
    })
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('keeps a retry error visible, including across refreshes, and allows trying again', async () => {
    let posts = 0
    mockApi((_url, init) => {
      if (init?.method === 'POST') {
        posts += 1
        return posts === 1
          ? json({ detail: { code: 'forbidden', message: 'You cannot do that in this workspace.' } }, 403)
          : json({ id: 'new' }, 202)
      }
      return json(page([failed('f'), processing('p')]))
    })
    render(<DocumentQueue actor={actor} refreshMs={10} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Retry failed: You cannot do that in this workspace.')
    await new Promise((resolve) => setTimeout(resolve, 60)) // several refreshes happen
    expect(screen.getByRole('alert')).toHaveTextContent('Retry failed')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(posts).toBe(2)
  })

  it('shows a network failure from retry', async () => {
    mockApi((_url, init) => {
      if (init?.method === 'POST') throw new TypeError('network down')
      return json(page([failed('f')]))
    })
    render(<DocumentQueue actor={actor} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Retry failed: network down')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  })
})
