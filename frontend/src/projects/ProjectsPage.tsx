import DeleteIcon from '@mui/icons-material/Delete'
import EditIcon from '@mui/icons-material/Edit'
import {
  Alert,
  Box,
  Button,
  Container,
  IconButton,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Skeleton,
  Snackbar,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { Project } from './api'
import CreateProjectDialog from './CreateProjectDialog'
import DeleteProjectDialog from './DeleteProjectDialog'
import EditProjectDialog from './EditProjectDialog'
import { useProjects } from './queries'

export default function ProjectsPage() {
  const navigate = useNavigate()
  const projects = useProjects()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [created, setCreated] = useState<Project | null>(null)
  // Set by the project page after a successful delete.
  const location = useLocation()
  const deletedName = (location.state as { deletedProjectName?: string } | null)?.deletedProjectName
  const [deletedNotice, setDeletedNotice] = useState(deletedName !== undefined)
  const [toDelete, setToDelete] = useState<Project | null>(null)
  const [toEdit, setToEdit] = useState<Project | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)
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
              // The actions sit beside the link rather than on top of it (MUI's
              // secondaryAction), so long text can never run underneath them.
              <ListItem key={project.id} disablePadding divider>
                <ListItemButton
                  component={Link}
                  to={`/projects/${project.id}`}
                  sx={{ flex: 1, minWidth: 0 }}
                >
                  <ListItemText
                    primary={project.name}
                    secondary={project.description}
                    slotProps={{
                      // Long names stay on one line; the full name is in the tooltip.
                      primary: { noWrap: true, title: project.name },
                      // Descriptions show at most two lines.
                      secondary: {
                        sx: {
                          overflowWrap: 'anywhere',
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        },
                      },
                    }}
                  />
                </ListItemButton>
                <Stack direction="row" spacing={0.5} sx={{ flexShrink: 0, px: 1 }}>
                  {(project.role === 'owner' || project.role === 'admin') && (
                    <Tooltip title="Edit project">
                      <IconButton
                        color="primary"
                        aria-label={`Edit ${project.name}`}
                        onClick={() => setToEdit(project)}
                      >
                        <EditIcon />
                      </IconButton>
                    </Tooltip>
                  )}
                  {project.role === 'owner' && (
                    <Tooltip title="Delete project">
                      <IconButton
                        color="error"
                        aria-label={`Delete ${project.name}`}
                        onClick={() => setToDelete(project)}
                      >
                        <DeleteIcon />
                      </IconButton>
                    </Tooltip>
                  )}
                </Stack>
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
      {toEdit && (
        <EditProjectDialog
          key={toEdit.id}
          project={toEdit}
          open
          onClose={() => setToEdit(null)}
          onSaved={() => {
            setToEdit(null)
            setSavedNotice(true)
          }}
        />
      )}
      <Snackbar
        open={savedNotice}
        autoHideDuration={6000}
        onClose={(_, reason) => reason !== 'clickaway' && setSavedNotice(false)}
        message="Project saved"
      />
      {toDelete && (
        <DeleteProjectDialog
          project={toDelete}
          open
          onClose={() => setToDelete(null)}
          onDeleted={() => {
            setToDelete(null)
            setDeletedNotice(true)
          }}
        />
      )}
      <Snackbar
        open={deletedNotice}
        autoHideDuration={6000}
        onClose={(_, reason) => {
          if (reason === 'clickaway') return
          setDeletedNotice(false)
          // Clear the state so a reload doesn't show the notice again.
          void navigate('.', { replace: true, state: null })
        }}
        message="Project deleted"
      />
    </Container>
  )
}
