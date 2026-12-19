import DeleteIcon from '@mui/icons-material/Delete'
import {
  Alert,
  Button,
  Checkbox,
  FormControlLabel,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  TextField,
} from '@mui/material'
import { FIELD_TYPES, type FieldDraft, type FieldType } from './api'
import { MAX_DISPLAY_NAME, MAX_INSTRUCTIONS } from './validation'

type Props = {
  /** 1-based position shown in labels, e.g. "Display name of field 3". */
  position: number
  value: FieldDraft
  errors: Record<string, string>
  readOnly: boolean
  /** The field has never been saved. */
  isNew: boolean
  /** The panel's value differs from the saved field. */
  dirty: boolean
  pending: boolean
  onChange: (patch: Partial<FieldDraft>) => void
  onSave: () => void
  onCancel: () => void
  onRemove: () => void
}

/** Edits one field. Its changes are saved on their own with "Save field". */
export default function FieldPanel({
  position,
  value,
  errors,
  readOnly,
  isNew,
  dirty,
  pending,
  onChange,
  onSave,
  onCancel,
  onRemove,
}: Props) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }} component="section" aria-label={`Field ${position}`}>
      <Stack spacing={2}>
        {errors.id && <Alert severity="error">{errors.id}</Alert>}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <TextField
            label="Display name"
            value={value.display_name}
            onChange={(e) => onChange({ display_name: e.target.value })}
            error={!!errors.display_name}
            helperText={errors.display_name}
            disabled={readOnly}
            slotProps={{
              htmlInput: { 'aria-label': `Display name of field ${position}`, maxLength: MAX_DISPLAY_NAME },
            }}
            required
            fullWidth
          />
          <TextField
            select
            label="Type"
            value={value.type}
            onChange={(e) => {
              const type = e.target.value as FieldType
              // Only strings have a length limit.
              onChange(type === 'string' ? { type } : { type, max_length: null })
            }}
            disabled={readOnly}
            slotProps={{ htmlInput: { 'aria-label': `Type of field ${position}` } }}
            sx={{ minWidth: 140 }}
          >
            {FIELD_TYPES.map((type) => (
              <MenuItem key={type} value={type}>
                {type}
              </MenuItem>
            ))}
          </TextField>
        </Stack>
        {value.type === 'string' && (
          <TextField
            label="Character limit"
            value={value.max_length ?? ''}
            placeholder="No limit"
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, '')
              onChange({ max_length: digits ? Number(digits) : null })
            }}
            error={!!errors.max_length}
            helperText={errors.max_length}
            disabled={readOnly}
            slotProps={{
              // Keep the label raised so "No limit" shows even when the box isn't focused.
              inputLabel: { shrink: true },
              htmlInput: { 'aria-label': `Character limit of field ${position}`, inputMode: 'numeric', maxLength: 5 },
            }}
            sx={{ maxWidth: 360 }}
          />
        )}
        <TextField
          label="Extraction instructions"
          value={value.instructions}
          onChange={(e) => onChange({ instructions: e.target.value })}
          error={!!errors.instructions}
          helperText={errors.instructions ?? `${value.instructions.length}/${MAX_INSTRUCTIONS}`}
          disabled={readOnly}
          slotProps={{
            htmlInput: { 'aria-label': `Instructions of field ${position}`, maxLength: MAX_INSTRUCTIONS },
          }}
          multiline
          minRows={3}
          fullWidth
        />
        <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <FormControlLabel
            control={
              <Checkbox
                checked={value.required}
                onChange={(e) => onChange({ required: e.target.checked })}
                disabled={readOnly}
              />
            }
            label="Required"
          />
          {!readOnly && !isNew && (
            <IconButton aria-label={`Remove field ${position}`} disabled={pending} onClick={onRemove}>
              <DeleteIcon color="error" />
            </IconButton>
          )}
        </Stack>
        {!readOnly && (
          <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
            <Button onClick={onCancel} disabled={pending || (!dirty && !isNew)}>
              {isNew ? 'Discard' : 'Cancel'}
            </Button>
            <Button variant="contained" onClick={onSave} disabled={pending || !dirty}>
              {pending ? 'Saving…' : 'Save field'}
            </Button>
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}
