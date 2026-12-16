import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, mockApi, renderApp } from './test-utils'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('App', () => {
  it('shows a not-found page with a link to projects', () => {
    mockApi(() => json(404, {}))
    renderApp('/nowhere')
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute('href', '/projects')
  })

  it('shows only the app name in the header, with no API status', () => {
    mockApi(() => json(404, {}))
    renderApp('/nowhere')
    const header = screen.getByRole('banner')
    expect(header).toHaveTextContent(/^Document Extraction$/)
    expect(fetch).not.toHaveBeenCalledWith('/api/health/ready', expect.anything())
  })
})
