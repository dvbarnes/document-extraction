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
import type { DocumentItem } from './api'
import { useDeleteDocument } from './queries'

type Props = {
  projectId: string
  document: DocumentItem | null
  onClose: () => void
  onDeleted: () => void
}

export default function DeleteDocumentDialog({ projectId, document, onClose, onDeleted }: Props) {
  const remove = useDeleteDocument(projectId)
  const deleting = remove.isPending

  function close() {
    if (deleting) return
    remove.reset()
    onClose()
  }

  function confirm() {
    if (deleting || !document) return
    remove.mutate(document.id, {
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
          ? 'This document no longer exists, or you cannot delete it.'
          : 'The document could not be deleted. Please try again.'
  }

  return (
    <Dialog open={document !== null} onClose={close} fullWidth maxWidth="xs">
      <DialogTitle>Delete document?</DialogTitle>
      <DialogContent>
        {errorMessage && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {errorMessage}
          </Alert>
        )}
        <DialogContentText sx={{ overflowWrap: 'anywhere' }}>
          “{document?.title}” and its uploaded file will be permanently deleted. You can't undo this.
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
