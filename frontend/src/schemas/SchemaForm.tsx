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
import {
  DataGrid,
  type GridFilterModel,
  type GridRowSelectionModel,
  type GridSortModel,
} from '@mui/x-data-grid'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError } from '../projects/api'
import { FIELD_TYPES, type FieldDraft, type FieldType, type Schema, type SchemaDraft } from './api'
import { fieldColumns, type FieldRow } from './fieldColumns'
import { useSaveSchema } from './queries'
import { fromServerErrors, MAX_DISPLAY_NAME, MAX_FIELDS, MAX_INSTRUCTIONS, validateDraft, type FormErrors } from './validation'

/** A field as edited. `id` is the server's id for a saved field; a new field has none. */
type FormField = FieldDraft

const BLANK: FormField = {
  display_name: '',
  instructions: '',
  type: 'string',
  required: false,
}

function toDraft(name: string, fields: FormField[]): SchemaDraft {
  return {
    name: name.trim(),
    fields: fields.map((field) => ({ ...field, display_name: field.display_name.trim() })),
  }
}

type Props = { projectId: string; schema: Schema | null; readOnly: boolean }

export default function SchemaForm({ projectId, schema, readOnly }: Props) {
  const navigate = useNavigate()
  const save = useSaveSchema(projectId, schema?.id ?? null)
  const [name, setName] = useState(schema?.name ?? '')
  const [fields, setFields] = useState<FormField[]>(schema?.latest_version.fields ?? [])
  const [errors, setErrors] = useState<FormErrors>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [selected, setSelected] = useState(0)
  const current = Math.min(selected, fields.length - 1)
  const field = fields[current] as FormField | undefined
  const [sortModel, setSortModel] = useState<GridSortModel>([])
  const [filterModel, setFilterModel] = useState<GridFilterModel>({ items: [] })
  // Moving a field changes its position, which only makes sense in the saved order.
  const filtering = filterModel.items.some(
    (item) => (item.value !== undefined && item.value !== '') || ['isEmpty', 'isNotEmpty'].includes(item.operator),
  )
  const reorderable = sortModel.length === 0 && !filtering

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
    setSelected(i + by) // the panel follows the field it was showing
  }
  const remove = (i: number) => {
    touch()
    setFields((current) => current.filter((_, j) => j !== i))
    setSelected(Math.max(0, Math.min(i, fields.length - 2)))
  }
  const rows = useMemo<FieldRow[]>(
    () =>
      fields.map((f, i) => ({
        id: i,
        position: i + 1,
        name: f.display_name.trim(),
        type: f.type,
        required: f.required,
        hasError: Object.keys(errors).some((key) => key.startsWith(`fields[${i}].`)),
      })),
    [fields, errors],
  )
  const selection = useMemo<GridRowSelectionModel>(() => ({ type: 'include', ids: new Set([current]) }), [current])
  const showFirstError = (found: FormErrors) => {
    const first = Object.keys(found)
      .map((key) => /^fields\[(\d+)\]\./.exec(key)?.[1])
      .filter((index) => index !== undefined)
      .map(Number)
      .sort((a, b) => a - b)[0]
    if (first !== undefined) setSelected(first)
  }

  const submit = (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const draft = toDraft(name, fields)
    const found = validateDraft(draft)
    setErrors(found)
    setSaveError(null)
    setSaved(false)
    if (Object.keys(found).length > 0) {
      showFirstError(found)
      return
    }
    save.mutate(
      { baseVersion: schema?.latest_version.version_number ?? 0, draft },
      {
        onSuccess: (result) => {
          if (schema === null) void navigate(`/projects/${projectId}/schemas/${result.id}`, { replace: true })
          else setSaved(true)
        },
        onError: (error) => {
          if (error instanceof ApiError && error.fieldErrors.length > 0) {
            const found = fromServerErrors(error.fieldErrors)
            setErrors(found)
            showFirstError(found)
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

      {fields.length === 0 ? (
        <Typography sx={{ my: 2 }}>
          This schema has no fields yet.{readOnly ? '' : ' Add a field to say what to extract.'}
        </Typography>
      ) : (
        <Box
          sx={{
            my: 2,
            display: 'grid',
            gap: 2,
            gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' },
            alignItems: 'start',
          }}
        >
          <Box sx={{ display: 'flex', flexDirection: 'column', maxHeight: 640, minWidth: 0 }}>
            <DataGrid
              aria-label="Fields"
              rows={rows}
              columns={fieldColumns}
              density="compact"
              rowSelectionModel={selection}
              onRowSelectionModelChange={(model) => {
                const [id] = model.ids
                if (id !== undefined) setSelected(Number(id))
              }}
              sortModel={sortModel}
              onSortModelChange={setSortModel}
              filterModel={filterModel}
              onFilterModelChange={setFilterModel}
              initialState={{ pagination: { paginationModel: { pageSize: MAX_FIELDS } } }}
              pageSizeOptions={[MAX_FIELDS]}
              hideFooter
              disableColumnSelector
            />
          </Box>

          {field && (
            <Paper
              variant="outlined"
              sx={{ p: 2 }}
              component="section"
              aria-label={`Field ${current + 1}`}
            >
              <Stack spacing={2}>
                {errors[`fields[${current}].id`] && (
                  <Alert severity="error">{errors[`fields[${current}].id`]}</Alert>
                )}
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                  <TextField
                    key={`name-${current}`}
                    label="Display name"
                    value={field.display_name}
                    onChange={(e) => change(current, { display_name: e.target.value })}
                    error={!!errors[`fields[${current}].display_name`]}
                    helperText={errors[`fields[${current}].display_name`]}
                    disabled={readOnly}
                    slotProps={{
                      htmlInput: { 'aria-label': `Display name of field ${current + 1}`, maxLength: MAX_DISPLAY_NAME },
                    }}
                    required
                    fullWidth
                  />
                  <TextField
                    select
                    label="Type"
                    value={field.type}
                    onChange={(e) => change(current, { type: e.target.value as FieldType })}
                    disabled={readOnly}
                    slotProps={{ htmlInput: { 'aria-label': `Type of field ${current + 1}` } }}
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
                  key={`instructions-${current}`}
                  label="Extraction instructions"
                  value={field.instructions}
                  onChange={(e) => change(current, { instructions: e.target.value })}
                  error={!!errors[`fields[${current}].instructions`]}
                  helperText={
                    errors[`fields[${current}].instructions`] ?? `${field.instructions.length}/${MAX_INSTRUCTIONS}`
                  }
                  disabled={readOnly}
                  slotProps={{
                    htmlInput: { 'aria-label': `Instructions of field ${current + 1}`, maxLength: MAX_INSTRUCTIONS },
                  }}
                  multiline
                  minRows={3}
                  fullWidth
                />
                <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={field.required}
                        onChange={(e) => change(current, { required: e.target.checked })}
                        disabled={readOnly}
                      />
                    }
                    label="Required"
                  />
                  {!readOnly && !reorderable && (
                    <Typography variant="body2" color="text.secondary" sx={{ flex: 1, textAlign: 'right' }}>
                      Clear sorting and filters to reorder.
                    </Typography>
                  )}
                  {!readOnly && (
                    <Box>
                      <IconButton
                        aria-label={`Move field ${current + 1} up`}
                        disabled={!reorderable || current === 0}
                        onClick={() => move(current, -1)}
                      >
                        <ArrowUpwardIcon />
                      </IconButton>
                      <IconButton
                        aria-label={`Move field ${current + 1} down`}
                        disabled={!reorderable || current === fields.length - 1}
                        onClick={() => move(current, 1)}
                      >
                        <ArrowDownwardIcon />
                      </IconButton>
                      <IconButton aria-label={`Remove field ${current + 1}`} onClick={() => remove(current)}>
                        <DeleteIcon color="error" />
                      </IconButton>
                    </Box>
                  )}
                </Stack>
              </Stack>
            </Paper>
          )}
        </Box>
      )}

      {!readOnly && (
        <Stack spacing={2} sx={{ alignItems: 'flex-start' }}>
          <Button
            onClick={() => {
              touch()
              setFields((current) => [...current, BLANK])
              setSelected(fields.length)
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
