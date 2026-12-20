import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, project, renderApp, type Route } from '../test-utils'
import type { Review, ReviewField } from './api'

// PDF.js is not run in jsdom. The fake document has three Letter-sized pages.
const opened = vi.hoisted(() => ({ fail: false, urls: [] as string[] }))
vi.mock('./pdf', () => ({
  openPdf: vi.fn(async (url: string) => {
    opened.urls.push(url)
    if (opened.fail) throw new Error('bad pdf')
    return {
      numPages: 3,
      destroy: () => {},
      getPage: async () => ({
        width: 612,
        height: 792,
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      }),
    }
  }),
}))

const PROJECT = project(1)
const DOC = 'd-1'
const REVIEW_URL = `/api/projects/${PROJECT.id}/documents/${DOC}/review`
const PAGE = `/projects/${PROJECT.id}/documents/${DOC}/review`

const VENDOR = 'f-vendor'
const DUE = 'f-due'
const PAID = 'f-paid'
const TOTAL = 'f-total'
const NOTES = 'f-notes'

function field(over: Partial<ReviewField> & Pick<ReviewField, 'id' | 'display_name' | 'type'>): ReviewField {
  return {
    required: false,
    max_length: null,
    suggestion: null,
    confidence: null,
    evidence: null,
    value: null,
    edited: false,
    missing: false,
    error: null,
    ...over,
  }
}

function makeReview(over: Partial<Review> = {}): Review {
  return {
    document_id: DOC,
    title: 'Invoice 7',
    file_name: 'invoice-7.pdf',
    run: {
      id: 'run-1',
      extracted_at: '2026-12-18T09:30:00Z',
      schema_id: 's-1',
      schema_name: 'Invoice',
      schema_version_number: 3,
    },
    revision: null,
    fields: [
      field({
        id: VENDOR,
        display_name: 'Vendor',
        type: 'string',
        required: true,
        max_length: 10,
        suggestion: 'Acme Ltd',
        value: 'Acme Ltd',
        confidence: '0.9100',
        evidence: {
          page: 2,
          quote: 'Acme Ltd',
          source: 'native',
          bbox: { x: 72, y: 100, width: 200, height: 14 },
          page_width: 612,
          page_height: 792,
        },
      }),
      field({
        id: DUE,
        display_name: 'Due date',
        type: 'date',
        suggestion: '2026-01-31',
        value: '2026-01-31',
        confidence: '0.5000',
        evidence: { page: 3, quote: 'Due Jan 31', source: 'ocr', bbox: null, page_width: null, page_height: null },
      }),
      field({ id: PAID, display_name: 'Paid', type: 'boolean', missing: true }),
      field({
        id: TOTAL,
        display_name: 'Total',
        type: 'decimal',
        required: true,
        suggestion: '12,5',
        value: '12,5',
        error: { code: 'invalid_type', message: 'Enter a number, such as 12.50.' },
      }),
      field({ id: NOTES, display_name: 'Notes', type: 'string', suggestion: 'See page 1', value: 'See page 1' }),
    ],
    rerun: null,
    can_edit: true,
    ...over,
  }
}

type Handlers = Partial<Record<'get' | 'put' | 'approve' | 'rerun' | 'file', Route>>

function setup(initial: Review | Route = makeReview(), handlers: Handlers = {}, path = PAGE) {
  let current: Review | null = typeof initial === 'function' ? null : initial
  const documents: Route = (url, init) => {
    const method = init?.method ?? 'GET'
    const route = url.pathname
    if (route === `${REVIEW_URL}/file`) return handlers.file?.(url, init) ?? json(200, { url: 'https://files.test/a.pdf', expires_in_seconds: 300 })
    if (route === `${REVIEW_URL}/approve`) return handlers.approve?.(url, init) ?? json(500, {})
    if (route === `${REVIEW_URL}/rerun`) return handlers.rerun?.(url, init) ?? json(500, {})
    if (route === REVIEW_URL && method === 'PUT') return handlers.put?.(url, init) ?? json(500, {})
    if (route === REVIEW_URL) {
      if (handlers.get) return handlers.get(url, init)
      return typeof initial === 'function' ? initial(url, init) : json(200, current)
    }
    return json(404, { detail: { code: 'not_found', message: 'nope' } })
  }
  const fetchMock = mockApi((url) => {
    if (url.pathname === `/api/projects/${PROJECT.id}`) return json(200, PROJECT)
    if (url.pathname === `/api/projects/${PROJECT.id}/schemas`) {
      return json(200, { items: [{ id: 's-1', name: 'Invoice', latest_version_number: 3, field_count: 5, updated_at: '2026-12-01T00:00:00Z' }], next_cursor: null })
    }
    return json(404, { detail: { code: 'not_found', message: 'nope' } })
  }, documents)
  renderApp(path)
  return {
    fetchMock,
    setCurrent: (r: Review) => {
      current = r
    },
    bodies: (suffix: string, method: string) =>
      fetchMock.mock.calls
        .filter(([u, init]) => new URL(String(u), 'http://localhost').pathname === `${REVIEW_URL}${suffix}` && (init?.method ?? 'GET') === method)
        .map(([, init]) => JSON.parse(String(init?.body))),
  }
}

const location = () => screen.getByTestId('location').textContent ?? ''
const input = (name: string | RegExp) => screen.getByRole('textbox', { name }) as HTMLInputElement
const row = (id: string) => screen.getByTestId(`row-${id}`)
const loaded = () => screen.findByRole('heading', { name: 'invoice-7.pdf' })

beforeEach(() => {
  opened.fail = false
  opened.urls = []
  window.localStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('rendering', () => {
  it('shows the header without a run id and the status separate from approval', async () => {
    setup(makeReview({ revision: { revision_number: 2, status: 'draft', created_at: '2026-12-18T10:00:00Z' } }))
    await loaded()
    expect(screen.getByText(/Invoice · version 3 · extracted/)).toBeInTheDocument()
    expect(screen.getByText('Draft saved (rev 2)')).toBeInTheDocument()
    expect(screen.queryByText(/run-1/)).not.toBeInTheDocument()
    for (const name of ['Save draft', 'Approve']) {
      expect(screen.getByRole('button', { name })).toBeEnabled()
    }
    expect(screen.queryByRole('button', { name: 'Re-run extraction' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to project' })).toHaveAttribute('href', `/projects/${PROJECT.id}`)
    expect(await screen.findByRole('toolbar', { name: 'PDF controls' })).toBeInTheDocument()
    expect(opened.urls).toEqual(['https://files.test/a.pdf'])
  })

  it('shows a control per type with required marker, confidence and character count', async () => {
    setup()
    await loaded()
    expect(input(/^Vendor/)).toBeRequired()
    expect(input(/^Vendor/)).toHaveValue('Acme Ltd')
    expect(within(row(VENDOR)).getByText('91% confidence')).toBeInTheDocument()
    // The suggestion is only repeated once the value differs from it.
    expect(within(row(VENDOR)).queryByText(/Suggested/)).not.toBeInTheDocument()
    // The counter shows for the selected field, or one close to its limit.
    expect(within(row(VENDOR)).queryByText('8/10')).not.toBeInTheDocument()
    await userEvent.click(input(/^Vendor/))
    expect(within(row(VENDOR)).getByText('8/10')).toBeInTheDocument()
    expect(input(/^Total/)).toHaveAttribute('inputmode', 'decimal')
    expect(screen.getByRole('group', { name: /^Due date/ })).toBeInTheDocument()
    expect(document.getElementById(`field-${DUE}`)).toHaveValue('01/31/2026')
    expect(screen.getByRole('combobox', { name: 'Paid' })).toBeInTheDocument()
    // A long text field is multi-line.
    expect(input(/^Notes/).tagName).toBe('TEXTAREA')
  })

  it('marks missing values and server validation errors, and summarizes them', async () => {
    setup()
    await loaded()
    expect(within(row(PAID)).getByText('Missing · not found in the document')).toBeInTheDocument()
    expect(within(row(TOTAL)).getByText('Enter a number, such as 12.50.')).toBeInTheDocument()
    const summary = screen.getByText('2 fields need attention:').closest('[role="alert"]')!
    expect(within(summary as HTMLElement).getByRole('button', { name: 'Paid' })).toBeInTheDocument()
    await userEvent.click(within(summary as HTMLElement).getByRole('button', { name: 'Total' }))
    expect(input(/^Total/)).toHaveFocus()
  })

  it('shows evidence without coordinates as page and quote with no position', async () => {
    setup()
    await loaded()
    const due = within(row(DUE))
    expect(due.getByRole('button', { name: /page 3/ })).toHaveTextContent('p. 3 ›')
    // The quote is shown for the selected field.
    expect(due.queryByText(/Due Jan 31/)).not.toBeInTheDocument()
    await userEvent.click(due.getByRole('button', { name: /page 3/ }))
    expect(due.getByText('no position')).toBeInTheDocument()
    expect(due.getByText(/Due Jan 31/)).toBeInTheDocument()
    expect(within(row(PAID)).queryByRole('button', { name: /page/ })).not.toBeInTheDocument()
  })

  it('is read-only for viewers', async () => {
    setup(makeReview({ can_edit: false }))
    await loaded()
    expect(input(/^Vendor/)).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()
    expect(screen.getByText('You can view this review but not change it.')).toBeInTheDocument()
  })
})

describe('editing', () => {
  it('marks edits and counts them, and stops counting once the value is typed back', async () => {
    setup()
    await loaded()
    await userEvent.clear(input(/^Notes/))
    await userEvent.type(input(/^Notes/), 'Changed')
    expect(within(row(NOTES)).getByText('Edited')).toBeInTheDocument()
    expect(within(row(NOTES)).getByText(/Suggested: See page 1/)).toBeInTheDocument()
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument()
    // Fields have no reset button.
    expect(screen.queryByRole('button', { name: /^Reset/ })).not.toBeInTheDocument()
    await userEvent.clear(input(/^Notes/))
    await userEvent.type(input(/^Notes/), 'See page 1')
    expect(within(row(NOTES)).queryByText('Edited')).not.toBeInTheDocument()
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument()
  })

  it('discards a single change at once', async () => {
    setup()
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(input(/^Notes/)).toHaveValue('See page 1')
    expect(screen.queryByRole('button', { name: 'Discard changes' })).not.toBeInTheDocument()
  })

  it('asks before discarding several changes, and goes back to the saved draft', async () => {
    const review = makeReview({ revision: { revision_number: 1, status: 'draft', created_at: '2026-12-18T10:00:00Z' } })
    review.fields[4] = { ...review.fields[4], value: 'Saved note', edited: true }
    setup(review)
    await loaded()
    expect(screen.queryByRole('button', { name: 'Discard changes' })).not.toBeInTheDocument()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.clear(input(/^Vendor/))
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Discard 2 unsaved changes?' })
    expect(dialog).toHaveTextContent('the saved draft')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(input(/^Notes/)).toHaveValue('Saved note!')

    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(input(/^Notes/)).toHaveValue('Saved note')
    expect(input(/^Vendor/)).toHaveValue('Acme Ltd')
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument()
  })

  it('picks a date from the calendar and saves it as YYYY-MM-DD', async () => {
    const { bodies } = setup(makeReview({ revision: { revision_number: 1, status: 'draft', created_at: '2026-12-18T10:00:00Z' } }), {
      put: () => json(200, makeReview({ revision: { revision_number: 2, status: 'draft', created_at: '2026-12-18T11:00:00Z' } })),
    })
    await loaded()
    await userEvent.click(within(row(DUE)).getByRole('button', { name: /Choose date/ }))
    const calendar = await screen.findByRole('dialog')
    await userEvent.click(within(calendar).getByRole('gridcell', { name: '15' }))
    const ok = within(calendar).queryByRole('button', { name: 'OK' })
    if (ok) await userEvent.click(ok)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(document.getElementById(`field-${DUE}`)).toHaveValue('01/15/2026')
    expect(within(row(DUE)).getByText(/Suggested: 2026-01-31/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(bodies('', 'PUT')).toHaveLength(1))
    expect(bodies('', 'PUT')[0].values[DUE]).toBe('2026-01-15')
  })

  it('puts a picked date back when changes are discarded', async () => {
    setup()
    await loaded()
    await userEvent.click(within(row(DUE)).getByRole('button', { name: /Choose date/ }))
    const calendar = await screen.findByRole('dialog')
    await userEvent.click(within(calendar).getByRole('gridcell', { name: '15' }))
    const ok = within(calendar).queryByRole('button', { name: 'OK' })
    if (ok) await userEvent.click(ok)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(document.getElementById(`field-${DUE}`)).toHaveValue('01/31/2026')
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument()
  })

  it('flags a date that is not YYYY-MM-DD and refuses to save it', async () => {
    const review = makeReview()
    review.fields[1] = { ...review.fields[1], suggestion: 'Jan 31 2026', value: 'Jan 31 2026' }
    const { bodies } = setup(review)
    await loaded()
    expect(within(row(DUE)).getByText('“Jan 31 2026” is not a date. Pick one.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Some values need fixing before saving.')).toBeInTheDocument()
    expect(bodies('', 'PUT')).toHaveLength(0)
  })

  it('shows the counter as an error while over the limit and refuses to save', async () => {
    const review = makeReview()
    review.fields[0] = { ...review.fields[0], suggestion: 'Acme Ltd Holdings', value: 'Acme Ltd Holdings' }
    const { bodies } = setup(review)
    await loaded()
    expect(within(row(VENDOR)).getByText('At most 10 characters.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Some values need fixing before saving.')).toBeInTheDocument()
    expect(bodies('', 'PUT')).toHaveLength(0)
  })
})

describe('evidence navigation', () => {
  it('opens the page and highlights the box at the current zoom and rotation', async () => {
    setup()
    await loaded()
    await screen.findByText('Page 1 of 3')
    await userEvent.click(screen.getByRole('button', { name: /Show evidence for Vendor/ }))
    expect(await screen.findByText('Page 2 of 3')).toBeInTheDocument()
    const mark = await screen.findByTestId('evidence-highlight')
    expect(mark).toHaveAccessibleName('Evidence for Vendor')
    expect(mark).toHaveStyle({ left: '72px', top: '100px', width: '200px', height: '14px' })
    expect(within(mark).getByText('Vendor')).toBeInTheDocument()
    expect(row(VENDOR)).toHaveAttribute('aria-current', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('125%')).toBeInTheDocument()
    expect(screen.getByTestId('evidence-highlight')).toHaveStyle({ left: '90px', top: '125px', width: '250px', height: '17.5px' })

    await userEvent.click(screen.getByRole('button', { name: 'Rotate' }))
    // Rotated 90° at 125%: left = (792 - 100 - 14) * 1.25, top = 72 * 1.25.
    expect(screen.getByTestId('evidence-highlight')).toHaveStyle({ left: '847.5px', top: '90px', width: '17.5px', height: '250px' })
  })

  it('goes to the page but draws no highlight when there are no coordinates', async () => {
    setup()
    await loaded()
    await screen.findByText('Page 1 of 3')
    await userEvent.click(screen.getByRole('button', { name: /Show evidence for Due date/ }))
    expect(await screen.findByText('Page 3 of 3')).toBeInTheDocument()
    expect(screen.queryByTestId('evidence-highlight')).not.toBeInTheDocument()
  })

  it('hides the highlight on other pages', async () => {
    setup()
    await loaded()
    await screen.findByText('Page 1 of 3')
    await userEvent.click(screen.getByRole('button', { name: /Show evidence for Vendor/ }))
    await screen.findByTestId('evidence-highlight')
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Page 3 of 3')).toBeInTheDocument()
    expect(screen.queryByTestId('evidence-highlight')).not.toBeInTheDocument()
  })
})

describe('load failures', () => {
  it('shows an error with retry when the review cannot be loaded', async () => {
    let calls = 0
    setup((() => (++calls === 1 ? json(500, { detail: 'boom' }) : json(200, makeReview()))) as Route)
    expect(await screen.findByRole('alert')).toHaveTextContent('The review could not be loaded.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await loaded()).toBeInTheDocument()
  })

  it('says there is nothing to review for an unknown document', async () => {
    setup((() => json(404, { detail: { code: 'not_found', message: 'Not found.' } })) as Route)
    expect(await screen.findByText('There is nothing to review for this document')).toBeInTheDocument()
  })

  it('shows a skeleton while loading', async () => {
    setup((() => new Promise<Response>(() => {})) as Route)
    expect(await screen.findByRole('status', { name: 'Loading review' })).toBeInTheDocument()
  })

  it('keeps the fields usable when the PDF cannot be opened', async () => {
    opened.fail = true
    setup()
    await loaded()
    expect(await screen.findByText(/The document could not be displayed/)).toBeInTheDocument()
    expect(input(/^Vendor/)).toBeEnabled()
    opened.fail = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument()
  })

  it('shows an error when the file link cannot be fetched', async () => {
    setup(makeReview(), { file: () => json(503, { detail: { code: 'storage_unavailable', message: 'down' } }) })
    await loaded()
    expect(await screen.findByText(/The document could not be displayed/)).toBeInTheDocument()
  })
})

describe('saving', () => {
  const saved = (over: Partial<Review> = {}) =>
    makeReview({ revision: { revision_number: 1, status: 'draft', created_at: '2026-12-18T10:00:00Z' }, ...over })

  it('shows the success message as a toast that closes after 5 seconds unless hovered', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      setup(makeReview(), { put: () => json(200, saved()) })
      await loaded()
      await user.type(input(/^Notes/), '!')
      await user.click(screen.getByRole('button', { name: 'Save draft' }))
      const toast = await screen.findByText('Draft saved. It is not approved yet.')
      // Hovering pauses the timer.
      fireEvent.mouseEnter(toast)
      act(() => vi.advanceTimersByTime(6000))
      expect(screen.getByText('Draft saved. It is not approved yet.')).toBeInTheDocument()
      fireEvent.mouseLeave(toast)
      act(() => vi.advanceTimersByTime(4000))
      expect(screen.getByText('Draft saved. It is not approved yet.')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(2000))
      await waitFor(() => expect(screen.queryByText('Draft saved. It is not approved yet.')).not.toBeInTheDocument())
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the toast with its close button, not with a click elsewhere', async () => {
    setup(makeReview(), { put: () => json(200, saved()) })
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const toast = (await screen.findByText('Draft saved. It is not approved yet.')).closest('[role="alert"]') as HTMLElement
    await userEvent.click(screen.getByRole('heading', { name: 'invoice-7.pdf' }))
    expect(toast).toBeInTheDocument()
    await userEvent.click(within(toast).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByText('Draft saved. It is not approved yet.')).not.toBeInTheDocument())
  })

  it('saves a draft against the loaded run and revision, and never shows it as approved', async () => {
    const { bodies } = setup(makeReview(), { put: () => json(200, saved()) })
    await loaded()
    await userEvent.type(input(/^Notes/), ' more')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Draft saved (rev 1)')).toBeInTheDocument()
    expect(screen.getByText('Draft saved. It is not approved yet.')).toBeInTheDocument()
    expect(screen.queryByText(/Approved/)).not.toBeInTheDocument()
    const [body] = bodies('', 'PUT')
    expect(body).toMatchObject({ run_id: 'run-1', base_revision_number: 0 })
    expect(body.values[NOTES]).toBe('See page 1 more')
    expect(body.values[PAID]).toBeNull()
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument()
  })

  it('approves as a separate action', async () => {
    const { bodies } = setup(makeReview(), {
      approve: () => json(200, saved({ revision: { revision_number: 1, status: 'approved', created_at: '2026-12-18T10:00:00Z' } })),
    })
    await loaded()
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Approved (rev 1)')).toBeInTheDocument()
    expect(bodies('/approve', 'POST')).toHaveLength(1)
    expect(bodies('', 'PUT')).toHaveLength(0)
  })

  it('keeps edits when the save fails and lets the user save again', async () => {
    let calls = 0
    setup(makeReview(), {
      put: () => (++calls === 1 ? json(500, { detail: 'boom' }) : json(200, saved())),
    })
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/Your edits are kept/)).toBeInTheDocument()
    expect(input(/^Notes/)).toHaveValue('See page 1!')
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText('Draft saved (rev 1)')).toBeInTheDocument()
  })

  it('shows server validation errors on the fields and focuses the first', async () => {
    setup(makeReview(), {
      approve: () =>
        json(422, {
          detail: {
            code: 'validation_failed',
            message: 'Some values are not valid.',
            errors: [{ path: PAID, code: 'required', message: 'This field is required.' }],
          },
        }),
    })
    await loaded()
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(/can’t be approved yet/)).toBeInTheDocument()
    expect(within(row(PAID)).getByText('This field is required.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Paid' })).toHaveFocus())
    // Editing the field clears its server error.
    await userEvent.click(screen.getByRole('combobox', { name: 'Paid' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Yes' }))
    expect(within(row(PAID)).queryByText('This field is required.')).not.toBeInTheDocument()
  })

  it('reports a stale revision without losing edits, and reloading keeps them', async () => {
    const { setCurrent, bodies } = setup(makeReview(), {
      put: () => json(409, { detail: { code: 'stale_revision', message: 'stale' } }),
    })
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/Someone else saved changes/)).toBeInTheDocument()
    expect(input(/^Notes/)).toHaveValue('See page 1!')
    // Someone else's revision 4 is now current.
    setCurrent(saved({ revision: { revision_number: 4, status: 'draft', created_at: '2026-12-18T11:00:00Z' } }))
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(await screen.findByText('Draft saved (rev 4)')).toBeInTheDocument()
    expect(input(/^Notes/)).toHaveValue('See page 1!')
    expect(screen.queryByText(/Someone else saved changes/)).not.toBeInTheDocument()
    expect(bodies('', 'PUT')).toHaveLength(1)
  })

  it('refuses a save after a re-run replaced the run, and reloading discards the edits', async () => {
    const { setCurrent } = setup(makeReview(), {
      put: () => json(409, { detail: { code: 'run_replaced', message: 'replaced' } }),
    })
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/A new extraction replaced these values/)).toBeInTheDocument()
    expect(input(/^Notes/)).toHaveValue('See page 1!')
    const fresh = makeReview()
    fresh.run = { ...fresh.run!, id: 'run-2' }
    fresh.fields[4] = { ...fresh.fields[4], suggestion: 'New text', value: 'New text' }
    setCurrent(fresh)
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(input(/^Notes/)).toHaveValue('New text'))
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument()
  })
})

describe('unsaved edits', () => {
  it('asks before leaving with unsaved edits', async () => {
    setup()
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('link', { name: 'Back to project' }))
    const dialog = await screen.findByRole('dialog', { name: 'Leave without saving?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stay' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(location()).toBe(PAGE)
    expect(input(/^Notes/)).toHaveValue('See page 1!')
    await userEvent.click(screen.getByRole('link', { name: 'Back to project' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Leave' }))
    await waitFor(() => expect(location()).toBe(`/projects/${PROJECT.id}`))
  })

  it('leaves without asking when nothing changed', async () => {
    setup()
    await loaded()
    await userEvent.click(screen.getByRole('link', { name: 'Back to project' }))
    await waitFor(() => expect(location()).toBe(`/projects/${PROJECT.id}`))
  })

  it('asks the browser to confirm a reload only while there are edits', async () => {
    setup()
    await loaded()
    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
    await userEvent.type(input(/^Notes/), '!')
    const dirty = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)
  })

  it('keeps edits when a refresh brings new data', async () => {
    const { setCurrent } = setup(makeReview(), {
      put: () => json(409, { detail: { code: 'stale_revision', message: 'stale' } }),
    })
    await loaded()
    await userEvent.type(input(/^Notes/), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/Someone else saved changes/)
    const fresh = makeReview()
    fresh.fields[3] = { ...fresh.fields[3], value: '12.50', suggestion: '12.50', error: null }
    setCurrent(fresh)
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(input(/^Total/)).toHaveValue('12.50'))
    expect(input(/^Notes/)).toHaveValue('See page 1!')
  })
})

describe('re-run', () => {
  const draft = { revision_number: 2, status: 'draft' as const, created_at: '2026-12-18T10:00:00Z' }

  it('shows the new values when the re-run finishes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const running = makeReview({ can_edit: false, rerun: { status: 'processing', percent: 50, error: null } })
      const { setCurrent } = setup(running)
      await loaded()
      expect(screen.getByText(/A new extraction is running \(50%\)/)).toBeInTheDocument()
      const done = makeReview()
      done.run = { ...done.run!, id: 'run-2' }
      done.fields[4] = { ...done.fields[4], suggestion: 'Fresh', value: 'Fresh' }
      setCurrent(done)
      await vi.advanceTimersByTimeAsync(3500)
      await waitFor(() => expect(input(/^Notes/)).toHaveValue('Fresh'))
      expect(screen.queryByText(/A new extraction is running/)).not.toBeInTheDocument()
      expect(input(/^Notes/)).toBeEnabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the previous values and offers retry when the re-run failed', async () => {
    const failed = makeReview({
      revision: draft,
      rerun: { status: 'failed', percent: 50, error: { code: 'ocr_failed', message: 'The scan could not be read.' } },
    })
    const { bodies } = setup(failed, {
      rerun: () => json(202, makeReview({ can_edit: false, rerun: { status: 'queued', percent: 0, error: null } })),
    })
    await loaded()
    expect(await screen.findByText(/The new extraction failed: The scan could not be read\./)).toBeInTheDocument()
    expect(input(/^Vendor/)).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Re-run extraction' }))
    await waitFor(() => expect(bodies('/rerun', 'POST')).toHaveLength(1))
  })

  it('shows progress for a first extraction that has not finished', async () => {
    setup(makeReview({ run: null, fields: [], can_edit: false, rerun: { status: 'processing', percent: 33, error: null } }))
    expect(await screen.findByText(/The document is being extracted \(33%\)/)).toBeInTheDocument()
    expect(screen.queryByText(/previous values/)).not.toBeInTheDocument()
  })
})

describe('first extraction', () => {
  const fresh = () => makeReview({ run: null, fields: [] })
  const queued = () => makeReview({ run: null, fields: [], can_edit: false, rerun: { status: 'queued', percent: 0, error: null } })

  it('shows the PDF and starts an extraction with the chosen schema', async () => {
    const { bodies } = setup(fresh(), { rerun: () => json(202, queued()) })
    await loaded()
    expect(await screen.findByRole('heading', { name: 'Not extracted yet' })).toBeInTheDocument()
    await waitFor(() => expect(opened.urls).toEqual(['https://files.test/a.pdf']))
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Start extraction' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start extraction' })
    const start = within(dialog).getByRole('button', { name: 'Start extraction' })
    expect(start).toBeDisabled()
    fireEvent.mouseDown(await within(dialog).findByRole('combobox', { name: 'Schema' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Invoice' }))
    await userEvent.click(start)
    await waitFor(() => expect(bodies('/rerun', 'POST')).toEqual([{ schema_id: 's-1' }]))
    expect(await screen.findByText(/The document is being extracted \(0%\)/)).toBeInTheDocument()
  })

  it('offers retry when the first extraction failed', async () => {
    const failed = makeReview({
      run: null,
      fields: [],
      rerun: { status: 'failed', percent: 0, error: { code: 'ocr_failed', message: 'The scan could not be read.' } },
    })
    const { bodies } = setup(failed, { rerun: () => json(202, queued()) })
    expect(await screen.findByText(/The extraction failed: The scan could not be read\./)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start extraction' })
    fireEvent.mouseDown(await within(dialog).findByRole('combobox', { name: 'Schema' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Invoice' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start extraction' }))
    await waitFor(() => expect(bodies('/rerun', 'POST')).toHaveLength(1))
  })

  it('tells viewers a reviewer can start it', async () => {
    setup(makeReview({ run: null, fields: [], can_edit: false }))
    expect(await screen.findByText('A reviewer can start an extraction for this document.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start extraction' })).not.toBeInTheDocument()
  })
})

describe('resizing the panes', () => {
  const divider = () => screen.getByRole('separator', { name: 'Resize document and fields' })

  it('moves with the arrow keys within limits, and Enter restores the even split', async () => {
    setup()
    await loaded()
    expect(divider()).toHaveAttribute('aria-valuenow', '50')
    divider().focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    expect(divider()).toHaveAttribute('aria-valuenow', '54')
    await userEvent.keyboard('{End}{ArrowRight}')
    expect(divider()).toHaveAttribute('aria-valuenow', '75')
    await userEvent.keyboard('{Home}{ArrowLeft}')
    expect(divider()).toHaveAttribute('aria-valuenow', '25')
    await userEvent.keyboard('{Enter}')
    expect(divider()).toHaveAttribute('aria-valuenow', '50')
  })

  it('follows a drag and resets on double-click', async () => {
    setup()
    await loaded()
    const container = divider().parentElement!
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 1000 } as DOMRect)
    const target = divider()
    let captured = false
    target.setPointerCapture = () => {
      captured = true
    }
    target.hasPointerCapture = () => captured
    target.releasePointerCapture = () => {
      captured = false
    }
    fireEvent.pointerDown(target, { pointerId: 1, clientX: 600 })
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 400 })
    expect(target).toHaveAttribute('aria-valuenow', '30')
    fireEvent.pointerUp(target, { pointerId: 1 })
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 900 })
    expect(target).toHaveAttribute('aria-valuenow', '30')
    fireEvent.doubleClick(target)
    expect(target).toHaveAttribute('aria-valuenow', '50')
  })

  it('remembers the split in this browser', async () => {
    window.localStorage.setItem('review.split', '62')
    setup()
    await loaded()
    expect(divider()).toHaveAttribute('aria-valuenow', '62')
    divider().focus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(window.localStorage.getItem('review.split')).toBe('60')
  })
})
