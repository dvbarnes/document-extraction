import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Link as MuiLink,
  MenuItem,
  TextField,
} from '@mui/material'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { listSchemas } from '../schemas/api'

type Props = {
  projectId: string
  currentSchemaId: string | null
  /** The document's first extraction: a schema must be chosen and nothing is replaced. */
  first?: boolean
  /** True when saved or unsaved edits would be replaced. */
  hasEdits: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: (schemaId: string | null) => void
}

const ALL = { q: '', sort: 'name', order: 'asc', limit: 100 } as const

/**
 * Starts an extraction. For a re-run it asks first: the new values replace the
 * current ones, including edits. For a first extraction it asks for a schema.
 */
export default function RerunDialog({ projectId, currentSchemaId, first = false, hasEdits, busy, onCancel, onConfirm }: Props) {
  const [chosen, setChosen] = useState<string | null>(null)
  const schemas = useQuery({
    queryKey: ['schemas', projectId, 'rerun-choices'],
    queryFn: ({ signal }) => listSchemas(projectId, ALL, null, signal),
    retry: false,
  })
  const items = schemas.data?.items ?? []
  const selected = chosen ?? currentSchemaId ?? ''
  const action = first ? 'Start extraction' : 'Re-run extraction'
  const noSchemas = first && schemas.isSuccess && items.length === 0
  return (
    <Dialog open onClose={busy ? undefined : onCancel} fullWidth maxWidth="xs" aria-labelledby="rerun-title">
      <DialogTitle id="rerun-title">{first ? 'Start extraction' : 'Re-run extraction?'}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ mb: 2 }}>
          {first ? (
            noSchemas ? (
              <>
                This project has no schemas yet.{' '}
                <MuiLink component={Link} to={`/projects/${projectId}/schemas/new`}>
                  Create a schema
                </MuiLink>{' '}
                first.
              </>
            ) : (
              'Choose the schema to extract. The values appear here when it finishes.'
            )
          ) : (
            <>
              {hasEdits
                ? 'Your edits will be replaced by the new extraction. '
                : 'The new values will replace the current ones. '}
              The previous values stay visible until it finishes.
            </>
          )}
        </DialogContentText>
        {first && schemas.isError && (
          <DialogContentText color="error">The schemas could not be loaded.</DialogContentText>
        )}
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
        <Button
          variant="contained"
          disabled={busy || (first && !items.some((s) => s.id === selected))}
          onClick={() => onConfirm(first ? selected : chosen)}
        >
          {action}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
