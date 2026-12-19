import DeleteIcon from '@mui/icons-material/Delete'
import { Box, Chip, Link as MuiLink, Tooltip } from '@mui/material'
import {
  GridActionsCellItem,
  getGridSingleSelectOperators,
  getGridStringOperators,
  type GridColDef,
  type GridFilterOperator,
} from '@mui/x-data-grid'
import { Link } from 'react-router'
import { DOCUMENT_STATUSES, type DocumentItem } from './api'
import DateRangeFilter, { type DateRange } from './DateRangeFilter'
import { formatSize, STATUS_COLORS, STATUS_LABELS } from './status'


const WRAP = { overflowWrap: 'anywhere', wordBreak: 'break-word', py: 1 } as const

// Filtering happens on the server (filterMode="server"), so operators never
// filter rows in the browser: getApplyFilterFn returns null.
const titleOperators = getGridStringOperators().filter((op) => op.value === 'contains')
const statusOperators = getGridSingleSelectOperators().filter((op) => op.value === 'isAnyOf')

const betweenOperator: GridFilterOperator<DocumentItem, string, DateRange> = {
  label: 'between',
  value: 'between',
  getApplyFilterFn: () => null,
  InputComponent: DateRangeFilter,
}

export function documentColumns(
  projectId: string,
  canDelete: boolean,
  onDelete: (doc: DocumentItem) => void,
): GridColDef<DocumentItem>[] {
  const cols: GridColDef<DocumentItem>[] = [
    {
      field: 'title',
      headerName: 'Title',
      flex: 2,
      minWidth: 160,
      sortingOrder: ['asc', 'desc'],
      // The API's search matches the title or the file name.
      filterOperators: titleOperators,
      renderCell: ({ row }) =>
        row.review_available ? (
          <Box sx={WRAP}>
            <MuiLink component={Link} to={`/projects/${projectId}/documents/${row.id}/review`}>
              {row.title}
            </MuiLink>
          </Box>
        ) : (
          <Box sx={WRAP}>{row.title}</Box>
        ),
    },
    {
      field: 'original_filename',
      headerName: 'File name',
      flex: 2,
      minWidth: 160,
      sortable: false,
      filterable: false,
      valueGetter: (_, row) => row.latest_version.original_filename,
      // Opens the review page, where an unextracted document can be started.
      renderCell: ({ row, value }) =>
        row.latest_version.status === 'ready' || row.review_available ? (
          <Box sx={WRAP}>
            <MuiLink component={Link} to={`/projects/${projectId}/documents/${row.id}/review`}>
              {value as string}
            </MuiLink>
          </Box>
        ) : (
          <Box sx={WRAP}>{value as string}</Box>
        ),
    },
    {
      field: 'status',
      headerName: 'Status',
      type: 'singleSelect',
      width: 130,
      sortable: false,
      valueOptions: DOCUMENT_STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] })),
      filterOperators: statusOperators,
      valueGetter: (_, row) => row.latest_version.status,
      renderCell: ({ row }) => {
        const v = row.latest_version
        return (
          <Tooltip title={v.rejection?.message ?? ''}>
            <Chip size="small" label={STATUS_LABELS[v.status]} color={STATUS_COLORS[v.status]} />
          </Tooltip>
        )
      },
    },
    {
      field: 'size',
      headerName: 'Size',
      width: 110,
      align: 'right',
      headerAlign: 'right',
      sortingOrder: ['desc', 'asc'],
      filterable: false,
      valueGetter: (_, row) => row.latest_version.size_bytes,
      valueFormatter: (value: number) => formatSize(value),
    },
    {
      field: 'uploaded_at',
      headerName: 'Uploaded',
      width: 190,
      sortingOrder: ['desc', 'asc'],
      filterOperators: [betweenOperator],
      valueGetter: (_, row) => row.created_at,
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
          label={`Delete ${row.title}`}
          onClick={() => onDelete(row)}
        />,
      ],
    })
  }
  return cols
}
