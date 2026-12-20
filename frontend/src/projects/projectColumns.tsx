import DeleteIcon from '@mui/icons-material/Delete'
import EditIcon from '@mui/icons-material/Edit'
import { Box, Link as MuiLink } from '@mui/material'
import {
  GridActionsCellItem,
  getGridSingleSelectOperators,
  getGridStringOperators,
  type GridColDef,
} from '@mui/x-data-grid'
import { Link } from 'react-router'
import { PROJECT_ROLES, type Project } from './api'

// Filtering happens on the server (filterMode="server"), so operators never
// filter rows in the browser: getApplyFilterFn returns null.
const nameOperators = getGridStringOperators()
  .filter((op) => op.value === 'contains')
  .map((op) => ({ ...op, getApplyFilterFn: () => null }))
const roleOperators = getGridSingleSelectOperators()
  .filter((op) => op.value === 'isAnyOf')
  .map((op) => ({ ...op, getApplyFilterFn: () => null }))

const WRAP = { overflowWrap: 'anywhere', wordBreak: 'break-word', py: 1 } as const
const formatDate = (value: string) => new Date(value).toLocaleString()

/** Columns of the project list. Field names match the API's `sort` values. */
export function projectColumns(
  onEdit: (project: Project) => void,
  onDelete: (project: Project) => void,
): GridColDef<Project>[] {
  return [
    {
      field: 'name',
      headerName: 'Name',
      flex: 1,
      minWidth: 180,
      sortingOrder: ['asc', 'desc'],
      filterOperators: nameOperators,
      renderCell: ({ row }) => (
        <Box sx={WRAP}>
          <MuiLink component={Link} to={`/projects/${row.id}`}>
            {row.name}
          </MuiLink>
        </Box>
      ),
    },
    {
      field: 'description',
      headerName: 'Description',
      flex: 2,
      minWidth: 200,
      sortable: false,
      filterable: false,
      renderCell: ({ row }) => (
        // At most two lines; the full text is in the tooltip.
        <Box
          title={row.description ?? ''}
          sx={{
            overflowWrap: 'anywhere',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            whiteSpace: 'normal',
            lineHeight: 1.4,
          }}
        >
          {row.description}
        </Box>
      ),
    },
    {
      field: 'role',
      headerName: 'Your role',
      type: 'singleSelect',
      width: 130,
      sortable: false,
      valueOptions: [...PROJECT_ROLES],
      filterOperators: roleOperators,
    },
    {
      field: 'created_at',
      headerName: 'Created',
      width: 190,
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueFormatter: formatDate,
    },
    {
      field: 'updated_at',
      headerName: 'Updated',
      width: 190,
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueFormatter: formatDate,
    },
    {
      field: 'actions',
      type: 'actions',
      headerName: 'Actions',
      width: 100,
      getActions: ({ row }) => {
        const actions = []
        if (row.role === 'owner' || row.role === 'admin') {
          actions.push(
            <GridActionsCellItem
              key="edit"
              icon={<EditIcon color="primary" />}
              label={`Edit ${row.name}`}
              onClick={() => onEdit(row)}
            />,
          )
        }
        if (row.role === 'owner') {
          actions.push(
            <GridActionsCellItem
              key="delete"
              icon={<DeleteIcon color="error" />}
              label={`Delete ${row.name}`}
              onClick={() => onDelete(row)}
            />,
          )
        }
        return actions
      },
    },
  ]
}
