import { Button, MenuItem, Select, Stack, TextField, FormControl, InputLabel } from '@mui/material'
import { useEffect, useRef, useState } from 'react'
import { DOCUMENT_STATUSES, type DocumentQuery, type DocumentStatus } from './api'
import { STATUS_LABELS } from './status'

export const SEARCH_DEBOUNCE_MS = 300

type Props = {
  query: DocumentQuery
  onChange: (changes: Partial<DocumentQuery>) => void
  onClear: () => void
}

export default function DocumentFilters({ query, onChange, onClear }: Props) {
  const [text, setText] = useState(query.q)
  const latest = useRef({ q: query.q, onChange })
  useEffect(() => {
    latest.current = { q: query.q, onChange }
  })

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = text.trim()
      if (next !== latest.current.q) latest.current.onChange({ q: next })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text])

  const active = Boolean(query.q || query.status.length || query.from || query.to || text)

  return (
    <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ alignItems: { md: 'center' } }}>
      <TextField
        label="Search"
        size="small"
        value={text}
        onChange={(event) => setText(event.target.value)}
        slotProps={{ htmlInput: { maxLength: 200 } }}
        sx={{ minWidth: 220 }}
      />
      <FormControl size="small" sx={{ minWidth: 180 }}>
        <InputLabel id="document-status-label">Status</InputLabel>
        <Select
          labelId="document-status-label"
          label="Status"
          multiple
          value={query.status}
          onChange={(event) => {
            const value = event.target.value
            const list = (typeof value === 'string' ? value.split(',') : value) as DocumentStatus[]
            onChange({ status: list })
          }}
          renderValue={(selected) => selected.map((s) => STATUS_LABELS[s]).join(', ')}
        >
          {DOCUMENT_STATUSES.map((status) => (
            <MenuItem key={status} value={status}>
              {STATUS_LABELS[status]}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      <TextField
        label="Uploaded from"
        type="date"
        size="small"
        value={query.from}
        onChange={(event) => onChange({ from: event.target.value })}
        slotProps={{ inputLabel: { shrink: true } }}
      />
      <TextField
        label="Uploaded to"
        type="date"
        size="small"
        value={query.to}
        onChange={(event) => onChange({ to: event.target.value })}
        slotProps={{ inputLabel: { shrink: true } }}
      />
      <Button onClick={onClear} disabled={!active}>
        Clear filters
      </Button>
    </Stack>
  )
}
