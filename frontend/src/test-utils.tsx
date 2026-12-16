import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { vi } from 'vitest'
import App from './App'
import LocationProbe from './LocationProbe'

export function renderApp(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

export type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

const DOCUMENTS_PATH = /^\/api\/projects\/[^/]+\/documents(\/|$)/

/**
 * Stubs fetch. The readiness probe is answered automatically, and so are
 * document requests (an empty list) unless ``documents`` handles them.
 */
export function mockApi(route: Route, documents?: Route) {
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/health/ready') {
      return Promise.resolve(json(200, { status: 'ok', checks: { database: 'ok' } }))
    }
    if (DOCUMENTS_PATH.test(url.pathname)) {
      return Promise.resolve(
        documents ? documents(url, init) : json(200, { items: [], next_cursor: null }),
      )
    }
    return Promise.resolve(route(url, init))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

export function project(n: number, description: string | null = null) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    name: `Project ${n}`,
    description,
    role: 'owner',
    created_at: '2026-12-16T10:00:00Z',
    updated_at: '2026-12-16T10:00:00Z',
  }
}
