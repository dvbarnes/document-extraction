// The dev server proxies /api to the backend (see vite.config.ts). In other
// environments set VITE_API_BASE_URL to the API's origin.
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? ''

export type Readiness = {
  status: 'ok' | 'unavailable'
  checks: Record<string, 'ok' | 'unavailable'>
}

export async function fetchReadiness(signal?: AbortSignal): Promise<Readiness> {
  const response = await fetch(`${API_BASE_URL}/api/health/ready`, { signal })
  // 503 still carries a readiness body describing which check failed.
  if (response.ok || response.status === 503) {
    return (await response.json()) as Readiness
  }
  throw new Error(`Unexpected response from API: ${response.status}`)
}
