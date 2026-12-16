import { Alert, Button, Container, Link as MuiLink, Skeleton, Stack, Typography } from '@mui/material'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import DocumentTable from '../documents/DocumentTable'
import { ApiError } from './api'
import DeleteProjectDialog from './DeleteProjectDialog'
import { useProject } from './queries'

export default function ProjectPage() {
  const { projectId = '' } = useParams()
  const navigate = useNavigate()
  const project = useProject(projectId)
  const [deleteOpen, setDeleteOpen] = useState(false)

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
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={2}
            sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, mt: 1 }}
          >
            <Typography variant="h4" component="h1" sx={{ overflowWrap: 'anywhere' }}>
              {project.data.name}
            </Typography>
            {project.data.role === 'owner' && (
              <Button color="error" variant="outlined" onClick={() => setDeleteOpen(true)}>
                Delete project
              </Button>
            )}
          </Stack>
          {project.data.description && (
            <Typography color="text.secondary" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {project.data.description}
            </Typography>
          )}
          <DocumentTable project={project.data} />
          <DeleteProjectDialog
            project={project.data}
            open={deleteOpen}
            onClose={() => setDeleteOpen(false)}
            onDeleted={() =>
              void navigate('/projects', { state: { deletedProjectName: project.data.name } })
            }
          />
        </>
      )}
    </Container>
  )
}
