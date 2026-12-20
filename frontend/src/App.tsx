import { AppBar, Box, Container, Link as MuiLink, Toolbar, Typography } from '@mui/material'
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider'
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs'
import { Link, Navigate, Route, Routes } from 'react-router'
import ProjectPage from './projects/ProjectPage'
import ProjectsPage from './projects/ProjectsPage'
import ReviewPage from './review/ReviewPage'
import SchemaEditorPage from './schemas/SchemaEditorPage'
import SchemasPage from './schemas/SchemasPage'

function App() {
  return (
    // Full-height column: the header keeps its size and only the content below
    // it scrolls, so long pages never push the header off screen.
    <LocalizationProvider dateAdapter={AdapterDayjs}>
      <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <Header />
        <Box component="main" sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
          <Routes>
            <Route path="/" element={<Navigate to="/projects" replace />} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/projects/:projectId" element={<ProjectPage />} />
            <Route path="/projects/:projectId/schemas" element={<SchemasPage />} />
            <Route path="/projects/:projectId/schemas/:schemaId" element={<SchemaEditorPage />} />
            <Route path="/projects/:projectId/documents/:documentId/review" element={<ReviewPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Box>
      </Box>
    </LocalizationProvider>
  )
}

function Header() {
  return (
    <AppBar position="static" sx={{ flexShrink: 0 }}>
      <Toolbar>
        <Typography variant="h6" component={Link} to="/projects" sx={{ color: 'inherit', textDecoration: 'none' }}>
          Document Extraction
        </Typography>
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

export default App
