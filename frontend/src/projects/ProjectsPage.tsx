import {
  Alert,
  Box,
  Button,
  Container,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Skeleton,
  Snackbar,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import type { Project } from './api'
import CreateProjectDialog from './CreateProjectDialog'
import { useProjects } from './queries'

export default function ProjectsPage() {
  const navigate = useNavigate()
  const projects = useProjects()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [created, setCreated] = useState<Project | null>(null)
  const items = projects.data?.pages.flatMap((page) => page.items) ?? []

  return (
    <Container maxWidth="md" sx={{ py: 4 }}>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, mb: 3 }}
      >
        <Typography variant="h4" component="h1">
          Projects
        </Typography>
        <Button variant="contained" onClick={() => setDialogOpen(true)}>
          Create project
        </Button>
      </Stack>

      {projects.isPending && (
        <Box aria-label="Loading projects" role="status">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} variant="rounded" height={56} sx={{ mb: 1 }} />
          ))}
        </Box>
      )}

      {projects.isError && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void projects.refetch()}>
              Retry
            </Button>
          }
        >
          Projects could not be loaded.
        </Alert>
      )}

      {projects.isSuccess && items.length === 0 && (
        <Stack spacing={2} sx={{ alignItems: 'flex-start' }}>
          <Typography>No projects yet</Typography>
          <Button variant="outlined" onClick={() => setDialogOpen(true)}>
            Create project
          </Button>
        </Stack>
      )}

      {projects.isSuccess && items.length > 0 && (
        <>
          <List aria-label="Projects" disablePadding>
            {items.map((project) => (
              <ListItem key={project.id} disablePadding divider>
                <ListItemButton component={Link} to={`/projects/${project.id}`}>
                  <ListItemText
                    primary={project.name}
                    secondary={project.description}
                    slotProps={{ primary: { sx: { overflowWrap: 'anywhere' } }, secondary: { sx: { overflowWrap: 'anywhere' } } }}
                  />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
          {projects.hasNextPage && (
            <Button
              sx={{ mt: 2 }}
              onClick={() => void projects.fetchNextPage()}
              disabled={projects.isFetchingNextPage}
            >
              Load more
            </Button>
          )}
          {projects.isFetchNextPageError && (
            <Alert severity="error" sx={{ mt: 2 }}>
              More projects could not be loaded.
            </Alert>
          )}
        </>
      )}

      <CreateProjectDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreated={(project) => {
          setDialogOpen(false)
          setCreated(project)
        }}
      />
      <Snackbar
        open={created !== null}
        autoHideDuration={8000}
        onClose={(_, reason) => reason !== 'clickaway' && setCreated(null)}
        message="Project created"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              const id = created?.id
              setCreated(null)
              if (id) void navigate(`/projects/${id}`)
            }}
          >
            Open
          </Button>
        }
      />
    </Container>
  )
}
