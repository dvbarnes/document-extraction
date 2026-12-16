import { Alert, Button, Container, Link as MuiLink, Skeleton, Typography } from '@mui/material'
import { Link, useParams } from 'react-router'
import DocumentTable from '../documents/DocumentTable'
import { ApiError } from './api'
import { useProject } from './queries'

export default function ProjectPage() {
  const { projectId = '' } = useParams()
  const project = useProject(projectId)

  return (
    <Container maxWidth="lg" sx={{ py: 4 }}>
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
          <Typography variant="h4" component="h1" sx={{ overflowWrap: 'anywhere', mt: 1 }}>
            {project.data.name}
          </Typography>
          {project.data.description && (
            <Typography color="text.secondary" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {project.data.description}
            </Typography>
          )}
          <DocumentTable project={project.data} />
        </>
      )}
    </Container>
  )
}
