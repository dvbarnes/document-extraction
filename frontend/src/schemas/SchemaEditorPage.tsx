import { Alert, Button, Container, Link as MuiLink, Skeleton, Typography } from '@mui/material'
import { Link, useParams } from 'react-router'
import { ApiError } from '../projects/api'
import { useProject } from '../projects/queries'
import SchemaForm from './SchemaForm'
import { useSchema } from './queries'

export default function SchemaEditorPage() {
  const { projectId = '', schemaId = '' } = useParams()
  const isNew = schemaId === 'new'
  const project = useProject(projectId)
  const schema = useSchema(projectId, schemaId, !isNew)
  const canEdit = project.data?.role === 'owner' || project.data?.role === 'admin'

  let content
  if (project.isPending || (!isNew && schema.isPending)) {
    content = (
      <div role="status" aria-label="Loading schema">
        <Skeleton variant="text" height={56} width="50%" />
        <Skeleton variant="rounded" height={160} />
      </div>
    )
  } else if (project.isError || schema.isError) {
    const notFound =
      (project.error instanceof ApiError && project.error.status === 404) ||
      (schema.error instanceof ApiError && schema.error.status === 404)
    content = notFound ? (
      <Typography variant="h5" component="h1">
        This schema doesn't exist or you don't have access
      </Typography>
    ) : (
      <Alert
        severity="error"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => void (project.isError ? project.refetch() : schema.refetch())}
          >
            Retry
          </Button>
        }
      >
        The schema could not be loaded.
      </Alert>
    )
  } else if (isNew && !canEdit) {
    content = (
      <Typography variant="h5" component="h1">
        Only owners and admins can create schemas
      </Typography>
    )
  } else {
    content = (
      // One form per schema. Saving keeps the form state, so edits are never lost.
      <SchemaForm
        key={schemaId}
        projectId={projectId}
        schema={schema.data ?? null}
        readOnly={!canEdit}
      />
    )
  }

  return (
    <Container maxWidth="md" sx={{ py: 4 }}>
      <MuiLink component={Link} to={`/projects/${projectId}/schemas`}>
        All schemas
      </MuiLink>
      {content}
    </Container>
  )
}
