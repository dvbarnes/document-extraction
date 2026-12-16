import DeleteIcon from '@mui/icons-material/Delete'
import {
  Alert,
  Button,
  Chip,
  IconButton,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TableSortLabel,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useSearchParams } from 'react-router'
import type { Project } from '../projects/api'
import {
  DOCUMENT_STATUSES,
  type DocumentItem,
  type DocumentQuery,
  type DocumentStatus,
  type SortField,
  type SortOrder,
} from './api'
import DeleteDocumentDialog from './DeleteDocumentDialog'
import DocumentFilters from './DocumentFilters'
import { useDocuments } from './queries'
import { formatSize, STATUS_COLORS, STATUS_LABELS } from './status'
import UploadButton, { UploadList } from './UploadButton'
import { useUploads } from './useUploads'

const PAGE_SIZES = [10, 25, 50, 100]
const DEFAULT_ORDER: Record<SortField, SortOrder> = {
  uploaded_at: 'desc',
  title: 'asc',
  size: 'desc',
}

function readQuery(params: URLSearchParams): DocumentQuery {
  const sort = (['uploaded_at', 'title', 'size'] as const).find((s) => s === params.get('sort'))
  const field = sort ?? 'uploaded_at'
  const order = params.get('order') === 'asc' || params.get('order') === 'desc'
    ? (params.get('order') as SortOrder)
    : DEFAULT_ORDER[field]
  const limit = Number(params.get('limit'))
  return {
    q: params.get('q') ?? '',
    status: (params.get('status') ?? '')
      .split(',')
      .filter((s): s is DocumentStatus => DOCUMENT_STATUSES.includes(s as DocumentStatus)),
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    sort: field,
    order,
    limit: PAGE_SIZES.includes(limit) ? limit : 25,
  }
}

function writeQuery(query: DocumentQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.q) params.set('q', query.q)
  if (query.status.length) params.set('status', query.status.join(','))
  if (query.from) params.set('from', query.from)
  if (query.to) params.set('to', query.to)
  if (query.sort !== 'uploaded_at' || query.order !== DEFAULT_ORDER.uploaded_at) {
    params.set('sort', query.sort)
    params.set('order', query.order)
  }
  if (query.limit !== 25) params.set('limit', String(query.limit))
  return params
}

const TEXT_CELL = { overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: 280 } as const

export default function DocumentTable({ project }: { project: Project }) {
  const [params, setParams] = useSearchParams()
  const query = readQuery(params)
  // Cursors of the pages shown so far. cursors[i] loads page i; the first is null.
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  // Remounts the filters so their search box empties on "Clear filters".
  const [clearCount, setClearCount] = useState(0)
  const [toDelete, setToDelete] = useState<DocumentItem | null>(null)
  const uploads = useUploads(project.id)

  const page = cursors.length - 1
  const documents = useDocuments(project.id, query, cursors[page])
  const canUpload = project.role !== 'viewer'
  const canDelete = project.role === 'owner' || project.role === 'admin'
  const filtered = Boolean(query.q || query.status.length || query.from || query.to)

  function update(changes: Partial<DocumentQuery>) {
    setParams(writeQuery({ ...query, ...changes }), { replace: true })
    setCursors([null])
  }

  function clearFilters() {
    setClearCount((n) => n + 1)
    update({ q: '', status: [], from: '', to: '' })
  }

  function sortBy(field: SortField) {
    update(
      query.sort === field
        ? { order: query.order === 'asc' ? 'desc' : 'asc' }
        : { sort: field, order: DEFAULT_ORDER[field] },
    )
  }

  function header(field: SortField, label: string) {
    const active = query.sort === field
    return (
      <TableSortLabel
        active={active}
        direction={active ? query.order : DEFAULT_ORDER[field]}
        onClick={() => sortBy(field)}
      >
        {label}
      </TableSortLabel>
    )
  }

  const items = documents.data?.items ?? []
  const nextCursor = documents.data?.next_cursor ?? null

  function body() {
    if (documents.isPending) {
      return Array.from({ length: 5 }, (_, i) => (
        <TableRow key={i}>
          <TableCell colSpan={6}>
            <Skeleton variant="text" />
          </TableCell>
        </TableRow>
      ))
    }
    return items.map((doc) => {
      const v = doc.latest_version
      return (
        <TableRow key={doc.id} hover>
          <TableCell sx={TEXT_CELL}>{doc.title}</TableCell>
          <TableCell sx={TEXT_CELL}>{v.original_filename}</TableCell>
          <TableCell>
            <Tooltip title={v.rejection?.message ?? ''}>
              <Chip size="small" label={STATUS_LABELS[v.status]} color={STATUS_COLORS[v.status]} />
            </Tooltip>
          </TableCell>
          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
            {formatSize(v.size_bytes)}
          </TableCell>
          <TableCell sx={{ whiteSpace: 'nowrap' }}>
            {new Date(doc.created_at).toLocaleString()}
          </TableCell>
          <TableCell align="right" sx={{ whiteSpace: 'nowrap', width: 56 }}>
            {canDelete && (
              <IconButton aria-label={`Delete ${doc.title}`} onClick={() => setToDelete(doc)}>
                <DeleteIcon />
              </IconButton>
            )}
          </TableCell>
        </TableRow>
      )
    })
  }

  const showEmpty = documents.isSuccess && items.length === 0
  return (
    <Stack spacing={2} sx={{ mt: 3 }}>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ justifyContent: 'space-between' }}>
        <DocumentFilters key={clearCount} query={query} onChange={update} onClear={clearFilters} />
        {canUpload && <UploadButton onFiles={uploads.add} />}
      </Stack>
      <UploadList items={uploads.items} onRetry={uploads.retry} onDismiss={uploads.dismiss} />
      {documents.isError ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void documents.refetch()}>
              Retry
            </Button>
          }
        >
          The documents could not be loaded.
        </Alert>
      ) : (
        <TableContainer>
          <Table size="small" aria-label="Documents" aria-busy={documents.isPending}>
            <TableHead>
              <TableRow>
                <TableCell>{header('title', 'Title')}</TableCell>
                <TableCell>File name</TableCell>
                <TableCell>Status</TableCell>
                <TableCell align="right">{header('size', 'Size')}</TableCell>
                <TableCell>{header('uploaded_at', 'Uploaded')}</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>{body()}</TableBody>
          </Table>
          {showEmpty && (
            <Stack spacing={1} sx={{ alignItems: 'center', py: 4 }}>
              {filtered ? (
                <>
                  <Typography>No documents match these filters</Typography>
                  <Button onClick={clearFilters}>Clear filters</Button>
                </>
              ) : (
                <>
                  <Typography>No documents yet</Typography>
                  {canUpload && <UploadButton onFiles={uploads.add} />}
                </>
              )}
            </Stack>
          )}
        </TableContainer>
      )}
      {!documents.isError && (
        <TablePagination
          component="div"
          count={-1}
          page={page}
          rowsPerPage={query.limit}
          rowsPerPageOptions={PAGE_SIZES}
          onPageChange={(_, next) => {
            if (next > page && nextCursor) setCursors((c) => [...c, nextCursor])
            else if (next < page) setCursors((c) => c.slice(0, next + 1))
          }}
          onRowsPerPageChange={(event) => update({ limit: Number(event.target.value) })}
          slotProps={{ actions: { nextButton: { disabled: !nextCursor } } }}
          labelDisplayedRows={({ from, to }) => `${from}–${to}`}
        />
      )}
      <DeleteDocumentDialog
        projectId={project.id}
        document={toDelete}
        onClose={() => setToDelete(null)}
        onDeleted={() => {
          setToDelete(null)
          if (items.length === 1 && page > 0) setCursors((c) => c.slice(0, -1))
        }}
      />
    </Stack>
  )
}
