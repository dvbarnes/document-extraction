import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  TextField,
} from '@mui/material'
import type { UseMutationResult } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { ApiError, type NewProject, type Project } from './api'

const NAME_MAX = 200
const DESCRIPTION_MAX = 1000

type Props = {
  open: boolean
  title: string
  submitLabel: string
  initialName?: string
  initialDescription?: string
  mutation: UseMutationResult<Project, Error, NewProject>
  /** Message for errors that are not field validation errors. */
  errorMessage: (error: Error) => string
  /** Clear the fields after a successful save (create) or keep them (edit). */
  resetOnSuccess?: boolean
  onClose: () => void
  onSaved: (project: Project) => void
}

/** The name and description form shared by the create and edit dialogs. */
export default function ProjectFormDialog({
  open,
  title,
  submitLabel,
  initialName = '',
  initialDescription = '',
  mutation,
  errorMessage,
  resetOnSuccess = false,
  onClose,
  onSaved,
}: Props) {
  const [name, setName] = useState(initialName)
  const [description, setDescription] = useState(initialDescription)
  const [nameError, setNameError] = useState<string | null>(null)
  const [descriptionError, setDescriptionError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const saving = mutation.isPending

  function reset() {
    setName(initialName)
    setDescription(initialDescription)
    setNameError(null)
    setDescriptionError(null)
    setFormError(null)
    mutation.reset()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    const trimmedName = name.trim()
    const trimmedDescription = description.trim()
    const nextNameError =
      trimmedName.length === 0
        ? 'Name is required.'
        : trimmedName.length > NAME_MAX
          ? `Name must be at most ${NAME_MAX} characters.`
          : null
    const nextDescriptionError =
      trimmedDescription.length > DESCRIPTION_MAX
        ? `Description must be at most ${DESCRIPTION_MAX} characters.`
        : null
    setNameError(nextNameError)
    setDescriptionError(nextDescriptionError)
    setFormError(null)
    if (nextNameError || nextDescriptionError) return

    mutation.mutate(
      { name: trimmedName, description: trimmedDescription || null },
      {
        onSuccess: (project) => {
          if (resetOnSuccess) reset()
          onSaved(project)
        },
        onError: (error) => {
          // Keep what the user typed; show the error where it belongs.
          let unmapped = true
          if (error instanceof ApiError && error.status === 422) {
            for (const issue of error.issues) {
              const field = issue.loc[issue.loc.length - 1]
              if (field === 'name') {
                setNameError(issue.msg)
                unmapped = false
              } else if (field === 'description') {
                setDescriptionError(issue.msg)
                unmapped = false
              }
            }
          }
          if (unmapped) setFormError(errorMessage(error))
        },
      },
    )
  }

  function close() {
    if (saving) return
    reset()
    onClose()
  }

  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth="sm">
      <form onSubmit={submit} noValidate>
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            {formError && <Alert severity="error">{formError}</Alert>}
            <TextField
              autoFocus
              required
              label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              error={nameError !== null}
              helperText={nameError ?? `${name.length}/${NAME_MAX}`}
              disabled={saving}
              fullWidth
              slotProps={{ htmlInput: { maxLength: NAME_MAX } }}
            />
            <TextField
              label="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              error={descriptionError !== null}
              helperText={descriptionError ?? `${description.length}/${DESCRIPTION_MAX}`}
              disabled={saving}
              multiline
              minRows={3}
              fullWidth
              slotProps={{ htmlInput: { maxLength: DESCRIPTION_MAX } }}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={saving}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="contained"
            disabled={saving}
            startIcon={saving ? <CircularProgress size={16} aria-label="Saving" /> : undefined}
          >
            {submitLabel}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
