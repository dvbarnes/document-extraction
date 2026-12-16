import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderApp } from './test-utils'

function mockFetch(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('App', () => {
  it('shows the API as ready when all checks pass', async () => {
    mockFetch(200, { status: 'ok', checks: { database: 'ok' } })
    renderApp('/nowhere')
    expect(await screen.findByText('ready')).toBeInTheDocument()
    expect(screen.getByText('database: ok')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/api/health/ready', expect.anything())
  })

  it('shows a not-found page with a link to projects', async () => {
    mockFetch(200, { status: 'ok', checks: { database: 'ok' } })
    renderApp('/nowhere')
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute('href', '/projects')
  })

  it('shows which dependency is unavailable on 503', async () => {
    mockFetch(503, { status: 'unavailable', checks: { database: 'unavailable' } })
    renderApp('/nowhere')
    expect(await screen.findByText('not ready')).toBeInTheDocument()
    expect(screen.getByText('database: unavailable')).toBeInTheDocument()
  })

  it('shows the API as unreachable when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')))
    renderApp('/nowhere')
    expect(await screen.findByText('unreachable')).toBeInTheDocument()
  })
})
