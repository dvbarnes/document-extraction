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
import { useState, type FormEvent } from 'react'
import { ApiError, type Project } from './api'
import { useCreateProject } from './queries'

const NAME_MAX = 200
const DESCRIPTION_MAX = 1000

type Props = { open: boolean; onClose: () => void; onCreated: (project: Project) => void }

export default function CreateProjectDialog({ open, onClose, onCreated }: Props) {
  const create = useCreateProject()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [nameError, setNameError] = useState<string | null>(null)
  const [descriptionError, setDescriptionError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const saving = create.isPending

  function reset() {
    setName('')
    setDescription('')
    setNameError(null)
    setDescriptionError(null)
    setFormError(null)
    create.reset()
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

    create.mutate(
      { name: trimmedName, description: trimmedDescription || null },
      {
        onSuccess: (project) => {
          reset()
          onCreated(project)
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
          if (unmapped) setFormError('The project could not be created. Please try again.')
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
        <DialogTitle>Create project</DialogTitle>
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
              helperText={nameError}
              disabled={saving}
              fullWidth
            />
            <TextField
              label="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              error={descriptionError !== null}
              helperText={descriptionError}
              disabled={saving}
              multiline
              minRows={3}
              fullWidth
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
            Create
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
