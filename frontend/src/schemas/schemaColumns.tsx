import DeleteIcon from '@mui/icons-material/Delete'
import { Link as MuiLink } from '@mui/material'
import { GridActionsCellItem, getGridStringOperators, type GridColDef } from '@mui/x-data-grid'
import { Link } from 'react-router'
import type { SchemaSummary } from './api'

// Filtering happens on the server (filterMode="server"), so operators never
// filter rows in the browser: getApplyFilterFn returns null.
const nameOperators = getGridStringOperators()
  .filter((op) => op.value === 'contains')
  .map((op) => ({ ...op, getApplyFilterFn: () => null }))

/** Columns of the schema list. Field names match the API's `sort` values. */
export function schemaColumns(
  projectId: string,
  canDelete: boolean,
  onDelete: (schema: SchemaSummary) => void,
): GridColDef<SchemaSummary>[] {
  const cols: GridColDef<SchemaSummary>[] = [
    {
      field: 'name',
      headerName: 'Name',
      flex: 1,
      minWidth: 200,
      sortingOrder: ['asc', 'desc'],
      filterOperators: nameOperators,
      renderCell: ({ row }) => (
        <MuiLink component={Link} to={`/projects/${projectId}/schemas/${row.id}`}>
          {row.name}
        </MuiLink>
      ),
    },
    {
      field: 'version',
      headerName: 'Version',
      type: 'number',
      width: 110,
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueGetter: (_, row) => row.latest_version_number,
    },
    {
      field: 'fields',
      headerName: 'Fields',
      type: 'number',
      width: 100,
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueGetter: (_, row) => row.field_count,
    },
    {
      field: 'updated_at',
      headerName: 'Updated',
      width: 200,
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueFormatter: (value: string) => new Date(value).toLocaleString(),
    },
  ]
  if (canDelete) {
    cols.push({
      field: 'actions',
      type: 'actions',
      headerName: 'Actions',
      width: 80,
      getActions: ({ row }) => [
        <GridActionsCellItem
          key="delete"
          icon={<DeleteIcon color="error" />}
          label={`Delete ${row.name}`}
          onClick={() => onDelete(row)}
        />,
      ],
    })
  }
  return cols
}
