import { useEffect, useState } from 'react'
import { fetchReadiness, type Readiness } from './api'

type ApiState =
  | { kind: 'checking' }
  | { kind: 'reachable'; readiness: Readiness }
  | { kind: 'unreachable' }

function App() {
  const [api, setApi] = useState<ApiState>({ kind: 'checking' })

  useEffect(() => {
    const controller = new AbortController()
    fetchReadiness(controller.signal)
      .then((readiness) => setApi({ kind: 'reachable', readiness }))
      .catch(() => {
        if (!controller.signal.aborted) setApi({ kind: 'unreachable' })
      })
    return () => controller.abort()
  }, [])

  return (
    <main>
      <h1>Document Extraction</h1>
      <p>
        API: <StatusBadge state={api} />
      </p>
      {api.kind === 'reachable' && (
        <ul aria-label="Dependency checks">
          {Object.entries(api.readiness.checks).map(([name, status]) => (
            <li key={name}>
              {name}: {status}
            </li>
          ))}
        </ul>
      )}
    </main>
  )
}

function StatusBadge({ state }: { state: ApiState }) {
  if (state.kind === 'checking') {
    return <span className="status status-checking">checking…</span>
  }
  if (state.kind === 'unreachable') {
    return <span className="status status-unavailable">unreachable</span>
  }
  const { status } = state.readiness
  return <span className={`status status-${status}`}>{status === 'ok' ? 'ready' : 'not ready'}</span>
}

export default App
