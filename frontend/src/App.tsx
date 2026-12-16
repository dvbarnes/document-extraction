import { useEffect, useMemo, useState } from 'react'
import { fetchReadiness, type Readiness } from './api'
import DocumentQueue from './DocumentQueue'

type ApiState =
  | { kind: 'checking' }
  | { kind: 'reachable'; readiness: Readiness }
  | { kind: 'unreachable' }

// Until authentication exists (DVB-39) the workspace and user come from the URL:
// /?workspace=<uuid>&user=<uuid>
function actorFromLocation() {
  const params = new URLSearchParams(window.location.search)
  const workspaceId = params.get('workspace')
  const userId = params.get('user')
  return workspaceId && userId ? { workspaceId, userId } : null
}

function App() {
  const actor = useMemo(() => actorFromLocation(), [])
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
      {actor ? (
        <DocumentQueue actor={actor} />
      ) : (
        <p>Add ?workspace=&lt;id&gt;&amp;user=&lt;id&gt; to the address to see the document queue.</p>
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
