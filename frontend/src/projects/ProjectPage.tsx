import { Alert, Box, Button, Container, Link as MuiLink, Skeleton, Stack, Typography } from '@mui/material'
import { Link, useParams } from 'react-router'
import DocumentTable from '../documents/DocumentTable'
import UploadButton from '../documents/UploadButton'
import { useUploads } from '../documents/useUploads'
import { ApiError } from './api'
import { useProject } from './queries'

export default function ProjectPage() {
  const { projectId = '' } = useParams()
  const project = useProject(projectId)
  const uploads = useUploads(projectId)

  return (
    // A full-height column so the document grid can take the rest of the page.
    <Container
      maxWidth="lg"
      sx={{ py: 4, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}
    >
      {project.isPending && (
        <div role="status" aria-label="Loading project">
          <Skeleton variant="text" height={56} width="50%" />
          <Skeleton variant="text" width="80%" />
        </div>
      )}
      {project.isError &&
        (project.error instanceof ApiError && project.error.status === 404 ? (
          <>
            <Typography variant="h5" component="h1" gutterBottom>
              This project doesn't exist or you don't have access
            </Typography>
            <MuiLink component={Link} to="/projects">
              Back to projects
            </MuiLink>
          </>
        ) : (
          <Alert
            severity="error"
            action={
              <Button color="inherit" size="small" onClick={() => void project.refetch()}>
                Retry
              </Button>
            }
          >
            The project could not be loaded.
          </Alert>
        ))}
      {project.isSuccess && (
        <>
          <MuiLink component={Link} to="/projects">
            All projects
          </MuiLink>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={2}
            sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'flex-start' }, mt: 1 }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="h4" component="h1" sx={{ overflowWrap: 'anywhere' }}>
                {project.data.name}
              </Typography>
              {project.data.description && (
                <Typography color="text.secondary" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {project.data.description}
                </Typography>
              )}
            </Box>
            <Stack direction="row" spacing={1} sx={{ flexShrink: 0, alignItems: 'flex-start' }}>
              <Button component={Link} to={`/projects/${project.data.id}/schemas`} variant="outlined">
                Schemas
              </Button>
              {project.data.role !== 'viewer' && <UploadButton onFiles={uploads.add} />}
            </Stack>
          </Stack>
          <DocumentTable project={project.data} uploads={uploads} />
        </>
      )}
    </Container>
  )
}
