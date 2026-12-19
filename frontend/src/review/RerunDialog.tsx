import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  MenuItem,
  TextField,
} from '@mui/material'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { listSchemas } from '../schemas/api'

type Props = {
  projectId: string
  currentSchemaId: string | null
  /** True when saved or unsaved edits would be replaced. */
  hasEdits: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: (schemaId: string | null) => void
}

const ALL = { q: '', sort: 'name', order: 'asc', limit: 100 } as const

/** Asks before re-running: the new values replace the current ones, including edits. */
export default function RerunDialog({ projectId, currentSchemaId, hasEdits, busy, onCancel, onConfirm }: Props) {
  const [chosen, setChosen] = useState<string | null>(null)
  const schemas = useQuery({
    queryKey: ['schemas', projectId, 'rerun-choices'],
    queryFn: ({ signal }) => listSchemas(projectId, ALL, null, signal),
    retry: false,
  })
  const items = schemas.data?.items ?? []
  const selected = chosen ?? currentSchemaId ?? ''
  return (
    <Dialog open onClose={busy ? undefined : onCancel} fullWidth maxWidth="xs" aria-labelledby="rerun-title">
      <DialogTitle id="rerun-title">Re-run extraction?</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ mb: 2 }}>
          {hasEdits
            ? 'Your edits will be replaced by the new extraction. '
            : 'The new values will replace the current ones. '}
          The previous values stay visible until it finishes.
        </DialogContentText>
        {items.length > 0 && (
          <TextField
            select
            fullWidth
            size="small"
            label="Schema"
            value={items.some((s) => s.id === selected) ? selected : ''}
            onChange={(e) => setChosen(e.target.value)}
            helperText="Uses the latest version of the schema."
          >
            {items.map((s) => (
              <MenuItem key={s.id} value={s.id}>
                {s.name}
              </MenuItem>
            ))}
          </TextField>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" disabled={busy} onClick={() => onConfirm(chosen)}>
          Re-run extraction
        </Button>
      </DialogActions>
    </Dialog>
  )
}
