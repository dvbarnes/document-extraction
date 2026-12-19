import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlineOutlined'
import { Box } from '@mui/material'
import type { GridColDef } from '@mui/x-data-grid'
import { FIELD_TYPES, type FieldType } from './api'

/** One row of the field list. `id` is the field's id, or a temporary key for a new field. */
export type FieldRow = {
  id: string
  position: number
  name: string
  type: FieldType
  maxLength: number | null
  required: boolean
  /** Has edits that aren't saved yet. */
  unsaved: boolean
  hasError: boolean
}

/** Columns of the schema editor's field list. Sorting and filtering happen in the browser. */
export const fieldColumns: GridColDef<FieldRow>[] = [
  { field: 'position', headerName: '#', type: 'number', width: 70, align: 'left', headerAlign: 'left' },
  {
    field: 'name',
    headerName: 'Name',
    flex: 1,
    minWidth: 140,
    renderCell: ({ row }) => (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <Box
          component="span"
          sx={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            ...(row.name ? {} : { fontStyle: 'italic', color: 'text.secondary' }),
          }}
        >
          {row.name || 'Untitled field'}
        </Box>
        {row.unsaved && (
          <Box component="span" sx={{ color: 'warning.main', fontSize: 'body2.fontSize', flexShrink: 0 }}>
            Unsaved
          </Box>
        )}
        {row.hasError && <ErrorOutlineIcon color="error" fontSize="small" titleAccess="Needs attention" />}
      </Box>
    ),
  },
  {
    field: 'type',
    headerName: 'Type',
    type: 'singleSelect',
    valueOptions: [...FIELD_TYPES],
    width: 130,
    // Strings show their limit: "string · 255", or "string · long" when unrestricted.
    renderCell: ({ row }) =>
      row.type === 'string' ? `string · ${row.maxLength === null ? 'long' : row.maxLength}` : row.type,
  },
  {
    field: 'required',
    headerName: 'Required',
    type: 'boolean',
    width: 110,
    align: 'left',
    headerAlign: 'left',
    renderCell: ({ value }) => (value ? 'Required' : ''),
  },
]
