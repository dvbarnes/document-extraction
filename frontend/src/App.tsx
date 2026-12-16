import { AppBar, Box, Container, Link as MuiLink, Toolbar, Typography } from '@mui/material'
import { useEffect, useState } from 'react'
import { Link, Navigate, Route, Routes } from 'react-router'
import { fetchReadiness, type Readiness } from './api'
import ProjectPage from './projects/ProjectPage'
import ProjectsPage from './projects/ProjectsPage'

type ApiState =
  | { kind: 'checking' }
  | { kind: 'reachable'; readiness: Readiness }
  | { kind: 'unreachable' }

function App() {
  return (
    // Full-height column: the header keeps its size and only the content below
    // it scrolls, so long pages never push the header off screen.
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Header />
      <Box component="main" sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
        <Routes>
          <Route path="/" element={<Navigate to="/projects" replace />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectId" element={<ProjectPage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Box>
    </Box>
  )
}

function Header() {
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
    <AppBar position="static" sx={{ flexShrink: 0 }}>
      <Toolbar sx={{ gap: 2, flexWrap: 'wrap' }}>
        <Typography variant="h6" component={Link} to="/projects" sx={{ color: 'inherit', textDecoration: 'none', flexGrow: 1 }}>
          Document Extraction
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
          <span>
            API: <StatusBadge state={api} />
          </span>
          {api.kind === 'reachable' && (
            <ul aria-label="Dependency checks" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {Object.entries(api.readiness.checks).map(([name, status]) => (
                <li key={name}>
                  {name}: {status}
                </li>
              ))}
            </ul>
          )}
        </Box>
      </Toolbar>
    </AppBar>
  )
}

function NotFound() {
  return (
    <Container maxWidth="md" sx={{ py: 4 }}>
      <Typography variant="h4" component="h1" gutterBottom>
        Page not found
      </Typography>
      <MuiLink component={Link} to="/projects">
        Back to projects
      </MuiLink>
    </Container>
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
