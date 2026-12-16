import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward'
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward'
import DeleteIcon from '@mui/icons-material/Delete'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError } from '../projects/api'
import { FIELD_TYPES, type FieldType, type Schema, type SchemaDraft } from './api'
import { useSaveSchema } from './queries'
import { fromServerErrors, validateDraft, type FormErrors } from './validation'

/** A field as edited: allowed values are one per line in a text box. */
type FormField = {
  key: string
  display_name: string
  instructions: string
  type: FieldType
  required: boolean
  allowed_text: string
}

const BLANK: FormField = {
  key: '',
  display_name: '',
  instructions: '',
  type: 'string',
  required: false,
  allowed_text: '',
}

function toDraft(name: string, fields: FormField[]): SchemaDraft {
  return {
    name: name.trim(),
    fields: fields.map(({ allowed_text, ...field }) => ({
      ...field,
      display_name: field.display_name.trim(),
      allowed_values: allowed_text
        .split('\n')
        .map((v) => v.trim())
        .filter(Boolean),
    })),
  }
}

type Props = { projectId: string; schema: Schema | null; readOnly: boolean }

export default function SchemaForm({ projectId, schema, readOnly }: Props) {
  const navigate = useNavigate()
  const save = useSaveSchema(projectId, schema?.id ?? null)
  const [name, setName] = useState(schema?.name ?? '')
  const [fields, setFields] = useState<FormField[]>(
    schema?.latest_version.fields.map(({ allowed_values, ...f }) => ({
      ...f,
      allowed_text: allowed_values.join('\n'),
    })) ?? [],
  )
  const [errors, setErrors] = useState<FormErrors>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const touch = () => {
    setErrors({})
    setSaveError(null)
    setSaved(false)
  }
  const change = (i: number, patch: Partial<FormField>) => {
    touch()
    setFields((current) => current.map((f, j) => (j === i ? { ...f, ...patch } : f)))
  }
  const move = (i: number, by: number) => {
    touch()
    setFields((current) => {
      const next = [...current]
      ;[next[i], next[i + by]] = [next[i + by], next[i]]
      return next
    })
  }

  const submit = (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const draft = toDraft(name, fields)
    const found = validateDraft(draft)
    setErrors(found)
    setSaveError(null)
    setSaved(false)
    if (Object.keys(found).length > 0) return
    save.mutate(
      { baseVersion: schema?.latest_version.version_number ?? 0, draft },
      {
        onSuccess: (result) => {
          if (schema === null) void navigate(`/projects/${projectId}/schemas/${result.id}`, { replace: true })
          else setSaved(true)
        },
        onError: (error) => {
          if (error instanceof ApiError && error.fieldErrors.length > 0) {
            setErrors(fromServerErrors(error.fieldErrors))
            setSaveError('Some fields need attention. Nothing was saved.')
          } else {
            // Keep the user's edits; they can fix the problem and save again.
            setSaveError(error instanceof Error ? error.message : 'The schema could not be saved.')
          }
        },
      },
    )
  }

  return (
    <Box component="form" onSubmit={submit} noValidate aria-label="Schema editor" sx={{ mt: 2 }}>
      <Typography variant="h4" component="h1" gutterBottom>
        {schema ? schema.name : 'New schema'}
      </Typography>
      {schema && (
        <Typography color="text.secondary" gutterBottom>
          Version {schema.latest_version.version_number}. Saving changes creates version{' '}
          {schema.latest_version.version_number + 1}; earlier versions stay as they are.
        </Typography>
      )}
      {readOnly && <Alert severity="info" sx={{ mb: 2 }}>You can view this schema but not edit it.</Alert>}
      <TextField
        label="Schema name"
        value={name}
        onChange={(e) => {
          touch()
          setName(e.target.value)
        }}
        error={!!errors.name}
        helperText={errors.name}
        disabled={readOnly}
        fullWidth
        required
        margin="normal"
      />
      {errors.fields && <Alert severity="error">{errors.fields}</Alert>}

      {fields.length === 0 && (
        <Typography sx={{ my: 2 }}>
          This schema has no fields yet.{readOnly ? '' : ' Add a field to say what to extract.'}
        </Typography>
      )}
      <Stack spacing={2} sx={{ my: 2 }} component="ol" style={{ listStyle: 'none', padding: 0 }}>
        {fields.map((field, i) => (
          <Paper key={i} component="li" variant="outlined" sx={{ p: 2 }} aria-label={`Field ${i + 1}`}>
            <Stack spacing={2}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                <TextField
                  label="Key"
                  value={field.key}
                  onChange={(e) => change(i, { key: e.target.value })}
                  error={!!errors[`fields[${i}].key`]}
                  helperText={errors[`fields[${i}].key`]}
                  disabled={readOnly}
                  slotProps={{ htmlInput: { 'aria-label': `Key of field ${i + 1}` } }}
                  required
                  fullWidth
                />
                <TextField
                  label="Display name"
                  value={field.display_name}
                  onChange={(e) => change(i, { display_name: e.target.value })}
                  error={!!errors[`fields[${i}].display_name`]}
                  helperText={errors[`fields[${i}].display_name`]}
                  disabled={readOnly}
                  slotProps={{ htmlInput: { 'aria-label': `Display name of field ${i + 1}` } }}
                  required
                  fullWidth
                />
                <TextField
                  select
                  label="Type"
                  value={field.type}
                  onChange={(e) => change(i, { type: e.target.value as FieldType })}
                  disabled={readOnly}
                  slotProps={{ htmlInput: { 'aria-label': `Type of field ${i + 1}` } }}
                  sx={{ minWidth: 140 }}
                >
                  {FIELD_TYPES.map((type) => (
                    <MenuItem key={type} value={type}>
                      {type}
                    </MenuItem>
                  ))}
                </TextField>
              </Stack>
              <TextField
                label="Extraction instructions"
                value={field.instructions}
                onChange={(e) => change(i, { instructions: e.target.value })}
                error={!!errors[`fields[${i}].instructions`]}
                helperText={errors[`fields[${i}].instructions`]}
                disabled={readOnly}
                slotProps={{ htmlInput: { 'aria-label': `Instructions of field ${i + 1}` } }}
                multiline
                fullWidth
              />
              <TextField
                label="Allowed values (one per line)"
                value={field.allowed_text}
                onChange={(e) => change(i, { allowed_text: e.target.value })}
                error={!!errors[`fields[${i}].allowed_values`]}
                helperText={errors[`fields[${i}].allowed_values`]}
                disabled={readOnly}
                slotProps={{ htmlInput: { 'aria-label': `Allowed values of field ${i + 1}` } }}
                multiline
                fullWidth
              />
              <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={field.required}
                      onChange={(e) => change(i, { required: e.target.checked })}
                      disabled={readOnly}
                    />
                  }
                  label="Required"
                />
                {!readOnly && (
                  <Box>
                    <IconButton aria-label={`Move field ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                      <ArrowUpwardIcon />
                    </IconButton>
                    <IconButton
                      aria-label={`Move field ${i + 1} down`}
                      disabled={i === fields.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDownwardIcon />
                    </IconButton>
                    <IconButton
                      aria-label={`Remove field ${i + 1}`}
                      onClick={() => {
                        touch()
                        setFields((current) => current.filter((_, j) => j !== i))
                      }}
                    >
                      <DeleteIcon color="error" />
                    </IconButton>
                  </Box>
                )}
              </Stack>
            </Stack>
          </Paper>
        ))}
      </Stack>

      {!readOnly && (
        <Stack spacing={2} sx={{ alignItems: 'flex-start' }}>
          <Button
            onClick={() => {
              touch()
              setFields((current) => [...current, BLANK])
            }}
          >
            Add field
          </Button>
          {saveError && <Alert severity="error">{saveError}</Alert>}
          {saved && <Alert severity="success">Saved as version {save.data?.latest_version.version_number}.</Alert>}
          <Button type="submit" variant="contained" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </Stack>
      )}
    </Box>
  )
}
