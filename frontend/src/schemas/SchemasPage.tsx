import { Alert, Button, Container, Link as MuiLink, Stack, Typography } from '@mui/material'
import { DataGrid, type GridFilterModel, type GridPaginationModel, type GridSortModel } from '@mui/x-data-grid'
import { useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { useProject } from '../projects/queries'
import { SCHEMA_SORTS, type SchemaQuery, type SchemaSort, type SchemaSummary, type SortOrder } from './api'
import DeleteSchemaDialog from './DeleteSchemaDialog'
import { useSchemas } from './queries'
import { schemaColumns } from './schemaColumns'

const PAGE_SIZES = [10, 25, 50, 100]
const DEFAULT_ORDER: Record<SchemaSort, SortOrder> = {
  updated_at: 'desc',
  name: 'asc',
  version: 'desc',
  fields: 'desc',
}
/** How long the grid waits after typing in a filter before searching. */
const SEARCH_DEBOUNCE_MS = 300
const SEARCH_MAX_LENGTH = 200

/** Reads the list's search, sort and page size from the URL. */
function readQuery(params: URLSearchParams): SchemaQuery {
  const sort = SCHEMA_SORTS.find((s) => s === params.get('sort')) ?? 'updated_at'
  const order = params.get('order')
  const limit = Number(params.get('limit'))
  return {
    q: (params.get('q') ?? '').trim().slice(0, SEARCH_MAX_LENGTH),
    sort,
    order: order === 'asc' || order === 'desc' ? order : DEFAULT_ORDER[sort],
    limit: PAGE_SIZES.includes(limit) ? limit : 25,
  }
}

function writeQuery(query: SchemaQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.q) params.set('q', query.q)
  if (query.sort !== 'updated_at' || query.order !== DEFAULT_ORDER.updated_at) {
    params.set('sort', query.sort)
    params.set('order', query.order)
  }
  if (query.limit !== 25) params.set('limit', String(query.limit))
  return params
}

function toFilterModel(query: SchemaQuery): GridFilterModel {
  return { items: query.q ? [{ id: 1, field: 'name', operator: 'contains', value: query.q }] : [] }
}

function searchOf(model: GridFilterModel): string {
  const item = model.items[0]
  return item?.field === 'name' && typeof item.value === 'string' ? item.value.trim().slice(0, SEARCH_MAX_LENGTH) : ''
}

declare module '@mui/x-data-grid' {
  interface NoRowsOverlayPropsOverrides {
    filtered: boolean
    onClear: () => void
    canCreate?: boolean
  }
}

export default function SchemasPage() {
  const { projectId = '' } = useParams()
  const project = useProject(projectId)
  const [params, setParams] = useSearchParams()
  const query = readQuery(params)
  // Cursors of the pages shown so far. cursors[i] loads page i; the first is null.
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  // The grid's own copy, so a filter being edited (no value yet) stays in the panel.
  const [filterModel, setFilterModel] = useState(() => toFilterModel(query))
  const [toDelete, setToDelete] = useState<SchemaSummary | null>(null)

  const page = cursors.length - 1
  const schemas = useSchemas(projectId, query, cursors[page])
  const canEdit = project.data?.role === 'owner' || project.data?.role === 'admin'
  const items = schemas.data?.items ?? []
  const nextCursor = schemas.data?.next_cursor ?? null

  function update(changes: Partial<SchemaQuery>) {
    setParams(writeQuery({ ...query, ...changes }), { replace: true })
    setCursors([null])
  }

  function changeFilter(model: GridFilterModel) {
    setFilterModel(model)
    const q = searchOf(model)
    if (q !== query.q) update({ q })
  }

  function clearFilters() {
    setFilterModel({ items: [] })
    update({ q: '' })
  }

  const columns = useMemo(() => schemaColumns(projectId, canEdit, setToDelete), [projectId, canEdit])
  // Memoized: a new array on every render looks like a sort change to the grid.
  const sortModel = useMemo<GridSortModel>(() => [{ field: query.sort, sort: query.order }], [query.sort, query.order])

  function changeSort(model: GridSortModel) {
    const next = model[0]
    if (!next?.sort) return
    const field = next.field as SchemaSort
    update(field === query.sort ? { order: next.sort } : { sort: field, order: DEFAULT_ORDER[field] })
  }

  function changePage(model: GridPaginationModel) {
    if (model.pageSize !== query.limit) update({ limit: model.pageSize })
    else if (model.page > page && nextCursor) setCursors((c) => [...c, nextCursor])
    else if (model.page < page) setCursors((c) => c.slice(0, model.page + 1))
  }

  return (
    // A full-height column so the grid can take the rest of the page.
    <Container
      maxWidth="lg"
      sx={{ py: 4, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}
    >
      <MuiLink component={Link} to={`/projects/${projectId}`} sx={{ alignSelf: 'flex-start' }}>
        Back to project
      </MuiLink>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, my: 2 }}
      >
        <Typography variant="h4" component="h1">
          Extraction schemas
        </Typography>
        {canEdit && (
          <Button variant="contained" component={Link} to={`/projects/${projectId}/schemas/new`}>
            New schema
          </Button>
        )}
      </Stack>

      {schemas.isError ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void schemas.refetch()}>
              Retry
            </Button>
          }
        >
          Schemas could not be loaded.
        </Alert>
      ) : (
        <DataGrid
          aria-label="Schemas"
          rows={items}
          columns={columns}
          loading={schemas.isPending}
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
          slots={{ noRowsOverlay: NoSchemas }}
          slotProps={{
            loadingOverlay: { variant: 'skeleton', noRowsVariant: 'skeleton' },
            noRowsOverlay: { filtered: Boolean(query.q), onClear: clearFilters, canCreate: canEdit },
          }}
          sx={{ flex: 1, minHeight: 320, '--DataGrid-overlayHeight': '160px' }}
        />
      )}
      <DeleteSchemaDialog
        projectId={projectId}
        schema={toDelete}
        onClose={() => setToDelete(null)}
        onDeleted={() => {
          setToDelete(null)
          if (items.length === 1 && page > 0) setCursors((c) => c.slice(0, -1))
        }}
      />
    </Container>
  )
}

function NoSchemas({ filtered, onClear, canCreate }: { filtered: boolean; onClear: () => void; canCreate?: boolean }) {
  return (
    <Stack spacing={1} sx={{ alignItems: 'center', justifyContent: 'center', height: '100%' }}>
      {filtered ? (
        <>
          <Typography>No schemas match this filter</Typography>
          <Button onClick={onClear}>Clear filter</Button>
        </>
      ) : (
        <Typography>No schemas yet.{canCreate ? ' Create one to define the fields to extract.' : ''}</Typography>
      )}
    </Stack>
  )
}
