import {
  Alert,
  Box,
  Button,
  Container,
  Link as MuiLink,
  List,
  ListItemButton,
  ListItemText,
  Skeleton,
  Stack,
  Typography,
} from '@mui/material'
import { Link, useParams } from 'react-router'
import { useProject } from '../projects/queries'
import { useSchemas } from './queries'

export default function SchemasPage() {
  const { projectId = '' } = useParams()
  const project = useProject(projectId)
  const schemas = useSchemas(projectId)
  const items = schemas.data?.pages.flatMap((page) => page.items) ?? []
  const canEdit = project.data?.role === 'owner' || project.data?.role === 'admin'

  return (
    <Container maxWidth="md" sx={{ py: 4 }}>
      <MuiLink component={Link} to={`/projects/${projectId}`}>
        Back to project
      </MuiLink>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, my: 2 }}
      >
        <Typography variant="h4" component="h1">
          Extraction schemas
        </Typography>
        {canEdit && (
          <Button variant="contained" component={Link} to={`/projects/${projectId}/schemas/new`}>
            New schema
          </Button>
        )}
      </Stack>

      {schemas.isPending && (
        <Box role="status" aria-label="Loading schemas">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} variant="rounded" height={56} sx={{ mb: 1 }} />
          ))}
        </Box>
      )}
      {schemas.isError && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void schemas.refetch()}>
              Retry
            </Button>
          }
        >
          Schemas could not be loaded.
        </Alert>
      )}
      {schemas.isSuccess && items.length === 0 && (
        <Typography>
          No schemas yet.{canEdit ? ' Create one to define the fields to extract.' : ''}
        </Typography>
      )}
      {items.length > 0 && (
        <List aria-label="Schemas">
          {items.map((schema) => (
            <ListItemButton key={schema.id} component={Link} to={`/projects/${projectId}/schemas/${schema.id}`}>
              <ListItemText
                primary={schema.name}
                secondary={`Version ${schema.latest_version_number} · ${schema.field_count} ${
                  schema.field_count === 1 ? 'field' : 'fields'
                }`}
              />
            </ListItemButton>
          ))}
        </List>
      )}
      {schemas.hasNextPage && (
        <Button onClick={() => void schemas.fetchNextPage()} disabled={schemas.isFetchingNextPage}>
          Load more
        </Button>
      )}
    </Container>
  )
}
