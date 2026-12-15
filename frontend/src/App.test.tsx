import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'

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
    render(<App />)
    expect(await screen.findByText('ready')).toBeInTheDocument()
    expect(screen.getByText('database: ok')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/api/health/ready', expect.anything())
  })

  it('shows which dependency is unavailable on 503', async () => {
    mockFetch(503, { status: 'unavailable', checks: { database: 'unavailable' } })
    render(<App />)
    expect(await screen.findByText('not ready')).toBeInTheDocument()
    expect(screen.getByText('database: unavailable')).toBeInTheDocument()
  })

  it('shows the API as unreachable when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')))
    render(<App />)
    expect(await screen.findByText('unreachable')).toBeInTheDocument()
  })
})
