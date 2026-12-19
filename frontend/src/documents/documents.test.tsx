import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp, type Route } from '../test-utils'

const PROJECT = project(1)
const BASE = `/api/projects/${PROJECT.id}/documents`

type Role = 'owner' | 'admin' | 'reviewer' | 'viewer'

function doc(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `d-${n}`,
    title: `Document ${n}`,
    created_at: '2026-12-16T10:00:00Z',
    review_available: false,
    latest_version: {
      id: `v-${n}`,
      version_number: 1,
      status: 'ready',
      original_filename: `file-${n}.pdf`,
      size_bytes: 2048,
      rejection: null,
      created_at: '2026-12-16T10:00:00Z',
      ...over,
    },
  }
}

const page = (items: unknown[], next: string | null = null) =>
  json(200, { items, next_cursor: next })

function setup(documents: Route, role: Role = 'owner', path = `/projects/${PROJECT.id}`) {
  const fetchMock = mockApi(
    (url) =>
      url.pathname === `/api/projects/${PROJECT.id}`
        ? json(200, { ...PROJECT, role })
        : json(404, { detail: { code: 'not_found', message: 'nope' } }),
    documents,
  )
  renderApp(path)
  return fetchMock
}

const listCalls = (fetchMock: ReturnType<typeof mockApi>) =>
  fetchMock.mock.calls
    .filter(([u, init]) => String(u).startsWith(`${BASE}?`) && (init?.method ?? 'GET') === 'GET')
    .map(([u]) => new URL(String(u), 'http://localhost'))

const lastList = (fetchMock: ReturnType<typeof mockApi>) => listCalls(fetchMock).at(-1)!
const location = () => screen.getByTestId('location').textContent ?? ''
// A DataGrid column header. Once sorted, its name also includes the sort icon's label.
const columnHeader = (name: string) => screen.getByRole('columnheader', { name: new RegExp(`^${name}`) })
// Clicking a column header's title sorts by that column.
const sortHeader = (name: string) => within(columnHeader(name)).getByText(name)
// Opens a column's filter panel from its column menu.
async function openFilter(name: string) {
  await userEvent.click(within(columnHeader(name)).getByLabelText(`${name} column menu`))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Filter' }))
  return screen.findByRole('dialog', { name: 'Show filters' })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('document table states', () => {
  it('shows skeleton rows while loading', async () => {
    setup(() => new Promise<Response>(() => {}))
    const grid = await screen.findByRole('grid', { name: 'Documents' })
    expect(grid.querySelector('.MuiDataGrid-skeletonLoadingOverlay')).not.toBeNull()
  })

  it('shows an error and retries', async () => {
    let calls = 0
    setup(() => (++calls === 1 ? json(500, { detail: 'boom' }) : page([doc(1)])))
    expect(await screen.findByRole('alert')).toHaveTextContent('The documents could not be loaded')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Document 1')).toBeInTheDocument()
  })

  it('shows the empty project state with an upload button', async () => {
    setup(() => page([]))
    expect(await screen.findByText('No documents yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Upload PDF' })).toHaveLength(2)
  })

  it('shows no upload button in the empty state for viewers', async () => {
    setup(() => page([]), 'viewer')
    expect(await screen.findByText('No documents yet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upload PDF' })).not.toBeInTheDocument()
  })

  it('shows the no-match state and clears filters', async () => {
    const fetchMock = setup((url) => (url.searchParams.get('q') ? page([]) : page([doc(1)])), 'owner',
      `/projects/${PROJECT.id}?q=zzz`)
    expect(await screen.findByText('No documents match these filters')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByText('Document 1')).toBeInTheDocument()
    expect(location()).toBe(`/projects/${PROJECT.id}`)
    expect(lastList(fetchMock).searchParams.has('q')).toBe(false)
  })

  it('links a document with a finished extraction to its review page', async () => {
    setup(() => page([doc(1), { ...doc(2), review_available: true }]))
    const link = await screen.findByRole('link', { name: 'Document 2' })
    expect(link).toHaveAttribute('href', `/projects/${PROJECT.id}/documents/d-2/review`)
    expect(screen.queryByRole('link', { name: 'Document 1' })).not.toBeInTheDocument()
  })

  it('links the file name of every checked document to its review page', async () => {
    setup(() => page([doc(1), doc(2, { status: 'pending_upload' }), doc(3, { status: 'rejected' })]))
    const link = await screen.findByRole('link', { name: 'file-1.pdf' })
    expect(link).toHaveAttribute('href', `/projects/${PROJECT.id}/documents/d-1/review`)
    expect(screen.getByText('file-2.pdf')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'file-2.pdf' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'file-3.pdf' })).not.toBeInTheDocument()
  })

  it('renders each row with status, rejection reason and size', async () => {
    setup(() =>
      page([
        doc(1, { original_filename: 'invoice.pdf', size_bytes: 1536 }),
        doc(2, {
          status: 'rejected',
          rejection: { code: 'not_a_pdf', message: 'That is not a PDF.' },
        }),
      ]),
    )
    const row = (await screen.findByText('Document 1')).closest<HTMLElement>('[role="row"]')!
    expect(within(row).getByText('invoice.pdf')).toBeInTheDocument()
    expect(within(row).getByText('Ready')).toBeInTheDocument()
    expect(within(row).getByText('1.5 KB')).toBeInTheDocument()
    await userEvent.hover(screen.getByText('Rejected'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('That is not a PDF.')
  })
})

describe('filters, sorting and URL', () => {
  it('sorts by header and keeps it in the URL', async () => {
    const fetchMock = setup(() => page([doc(1)]))
    await screen.findByText('Document 1')
    expect(lastList(fetchMock).searchParams.get('sort')).toBe('uploaded_at')
    await userEvent.click(sortHeader('Title'))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('sort')).toBe('title'))
    expect(lastList(fetchMock).searchParams.get('order')).toBe('asc')
    expect(location()).toContain('sort=title')
    await waitFor(() => expect(columnHeader('Title')).toHaveAttribute('aria-sort', 'ascending'))
    await userEvent.click(sortHeader('Title'))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('order')).toBe('desc'))
    await userEvent.click(sortHeader('Size'))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('sort')).toBe('size'))
    expect(lastList(fetchMock).searchParams.get('order')).toBe('desc')
  })

  it('debounces the title filter', async () => {
    const fetchMock = setup(() => page([doc(1)]))
    await screen.findByText('Document 1')
    const panel = await openFilter('Title')
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = listCalls(fetchMock).length
    const input = within(panel).getByRole('textbox', { name: 'Value' })
    fireEvent.change(input, { target: { value: 'inv' } })
    fireEvent.change(input, { target: { value: 'invoice' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(listCalls(fetchMock)).toHaveLength(before)
    await act(() => vi.advanceTimersByTimeAsync(100))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('q')).toBe('invoice'))
    expect(listCalls(fetchMock)).toHaveLength(before + 1)
    expect(location()).toContain('q=invoice')
  })

  it('filters by status from the column, then removes the filter', async () => {
    const fetchMock = setup(() => page([doc(1)]))
    await screen.findByText('Document 1')
    const panel = await openFilter('Status')
    await userEvent.click(within(panel).getByRole('combobox', { name: 'Value' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Rejected' }))
    await userEvent.click(within(panel).getByRole('combobox', { name: 'Value' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Ready' }))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('status')).toBe('rejected,ready'))
    expect(location()).toContain('status=rejected%2Cready')

    await userEvent.click(within(panel).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(lastList(fetchMock).searchParams.has('status')).toBe(false))
    expect(location()).toBe(`/projects/${PROJECT.id}`)
  })

  it('filters the Uploaded column by a date range', async () => {
    const fetchMock = setup(() => page([doc(1)]))
    await screen.findByText('Document 1')
    const panel = await openFilter('Uploaded')
    fireEvent.change(within(panel).getByLabelText('Uploaded from'), { target: { value: '2026-12-01' } })
    fireEvent.change(within(panel).getByLabelText('Uploaded to'), { target: { value: '2026-12-31' } })
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('uploaded_to')).toBe('2026-12-31'))
    expect(lastList(fetchMock).searchParams.get('uploaded_from')).toBe('2026-12-01')
    expect(location()).toContain('from=2026-12-01')
    expect(location()).toContain('to=2026-12-31')
  })

  it('restores the filter, sort and page size from the URL, one filter only', async () => {
    const fetchMock = setup(
      () => page([doc(1)]),
      'owner',
      `/projects/${PROJECT.id}?q=abc&status=ready&sort=size&order=asc&limit=50`,
    )
    await screen.findByText('Document 1')
    const params = lastList(fetchMock).searchParams
    expect(params.get('q')).toBe('abc')
    // The grid shows one filter at a time, so a second one in the URL is dropped.
    expect(params.has('status')).toBe(false)
    expect(params.get('sort')).toBe('size')
    expect(params.get('order')).toBe('asc')
    expect(params.get('limit')).toBe('50')
    expect(within(columnHeader('Title')).getByLabelText('Show filters')).toBeInTheDocument()
    const panel = await openFilter('Title')
    expect(within(panel).getByRole('textbox', { name: 'Value' })).toHaveValue('abc')
  })
})

describe('paging', () => {
  const pages: Route = (url) => {
    switch (url.searchParams.get('cursor')) {
      case 'c2':
        return page([doc(3)], 'c3')
      case 'c3':
        return page([doc(5)], null)
      default:
        return page([doc(1)], 'c2')
    }
  }

  it('moves next and previous with a cursor stack', async () => {
    const fetchMock = setup(pages)
    await screen.findByText('Document 1')
    const previous = screen.getByRole('button', { name: /previous page/i })
    const next = screen.getByRole('button', { name: /next page/i })
    expect(previous).toBeDisabled()
    await userEvent.click(next)
    expect(await screen.findByText('Document 3')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByText('Document 5')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /previous page/i }))
    expect(await screen.findByText('Document 3')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /previous page/i }))
    expect(await screen.findByText('Document 1')).toBeInTheDocument()
    expect(listCalls(fetchMock).some((u) => u.searchParams.get('cursor') === 'c3')).toBe(true)
  })

  it('returns to the first page when the sort or page size changes', async () => {
    const fetchMock = setup(pages)
    await screen.findByText('Document 1')
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    await screen.findByText('Document 3')
    await userEvent.click(sortHeader('Title'))
    await waitFor(() => expect(lastList(fetchMock).searchParams.has('cursor')).toBe(false))
    expect(await screen.findByText('Document 1')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('combobox', { name: /rows per page/i }))
    await userEvent.click(await screen.findByRole('option', { name: '50' }))
    await waitFor(() => expect(lastList(fetchMock).searchParams.get('limit')).toBe('50'))
    expect(location()).toContain('limit=50')
  })
})

/** A minimal XMLHttpRequest whose PUT outcome the test controls. */
class FakeXhr {
  static puts: { url: string; headers: Record<string, string> }[] = []
  static status = 200
  upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  status = 0
  private url = ''
  private headers: Record<string, string> = {}
  open(_method: string, url: string) {
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  send() {
    FakeXhr.puts.push({ url: this.url, headers: this.headers })
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })
    this.status = FakeXhr.status
    queueMicrotask(() => this.onload?.())
  }
}

function pdf(name = 'new.pdf', size = 1000) {
  const file = new File(['x'.repeat(10)], name, { type: 'application/pdf' })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

describe('upload', () => {
  beforeEach(() => {
    FakeXhr.puts = []
    FakeXhr.status = 200
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
  })

  const START = {
    document_id: 'd-9',
    version_id: 'v-9',
    upload_url: 'https://storage.test/put',
    upload_headers: { 'Content-Type': 'application/pdf' },
    complete_url: `${BASE}/d-9/versions/v-9/complete`,
  }

  function uploadSetup(complete: Route) {
    let uploaded = false
    const fetchMock = setup((url, init) => {
      if (init?.method === 'POST' && url.pathname === BASE) return json(201, START)
      if (init?.method === 'POST' && url.pathname === START.complete_url) {
        const response = complete(url, init)
        return response
      }
      if (init?.method === 'POST') return json(404, {})
      return uploaded ? page([doc(1), doc(9, { original_filename: 'new.pdf' })]) : page([doc(1)])
    }, 'reviewer')
    return {
      fetchMock,
      markUploaded: () => {
        uploaded = true
      },
    }
  }

  it('uploads a PDF and refreshes the table', async () => {
    let markUploaded = () => {}
    const ctx = uploadSetup(() => {
      markUploaded()
      return json(200, doc(9))
    })
    markUploaded = ctx.markUploaded
    await screen.findByText('Document 1')
    await userEvent.upload(screen.getByTestId('upload-input'), pdf())
    expect(await screen.findByText('Document 9')).toBeInTheDocument()
    expect(FakeXhr.puts).toEqual([
      { url: START.upload_url, headers: { 'Content-Type': 'application/pdf' } },
    ])
    const body = JSON.parse(
      String(ctx.fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')?.[1]?.body),
    )
    expect(body).toEqual({ filename: 'new.pdf', size_bytes: 1000, content_type: 'application/pdf' })
    expect(JSON.stringify(body)).not.toContain('user')
  })

  it('shows the rejection message', async () => {
    const ctx = uploadSetup(() =>
      json(422, { detail: { code: 'not_a_pdf', message: 'That is not a PDF.' } }),
    )
    await screen.findByText('Document 1')
    await userEvent.upload(screen.getByTestId('upload-input'), pdf())
    expect(await screen.findByText(/new\.pdf: That is not a PDF\./)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(ctx.fetchMock).toBeDefined()
  })

  it('retries completion after a 503', async () => {
    let calls = 0
    uploadSetup(() =>
      ++calls === 1
        ? json(503, { detail: { code: 'storage_unavailable', message: 'Storage unavailable.' } })
        : json(200, doc(9)),
    )
    await screen.findByText('Document 1')
    await userEvent.upload(screen.getByTestId('upload-input'), pdf())
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/uploaded/)).toBeInTheDocument()
    expect(calls).toBe(2)
    expect(FakeXhr.puts).toHaveLength(1) // the file is not sent again
  })

  it('offers to start again after a 410', async () => {
    uploadSetup(() => json(410, { detail: { code: 'upload_expired', message: 'Expired.' } }))
    await screen.findByText('Document 1')
    await userEvent.upload(screen.getByTestId('upload-input'), pdf())
    expect(await screen.findByRole('button', { name: 'Start again' })).toBeInTheDocument()
  })

  it('checks type and size in the browser', async () => {
    const ctx = uploadSetup(() => json(200, doc(9)))
    await screen.findByText('Document 1')
    const input = screen.getByTestId('upload-input')
    await userEvent.upload(
      input,
      new File(['hi'], 'notes.txt', { type: 'text/plain' }),
      // The input's accept attribute would filter this out in the test, so skip it.
    )
    fireEvent.change(input, {
      target: { files: [new File(['hi'], 'notes.txt', { type: 'text/plain' })] },
    })
    fireEvent.change(input, { target: { files: [pdf('huge.pdf', 60 * 1024 * 1024)] } })
    expect(await screen.findByText(/notes\.txt: Only PDF files can be uploaded/)).toBeInTheDocument()
    expect(await screen.findByText(/huge\.pdf: The file is larger/)).toBeInTheDocument()
    expect(ctx.fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false)
  })

  it('hides the upload button for viewers', async () => {
    setup(() => page([doc(1)]), 'viewer')
    await screen.findByText('Document 1')
    expect(screen.queryByRole('button', { name: 'Upload PDF' })).not.toBeInTheDocument()
  })
})

describe('delete', () => {
  it('hides the delete action from reviewers and viewers', async () => {
    for (const role of ['reviewer', 'viewer'] as const) {
      setup(() => page([doc(1)]), role)
      await screen.findByText('Document 1')
      expect(screen.queryByRole('button', { name: /Delete Document 1/ })).not.toBeInTheDocument()
      vi.unstubAllGlobals()
      document.body.innerHTML = ''
    }
  })

  it('deletes after confirmation and refreshes', async () => {
    let deleted = false
    let release: () => void = () => {}
    const fetchMock = setup((url, init) => {
      if (init?.method === 'DELETE') {
        return new Promise<Response>((resolve) => {
          release = () => {
            deleted = true
            resolve(new Response(null, { status: 204 }))
          }
        }) as unknown as Response
      }
      void url
      return deleted ? page([]) : page([doc(1, { original_filename: 'f.pdf' })])
    }, 'admin')
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Document 1' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete document?' })
    expect(dialog).toHaveTextContent('Document 1')
    expect(dialog).toHaveTextContent("You can't undo this")
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => release())
    expect(await screen.findByText('No documents yet')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const call = fetchMock.mock.calls.find(([, i]) => i?.method === 'DELETE')
    expect(String(call?.[0])).toBe(`${BASE}/d-1`)
  })

  it('goes back a page when the current page empties', async () => {
    let deleted = false
    setup((url, init) => {
      if (init?.method === 'DELETE') {
        deleted = true
        return new Response(null, { status: 204 })
      }
      if (url.searchParams.get('cursor') === 'c2') return page(deleted ? [] : [doc(2)])
      return page([doc(1)], 'c2')
    })
    await screen.findByText('Document 1')
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Document 2' }))
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }),
    )
    expect(await screen.findByText('Document 1')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /previous page/i })).toBeDisabled()
  })

  it('shows document_in_use in the dialog', async () => {
    setup((_, init) =>
      init?.method === 'DELETE'
        ? json(409, {
            detail: {
              code: 'document_in_use',
              message: "This document has extraction runs and can't be deleted.",
            },
          })
        : page([doc(1)]),
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Document 1' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "This document has extraction runs and can't be deleted.",
    )
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled()
  })
})
