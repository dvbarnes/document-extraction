import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { DataGrid, type GridFilterModel, type GridRowSelectionModel, type GridSortModel } from '@mui/x-data-grid'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError } from '../projects/api'
import type { FieldDraft, Schema, SchemaField } from './api'
import FieldPanel from './FieldPanel'
import { fieldColumns, type FieldRow } from './fieldColumns'
import { useSaveSchema } from './queries'
import { MAX_FIELDS, MAX_NAME, validateDraft } from './validation'

const BLANK: FieldDraft = {
  display_name: '',
  instructions: '',
  type: 'string',
  required: false,
  max_length: null,
}

/** Errors of one field, keyed by attribute (`display_name`, `max_length`, ...). */
type FieldErrors = Record<string, string>

/** One row of the editor: a saved field, or a new one that has never been saved. */
type Item = { key: string; saved: SchemaField | null; value: FieldDraft; dirty: boolean }

const sameField = (a: FieldDraft, b: FieldDraft) =>
  a.display_name === b.display_name &&
  a.instructions === b.instructions &&
  a.type === b.type &&
  a.required === b.required &&
  a.max_length === b.max_length

const trimmed = (field: FieldDraft): FieldDraft => ({ ...field, display_name: field.display_name.trim() })

/** Pulls `fields[index].<attr>` errors out of a set of paths. */
function errorsAt(found: Record<string, string>, index: number): FieldErrors {
  const prefix = `fields[${index}].`
  return Object.fromEntries(
    Object.entries(found)
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, message]) => [path.slice(prefix.length), message]),
  )
}

function serverErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError)) return {}
  return Object.fromEntries(error.fieldErrors.map((e) => [e.path, e.message]))
}

const failure = (error: unknown) => (error instanceof Error ? error.message : 'The schema could not be saved.')

type Props = { projectId: string; schema: Schema | null; readOnly: boolean }

/**
 * Creates a schema by name, then edits it one field at a time. Every save
 * (a field, a removal or the name) creates a new version.
 */
export default function SchemaForm({ projectId, schema, readOnly }: Props) {
  const navigate = useNavigate()
  const save = useSaveSchema(projectId, schema?.id ?? null)
  const [name, setName] = useState(schema?.name ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  // Unsaved edits, by field id (or a temporary key for a new field).
  const [drafts, setDrafts] = useState<Record<string, FieldDraft>>({})
  const [newKeys, setNewKeys] = useState<string[]>([])
  const [nextNew, setNextNew] = useState(1)
  const [fieldErrors, setFieldErrors] = useState<Record<string, FieldErrors>>({})
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string } | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [removing, setRemoving] = useState<Item | null>(null)
  const [sortModel, setSortModel] = useState<GridSortModel>([])
  const [filterModel, setFilterModel] = useState<GridFilterModel>({ items: [] })

  const savedFields = useMemo(() => schema?.latest_version.fields ?? [], [schema])
  const items = useMemo<Item[]>(
    () => [
      ...savedFields.map((f) => {
        const draft = drafts[f.id]
        return { key: f.id, saved: f, value: draft ?? f, dirty: !!draft }
      }),
      ...newKeys.map((key) => ({ key, saved: null, value: drafts[key], dirty: true })),
    ],
    [savedFields, newKeys, drafts],
  )
  const index = Math.max(
    0,
    items.findIndex((item) => item.key === selectedKey),
  )
  const item = items[index] as Item | undefined

  const rows = useMemo<FieldRow[]>(
    () =>
      items.map((it, i) => ({
        id: it.key,
        position: i + 1,
        name: it.value.display_name.trim(),
        type: it.value.type,
        maxLength: it.value.max_length,
        required: it.value.required,
        unsaved: it.dirty,
        hasError: Object.keys(fieldErrors[it.key] ?? {}).length > 0,
      })),
    [items, fieldErrors],
  )
  const selection = useMemo<GridRowSelectionModel>(
    () => ({ type: 'include', ids: new Set(item ? [item.key] : []) }),
    [item],
  )

  /** Saves a new version of the schema. Fields not named here keep their saved values. */
  function put(
    fields: FieldDraft[],
    { newName, onSaved, onFieldErrors }: {
      newName?: string
      onSaved?: (result: Schema) => void
      onFieldErrors?: (found: Record<string, string>) => void
    } = {},
  ) {
    if (!schema) return
    setNotice(null)
    save.mutate(
      { baseVersion: schema.latest_version.version_number, draft: { name: newName ?? schema.name, fields } },
      {
        onSuccess: (result) => {
          setNotice({ severity: 'success', text: `Saved as version ${result.latest_version.version_number}.` })
          onSaved?.(result)
        },
        onError: (error) => {
          const found = serverErrors(error)
          if (Object.keys(found).length > 0) onFieldErrors?.(found)
          setNotice({
            severity: 'error',
            text: Object.keys(found).length > 0 ? 'Some fields need attention. Nothing was saved.' : failure(error),
          })
        },
      },
    )
  }

  function edit(it: Item, patch: Partial<FieldDraft>) {
    const next = { ...it.value, ...patch }
    setNotice(null)
    setFieldErrors((all) => ({ ...all, [it.key]: {} }))
    setDrafts((all) => {
      const copy = { ...all }
      // Editing a saved field back to its saved value leaves nothing to save.
      if (it.saved && sameField(next, it.saved)) delete copy[it.key]
      else copy[it.key] = next
      return copy
    })
  }

  function dropDraft(key: string) {
    setDrafts((all) => {
      const copy = { ...all }
      delete copy[key]
      return copy
    })
    setFieldErrors((all) => ({ ...all, [key]: {} }))
  }

  function saveField(it: Item) {
    const value = trimmed(it.value)
    const local = errorsAt(validateDraft({ name: schema?.name ?? 'x', fields: [value] }), 0)
    if (Object.keys(local).length > 0) {
      setFieldErrors((all) => ({ ...all, [it.key]: local }))
      return
    }
    const position = it.saved ? savedFields.findIndex((f) => f.id === it.key) : savedFields.length
    const fields: FieldDraft[] = it.saved
      ? savedFields.map((f) => (f.id === it.key ? value : f))
      : [...savedFields, value]
    put(fields, {
      onSaved: (result) => {
        dropDraft(it.key)
        if (!it.saved) {
          // The new field's id is the one the previous version didn't have.
          const before = new Set(savedFields.map((f) => f.id))
          const created = result.latest_version.fields.find((f) => !before.has(f.id))
          setNewKeys((keys) => keys.filter((k) => k !== it.key))
          if (created) setSelectedKey(created.id)
        }
      },
      onFieldErrors: (found) => setFieldErrors((all) => ({ ...all, [it.key]: errorsAt(found, position) })),
    })
  }

  function cancel(it: Item) {
    dropDraft(it.key)
    if (!it.saved) {
      setNewKeys((keys) => keys.filter((k) => k !== it.key))
      setSelectedKey(items[index - 1]?.key ?? null)
    }
  }

  function addField() {
    const key = `new-${nextNew}`
    setNextNew((n) => n + 1)
    setDrafts((all) => ({ ...all, [key]: BLANK }))
    setNewKeys((keys) => [...keys, key])
    setSelectedKey(key)
    setNotice(null)
  }

  function remove(it: Item) {
    put(
      savedFields.filter((f) => f.id !== it.key),
      {
        onSaved: () => {
          dropDraft(it.key)
          setSelectedKey(items[index + 1]?.key ?? items[index - 1]?.key ?? null)
        },
      },
    )
    setRemoving(null)
  }

  function nameProblem(): string | null {
    const errors = validateDraft({ name: name.trim(), fields: [] })
    return errors.name ?? null
  }

  function saveName() {
    const problem = nameProblem()
    setNameError(problem)
    if (problem) return
    put(savedFields, {
      newName: name.trim(),
      onFieldErrors: (found) => setNameError(found.name ?? null),
    })
  }

  function create(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const problem = nameProblem()
    setNameError(problem)
    if (problem) return
    save.mutate(
      { baseVersion: 0, draft: { name: name.trim(), fields: [] } },
      {
        onSuccess: (result) => void navigate(`/projects/${projectId}/schemas/${result.id}`, { replace: true }),
        onError: (error) => {
          const found = serverErrors(error)
          if (found.name) setNameError(found.name)
          else setNotice({ severity: 'error', text: failure(error) })
        },
      },
    )
  }

  const nameField = (
    <TextField
      label="Schema name"
      value={name}
      onChange={(e) => {
        setName(e.target.value)
        setNameError(null)
        setNotice(null)
      }}
      error={!!nameError}
      helperText={nameError ?? `${name.length}/${MAX_NAME}`}
      disabled={readOnly}
      slotProps={{ htmlInput: { maxLength: MAX_NAME } }}
      fullWidth
      required
    />
  )
  const noticeAlert = notice && (
    <Alert severity={notice.severity} sx={{ mb: 2 }}>
      {notice.text}
    </Alert>
  )

  if (!schema) {
    return (
      <Box component="form" onSubmit={create} noValidate aria-label="Schema editor" sx={{ mt: 2 }}>
        <Typography variant="h4" component="h1" gutterBottom>
          New schema
        </Typography>
        <Typography color="text.secondary" sx={{ mb: 2 }}>
          Name the schema to create it, then add the fields to extract.
        </Typography>
        {noticeAlert}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: 'flex-start' }}>
          {nameField}
          <Button type="submit" variant="contained" disabled={save.isPending} sx={{ mt: 1, flexShrink: 0 }}>
            {save.isPending ? 'Creating…' : 'Create schema'}
          </Button>
        </Stack>
      </Box>
    )
  }

  const nameChanged = name.trim() !== schema.name

  return (
    <Box aria-label="Schema editor" component="section" sx={{ mt: 2 }}>
      <Typography variant="h4" component="h1" gutterBottom>
        {schema.name}
      </Typography>
      <Typography color="text.secondary" gutterBottom>
        Version {schema.latest_version.version_number}. Each save creates a new version; earlier versions stay as
        they are.
      </Typography>
      {readOnly && (
        <Alert severity="info" sx={{ mb: 2 }}>
          You can view this schema but not edit it.
        </Alert>
      )}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: 'flex-start', my: 2 }}>
        {nameField}
        {!readOnly && (
          <Stack direction="row" spacing={1} sx={{ mt: 1, flexShrink: 0 }}>
            <Button
              disabled={!nameChanged || save.isPending}
              onClick={() => {
                setName(schema.name)
                setNameError(null)
              }}
            >
              Cancel
            </Button>
            <Button variant="contained" disabled={!nameChanged || save.isPending} onClick={saveName}>
              Save name
            </Button>
          </Stack>
        )}
      </Stack>
      {noticeAlert}

      {items.length === 0 ? (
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
                if (id !== undefined) setSelectedKey(String(id))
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
          {item && (
            <FieldPanel
              // A fresh panel per field, so MUI never reuses one field's input state for another.
              key={item.key}
              position={index + 1}
              value={item.value}
              errors={fieldErrors[item.key] ?? {}}
              readOnly={readOnly}
              isNew={!item.saved}
              dirty={item.dirty}
              pending={save.isPending}
              onChange={(patch) => edit(item, patch)}
              onSave={() => saveField(item)}
              onCancel={() => cancel(item)}
              onRemove={() => setRemoving(item)}
            />
          )}
        </Box>
      )}

      {!readOnly && (
        <Button onClick={addField} disabled={items.length >= MAX_FIELDS}>
          Add field
        </Button>
      )}

      <Dialog open={removing !== null} onClose={() => setRemoving(null)} fullWidth maxWidth="xs">
        <DialogTitle>Remove field?</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ overflowWrap: 'anywhere' }}>
            “{removing?.saved?.display_name}” will be removed and the schema saved as version{' '}
            {schema.latest_version.version_number + 1}. Earlier versions keep it.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoving(null)}>Cancel</Button>
          <Button color="error" variant="contained" onClick={() => removing && remove(removing)}>
            Remove
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
