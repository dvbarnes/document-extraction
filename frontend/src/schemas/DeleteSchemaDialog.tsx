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
import { ApiError } from '../projects/api'
import type { SchemaSummary } from './api'
import { useDeleteSchema } from './queries'

type Props = {
  projectId: string
  schema: SchemaSummary | null
  onClose: () => void
  onDeleted: () => void
}

export default function DeleteSchemaDialog({ projectId, schema, onClose, onDeleted }: Props) {
  const remove = useDeleteSchema(projectId)
  const deleting = remove.isPending

  function close() {
    if (deleting) return
    remove.reset()
    onClose()
  }

  function confirm() {
    if (deleting || !schema) return
    remove.mutate(schema.id, {
      onSuccess: () => {
        remove.reset()
        onDeleted()
      },
    })
  }

  let errorMessage: string | null = null
  if (remove.isError) {
    const error = remove.error
    errorMessage =
      error instanceof ApiError && error.status === 409
        ? error.message
        : error instanceof ApiError && error.status === 404
          ? 'This schema no longer exists, or you cannot delete it.'
          : 'The schema could not be deleted. Please try again.'
  }

  return (
    <Dialog open={schema !== null} onClose={close} fullWidth maxWidth="xs">
      <DialogTitle>Delete schema?</DialogTitle>
      <DialogContent>
        {errorMessage && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {errorMessage}
          </Alert>
        )}
        <DialogContentText sx={{ overflowWrap: 'anywhere' }}>
          “{schema?.name}” and all its versions will be permanently deleted. You can't undo this.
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
