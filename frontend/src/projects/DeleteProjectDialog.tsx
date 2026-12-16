import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
} from '@mui/material'
import { ApiError, type Project } from './api'
import { useDeleteProject } from './queries'

type Props = {
  project: Project
  open: boolean
  onClose: () => void
  onDeleted: () => void
}

export default function DeleteProjectDialog({ project, open, onClose, onDeleted }: Props) {
  const remove = useDeleteProject()
  const deleting = remove.isPending

  function close() {
    if (deleting) return
    remove.reset()
    onClose()
  }

  function confirm() {
    if (deleting) return
    remove.mutate(project.id, { onSuccess: onDeleted })
  }

  let errorMessage: string | null = null
  if (remove.isError) {
    const error = remove.error
    errorMessage =
      error instanceof ApiError && error.status === 403
        ? 'Only the project owner can delete it.'
        : error instanceof ApiError && error.status === 404
          ? 'This project no longer exists.'
          : 'The project could not be deleted. Please try again.'
  }

  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth="xs">
      <DialogTitle>Delete project?</DialogTitle>
      <DialogContent>
        {errorMessage && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {errorMessage}
          </Alert>
        )}
        <DialogContentText sx={{ overflowWrap: 'anywhere' }}>
          “{project.name}” will be removed for everyone in the project. You can't undo this.
        </DialogContentText>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={deleting}>
          Cancel
        </Button>
        <Button
          color="error"
          variant="contained"
          onClick={confirm}
          disabled={deleting}
          startIcon={deleting ? <CircularProgress size={16} aria-label="Deleting" /> : undefined}
        >
          Delete
        </Button>
      </DialogActions>
    </Dialog>
  )
}
