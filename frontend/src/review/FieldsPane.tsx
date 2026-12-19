import { Alert, Box, Link, Paper, Stack } from '@mui/material'
import type { FieldValue, Review } from './api'
import FieldRow from './FieldRow'
import { clientError, isMissing } from './form'

type Props = {
  review: Review
  valueOf: (field: Review['fields'][number]) => FieldValue
  dirtyIds: string[]
  serverErrors: Record<string, string>
  selectedId: string | null
  readOnly: boolean
  onSelect: (id: string) => void
  onChange: (id: string, value: FieldValue) => void
  onEvidence: (id: string) => void
}

export default function FieldsPane({
  review,
  valueOf,
  dirtyIds,
  serverErrors,
  selectedId,
  readOnly,
  onSelect,
  onChange,
  onEvidence,
}: Props) {
  const rows = review.fields.map((field) => {
    const value = valueOf(field)
    const serverError = serverErrors[field.id] ?? null
    // A saved error describes the saved value, so it ends once the user edits it.
    const savedError = dirtyIds.includes(field.id) ? null : (field.error?.message ?? null)
    const error = clientError(field, value) ?? serverError ?? savedError
    return { field, value, serverError, savedError, error, missing: isMissing(value) }
  })
  const attention = rows.filter((r) => r.error || r.missing)

  function focus(id: string) {
    onSelect(id)
    document.getElementById(`field-${id}`)?.focus()
  }

  return (
    <Stack spacing={1}>
      {attention.length > 0 ? (
        <Alert severity={attention.some((r) => r.error) ? 'error' : 'warning'} sx={{ py: 0 }}>
          <Box component="span" sx={{ fontWeight: 500 }}>
            {attention.length} {attention.length === 1 ? 'field needs' : 'fields need'} attention:
          </Box>{' '}
          {attention.map((r, i) => (
            <span key={r.field.id}>
              {i > 0 && ', '}
              <Link component="button" type="button" sx={{ verticalAlign: 'baseline' }} onClick={() => focus(r.field.id)}>
                {r.field.display_name}
              </Link>
            </span>
          ))}
        </Alert>
      ) : (
        <Alert severity="success" sx={{ py: 0 }}>
          No fields need attention.
        </Alert>
      )}
      <Paper variant="outlined" sx={{ overflow: 'hidden' }}>
        {rows.map((r) => (
          <FieldRow
            key={r.field.id}
            field={r.field}
            value={r.value}
            serverError={r.serverError}
            savedError={r.savedError}
            selected={r.field.id === selectedId}
            readOnly={readOnly}
            onSelect={() => onSelect(r.field.id)}
            onChange={(v) => onChange(r.field.id, v)}
            onEvidence={() => onEvidence(r.field.id)}
          />
        ))}
      </Paper>
    </Stack>
  )
}
