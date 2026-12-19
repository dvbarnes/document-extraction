import { Alert, Button, Stack, Typography } from '@mui/material'
import {
  DataGrid,
  type GridFilterItem,
  type GridFilterModel,
  type GridPaginationModel,
  type GridSortModel,
} from '@mui/x-data-grid'
import { useMemo, useState } from 'react'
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
import { documentColumns } from './columns'
import type { DateRange } from './DateRangeFilter'
import DeleteDocumentDialog from './DeleteDocumentDialog'
import { useDocuments } from './queries'
import UploadButton, { UploadList } from './UploadButton'
import type { Uploads } from './useUploads'

const PAGE_SIZES = [10, 25, 50, 100]
const DEFAULT_ORDER: Record<SortField, SortOrder> = {
  uploaded_at: 'desc',
  title: 'asc',
  size: 'desc',
}
/** How long the grid waits after typing in a filter before searching. */
const SEARCH_DEBOUNCE_MS = 300
const SEARCH_MAX_LENGTH = 200
const NO_FILTERS = { q: '', status: [], from: '', to: '' } satisfies Partial<DocumentQuery>

/**
 * Reads the query from the URL. The free DataGrid has one column filter at a
 * time, so only the first of search, status and date range is kept: a filter
 * the grid can't show must not narrow the list.
 */
function readQuery(params: URLSearchParams): DocumentQuery {
  const sort = (['uploaded_at', 'title', 'size'] as const).find((s) => s === params.get('sort'))
  const field = sort ?? 'uploaded_at'
  const order = params.get('order') === 'asc' || params.get('order') === 'desc'
    ? (params.get('order') as SortOrder)
    : DEFAULT_ORDER[field]
  const limit = Number(params.get('limit'))
  const q = (params.get('q') ?? '').trim().slice(0, SEARCH_MAX_LENGTH)
  const status = (params.get('status') ?? '')
    .split(',')
    .filter((s): s is DocumentStatus => DOCUMENT_STATUSES.includes(s as DocumentStatus))
  const from = params.get('from') ?? ''
  const to = params.get('to') ?? ''
  const filter: Partial<DocumentQuery> = q
    ? { q }
    : status.length
      ? { status }
      : { from, to }
  return {
    ...NO_FILTERS,
    ...filter,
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

/** The grid's filter model for the filter in the URL. */
function toFilterModel(query: DocumentQuery): GridFilterModel {
  const item: GridFilterItem | null = query.q
    ? { id: 1, field: 'title', operator: 'contains', value: query.q }
    : query.status.length
      ? { id: 1, field: 'status', operator: 'isAnyOf', value: query.status }
      : query.from || query.to
        ? { id: 1, field: 'uploaded_at', operator: 'between', value: { from: query.from, to: query.to } }
        : null
  return { items: item ? [item] : [] }
}

/** The query filters for the grid's (single) filter item. */
function fromFilterModel(model: GridFilterModel): Partial<DocumentQuery> {
  const item = model.items[0]
  if (!item) return NO_FILTERS
  if (item.field === 'title' && typeof item.value === 'string') {
    return { ...NO_FILTERS, q: item.value.trim().slice(0, SEARCH_MAX_LENGTH) }
  }
  if (item.field === 'status' && Array.isArray(item.value)) {
    return { ...NO_FILTERS, status: item.value as DocumentStatus[] }
  }
  if (item.field === 'uploaded_at' && item.value) {
    const range = item.value as DateRange
    return { ...NO_FILTERS, from: range.from, to: range.to }
  }
  return NO_FILTERS
}

const sameFilters = (a: Partial<DocumentQuery>, b: DocumentQuery) =>
  a.q === b.q && a.from === b.from && a.to === b.to && a.status?.join() === b.status.join()

declare module '@mui/x-data-grid' {
  interface NoRowsOverlayPropsOverrides {
    filtered: boolean
    onClear: () => void
    onFiles?: (files: File[]) => void
  }
}

function NoRows({
  filtered,
  onClear,
  onFiles,
}: {
  filtered: boolean
  onClear: () => void
  onFiles?: (files: File[]) => void
}) {
  return (
    <Stack spacing={1} sx={{ alignItems: 'center', justifyContent: 'center', height: '100%' }}>
      {filtered ? (
        <>
          <Typography>No documents match these filters</Typography>
          <Button onClick={onClear}>Clear filters</Button>
        </>
      ) : (
        <>
          <Typography>No documents yet</Typography>
          {onFiles && <UploadButton onFiles={onFiles} />}
        </>
      )}
    </Stack>
  )
}

/** The project's documents. The page owns the uploads so its header can hold the upload button. */
export default function DocumentTable({ project, uploads }: { project: Project; uploads: Uploads }) {
  const [params, setParams] = useSearchParams()
  const query = readQuery(params)
  // Cursors of the pages shown so far. cursors[i] loads page i; the first is null.
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  // The grid's own copy, so a filter being edited (no value yet) stays in the panel.
  const [filterModel, setFilterModel] = useState(() => toFilterModel(query))
  const [toDelete, setToDelete] = useState<DocumentItem | null>(null)

  const page = cursors.length - 1
  const documents = useDocuments(project.id, query, cursors[page])
  const canUpload = project.role !== 'viewer'
  const canDelete = project.role === 'owner' || project.role === 'admin'
  const filtered = Boolean(query.q || query.status.length || query.from || query.to)

  function update(changes: Partial<DocumentQuery>) {
    setParams(writeQuery({ ...query, ...changes }), { replace: true })
    setCursors([null])
  }

  function changeFilter(model: GridFilterModel) {
    setFilterModel(model)
    const filters = fromFilterModel(model)
    if (!sameFilters(filters, query)) update(filters)
  }

  function clearFilters() {
    setFilterModel({ items: [] })
    update(NO_FILTERS)
  }

  const columns = useMemo(() => documentColumns(project.id, canDelete, setToDelete), [project.id, canDelete])
  // Memoized: a new array on every render looks like a sort change to the grid.
  const sortModel = useMemo<GridSortModel>(
    () => [{ field: query.sort, sort: query.order }],
    [query.sort, query.order],
  )

  function changeSort(model: GridSortModel) {
    const next = model[0]
    if (!next?.sort) return
    const field = next.field as SortField
    update(
      field === query.sort ? { order: next.sort } : { sort: field, order: DEFAULT_ORDER[field] },
    )
  }

  const items = documents.data?.items ?? []
  const nextCursor = documents.data?.next_cursor ?? null

  function changePage(model: GridPaginationModel) {
    if (model.pageSize !== query.limit) update({ limit: model.pageSize })
    else if (model.page > page && nextCursor) setCursors((c) => [...c, nextCursor])
    else if (model.page < page) setCursors((c) => c.slice(0, model.page + 1))
  }

  return (
    <Stack spacing={2} sx={{ mt: 3, flex: 1, minHeight: 0 }}>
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
        <DataGrid
          aria-label="Documents"
          rows={items}
          columns={columns}
          loading={documents.isPending}
          getRowHeight={() => 'auto'}
          density="compact"
          disableRowSelectionOnClick
          disableColumnSelector
          sortingMode="server"
          sortModel={sortModel}
          onSortModelChange={changeSort}
          filterMode="server"
          filterModel={filterModel}
          onFilterModelChange={changeFilter}
          filterDebounceMs={SEARCH_DEBOUNCE_MS}
          paginationMode="server"
          // Unknown (-1) while there are more pages; on the last page the total is known.
          // Passing it keeps "next page" disabled, which -1 alone doesn't do in the browser.
          rowCount={nextCursor ? -1 : page * query.limit + items.length}
          paginationMeta={{ hasNextPage: Boolean(nextCursor) }}
          paginationModel={{ page, pageSize: query.limit }}
          onPaginationModelChange={changePage}
          pageSizeOptions={PAGE_SIZES}
          localeText={{ paginationDisplayedRows: ({ from, to }) => `${from}–${to}` }}
          slots={{ noRowsOverlay: NoRows }}
          slotProps={{
            loadingOverlay: { variant: 'skeleton', noRowsVariant: 'skeleton' },
            noRowsOverlay: {
              filtered,
              onClear: clearFilters,
              onFiles: canUpload ? uploads.add : undefined,
            },
          }}
          // Fills the rest of the page and scrolls its rows; below the minimum
          // height the page scrolls instead.
          sx={{ flex: 1, minHeight: 320, '--DataGrid-overlayHeight': '160px' }}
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
