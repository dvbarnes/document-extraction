import { Box, Button, Chip, MenuItem, Stack, TextField, Typography } from '@mui/material'
import type { FieldValue, ReviewField } from './api'
import DateInput from './DateInput'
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
    // Names always sit above the input, so an empty field never looks filled in.
    placeholder: 'Not found',
    slotProps: { inputLabel: { shrink: true } },
  }
  // The counter shows while the field is selected or close to its limit.
  const nearLimit = field.max_length !== null && text.length >= field.max_length * 0.9
  const counter = field.max_length !== null && (selected || nearLimit) ? `${text.length}/${field.max_length}` : undefined
  const helper = error ?? counter
  const accent = error ? 'error.main' : missing ? 'warning.main' : selected ? 'primary.main' : 'transparent'
  const confidence = field.confidence !== null ? `${Math.round(Number(field.confidence) * 100)}% confidence` : null
  let control
  if (field.type === 'boolean') {
    control = (
      <TextField
        {...common}
        select
        slotProps={{ ...common.slotProps, select: { displayEmpty: true } }}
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
    control = (
      <DateInput
        id={inputId}
        label={field.display_name}
        value={text}
        required={field.required}
        disabled={readOnly}
        error={Boolean(error)}
        helperText={helper}
        onFocus={onSelect}
        onChange={onChange}
      />
    )
  } else if (field.type === 'integer' || field.type === 'decimal') {
    control = (
      <TextField
        {...common}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        slotProps={{ ...common.slotProps, htmlInput: { inputMode: field.type === 'integer' ? 'numeric' : 'decimal' } }}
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
        slotProps={{ ...common.slotProps, htmlInput: field.max_length !== null ? { maxLength: field.max_length } : {} }}
        helperText={helper}
      />
    )
  }

  return (
    <Box
      data-testid={`row-${field.id}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      sx={{
        px: 1.5,
        pt: 1.5,
        pb: 1,
        borderLeft: 3,
        borderLeftColor: accent,
        // Alternate rows are shaded so each field reads as its own block.
        bgcolor: selected ? 'action.selected' : undefined,
        '&:nth-of-type(even)': { bgcolor: selected ? 'action.selected' : 'grey.100' },
        '& + &': { borderTop: 1, borderTopColor: 'divider' },
        // Field names stand out from the values.
        '& .MuiInputLabel-root': { color: 'text.primary' },
        '& .MuiInputLabel-root.Mui-error': { color: 'error.main' },
        '& .MuiInputLabel-root.Mui-focused': { color: 'primary.main' },
        '& .MuiInputBase-root, & .MuiPickersInputBase-root': { bgcolor: 'background.paper' },
      }}
    >
      {control}
      <Stack
        direction="row"
        spacing={1}
        sx={{ mt: 0.5, alignItems: 'center', flexWrap: 'wrap', minHeight: 28, color: 'text.secondary' }}
      >
        {missing && !error && (
          <Typography variant="caption" color="warning.dark">
            {field.required ? 'Missing (required)' : 'Missing'} · not found in the document
          </Typography>
        )}
        {edited ? (
          <>
            <Typography variant="caption" color="primary">
              Edited
            </Typography>
            <Typography variant="caption" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              · Suggested: {suggestionText(field)}
              {confidence && ` (${confidence})`}
            </Typography>
            {!readOnly && (
              <Button
                size="small"
                sx={{ minWidth: 0, py: 0 }}
                aria-label={`Reset ${field.display_name}`}
                onClick={() => onChange(field.suggestion)}
              >
                Reset
              </Button>
            )}
          </>
        ) : (
          !missing && confidence && <Typography variant="caption">{confidence}</Typography>
        )}
        <Box sx={{ flex: 1 }} />
        {evidence?.page ? (
          <Button
            size="small"
            sx={{ minWidth: 0, py: 0, textTransform: 'none' }}
            aria-label={`Show evidence for ${field.display_name}, page ${evidence.page}`}
            onClick={onEvidence}
          >
            p. {evidence.page} ›
          </Button>
        ) : null}
      </Stack>
      {selected && evidence && (evidence.quote || !evidence.bbox) && (
        <Typography variant="caption" component="div" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          {evidence.quote && <>“{evidence.quote}” </>}
          {!evidence.bbox && <Chip size="small" variant="outlined" label="no position" />}
        </Typography>
      )}
    </Box>
  )
}
