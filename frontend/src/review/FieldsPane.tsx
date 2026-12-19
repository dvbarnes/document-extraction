import { Alert, Link, Stack, Typography } from '@mui/material'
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

  return (
    <Stack spacing={1.5}>
      {attention.length > 0 ? (
        <Alert severity={attention.some((r) => r.error) ? 'error' : 'warning'}>
          <Typography variant="subtitle2" component="div">
            {attention.length} {attention.length === 1 ? 'field needs' : 'fields need'} attention
          </Typography>
          <Stack component="ul" sx={{ m: 0, pl: 2 }}>
            {attention.map((r) => (
              <li key={r.field.id}>
                <Link
                  component="button"
                  type="button"
                  onClick={() => {
                    onSelect(r.field.id)
                    document.getElementById(`field-${r.field.id}`)?.focus()
                  }}
                >
                  {r.field.display_name}
                </Link>
                {' – '}
                {r.error ?? 'missing'}
              </li>
            ))}
          </Stack>
        </Alert>
      ) : (
        <Alert severity="success">No fields need attention.</Alert>
      )}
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
    </Stack>
  )
}
