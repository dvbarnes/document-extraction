import ErrorIcon from '@mui/icons-material/Error'
import { Box, Button, Chip, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material'
import type { FieldValue, ReviewField } from './api'
import { clientError, isMissing, sameValue, suggestionText } from './form'

type Props = {
  field: ReviewField
  value: FieldValue
  /** An error the server returned for this field on the last save, if still relevant. */
  serverError: string | null
  /** The saved error, shown until the user edits the value. */
  savedError: string | null
  selected: boolean
  readOnly: boolean
  onSelect: () => void
  onChange: (value: FieldValue) => void
  onEvidence: () => void
}

const BOOLEAN_OPTIONS = [
  { value: '', label: 'Not set' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
]

export default function FieldRow({
  field,
  value,
  serverError,
  savedError,
  selected,
  readOnly,
  onSelect,
  onChange,
  onEvidence,
}: Props) {
  const inputId = `field-${field.id}`
  const missing = isMissing(value)
  const edited = !sameValue(value, field.suggestion)
  const limitError = clientError(field, value)
  const error = limitError ?? serverError ?? savedError
  const text = typeof value === 'boolean' || value === null ? '' : String(value)
  const evidence = field.evidence

  const common = {
    id: inputId,
    label: field.display_name,
    required: field.required,
    disabled: readOnly,
    fullWidth: true,
    size: 'small' as const,
    error: Boolean(error),
    onFocus: onSelect,
  }
  const counter = field.max_length !== null ? `${text.length}/${field.max_length}` : undefined
  const helper = error ?? counter
  let control
  if (field.type === 'boolean') {
    control = (
      <TextField
        {...common}
        select
        value={value === null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value === '' ? null : e.target.value === 'true')}
        helperText={helper}
      >
        {BOOLEAN_OPTIONS.map((o) => (
          <MenuItem key={o.value} value={o.value}>
            {o.label}
          </MenuItem>
        ))}
      </TextField>
    )
  } else if (field.type === 'date') {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text))
    control = (
      <TextField
        {...common}
        type={iso || text === '' ? 'date' : 'text'}
        slotProps={{ inputLabel: { shrink: true } }}
        placeholder="YYYY-MM-DD"
        value={text}
        onChange={(e) => onChange(e.target.value)}
        helperText={helper}
      />
    )
  } else if (field.type === 'integer' || field.type === 'decimal') {
    control = (
      <TextField
        {...common}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        slotProps={{ htmlInput: { inputMode: field.type === 'integer' ? 'numeric' : 'decimal' } }}
        helperText={helper}
      />
    )
  } else {
    const long = field.max_length === null || field.max_length > 200
    control = (
      <TextField
        {...common}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        multiline={long}
        minRows={long ? 3 : undefined}
        slotProps={{ htmlInput: field.max_length !== null ? { maxLength: field.max_length } : {} }}
        helperText={helper}
      />
    )
  }

  return (
    <Paper
      variant="outlined"
      data-testid={`row-${field.id}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      sx={{
        p: 1.5,
        borderColor: error ? 'error.main' : selected ? 'primary.main' : undefined,
        borderWidth: selected || error ? 2 : 1,
        bgcolor: selected ? 'action.hover' : undefined,
      }}
    >
      <Stack direction="row" spacing={1} sx={{ mb: 1, flexWrap: 'wrap', alignItems: 'center', minHeight: 24 }}>
        {missing && !error && (
          <Chip size="small" color="warning" label={field.required ? 'Missing (required)' : 'Missing'} />
        )}
        {error && <Chip size="small" color="error" icon={<ErrorIcon />} label="Needs a fix" />}
        {edited && <Chip size="small" variant="outlined" color="primary" label="Edited" />}
      </Stack>
      {control}
      {missing && !error && (
        <Typography variant="body2" color="warning.dark" sx={{ mt: 0.5 }}>
          Not found in the document
        </Typography>
      )}
      <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: 'center', flexWrap: 'wrap' }}>
        <Typography variant="caption" color="text.secondary">
          Suggested: {suggestionText(field)}
          {field.confidence !== null && ` (${Math.round(Number(field.confidence) * 100)}% confidence)`}
        </Typography>
        {edited && !readOnly && (
          <Button size="small" aria-label={`Reset ${field.display_name}`} onClick={() => onChange(field.suggestion)}>
            Reset
          </Button>
        )}
        <Box sx={{ flex: 1 }} />
        {evidence?.page ? (
          <Button size="small" aria-label={`Show evidence for ${field.display_name}, page ${evidence.page}`} onClick={onEvidence}>
            Page {evidence.page} ›
          </Button>
        ) : null}
      </Stack>
      {evidence && (evidence.quote || !evidence.bbox) && (
        <Typography variant="caption" component="div" color="text.secondary" sx={{ mt: 0.5 }}>
          {evidence.quote && <>“{evidence.quote}” </>}
          {!evidence.bbox && <Chip size="small" variant="outlined" label="no position" />}
        </Typography>
      )}
    </Paper>
  )
}
