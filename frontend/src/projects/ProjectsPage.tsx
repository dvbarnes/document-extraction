import { Alert, Button, Container, Snackbar, Stack, Typography } from '@mui/material'
import {
  DataGrid,
  type GridFilterItem,
  type GridFilterModel,
  type GridPaginationModel,
  type GridSortModel,
} from '@mui/x-data-grid'
import { useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import {
  PROJECT_ROLES,
  PROJECT_SORTS,
  type Project,
  type ProjectQuery,
  type ProjectRole,
  type ProjectSort,
  type SortOrder,
} from './api'
import CreateProjectDialog from './CreateProjectDialog'
import DeleteProjectDialog from './DeleteProjectDialog'
import EditProjectDialog from './EditProjectDialog'
import { projectColumns } from './projectColumns'
import { useProjects } from './queries'

const PAGE_SIZES = [10, 25, 50, 100]
const DEFAULT_ORDER: Record<ProjectSort, SortOrder> = {
  created_at: 'desc',
  name: 'asc',
  updated_at: 'desc',
}
/** How long the grid waits after typing in a filter before searching. */
const SEARCH_DEBOUNCE_MS = 300
const SEARCH_MAX_LENGTH = 200

/**
 * Reads the query from the URL. The free DataGrid has one column filter at a
 * time, so only the first of name and role is kept: a filter the grid can't
 * show must not narrow the list.
 */
function readQuery(params: URLSearchParams): ProjectQuery {
  const sort = PROJECT_SORTS.find((s) => s === params.get('sort')) ?? 'created_at'
  const order = params.get('order')
  const limit = Number(params.get('limit'))
  const q = (params.get('q') ?? '').trim().slice(0, SEARCH_MAX_LENGTH)
  const role = q
    ? []
    : (params.get('role') ?? '')
        .split(',')
        .filter((r): r is ProjectRole => PROJECT_ROLES.includes(r as ProjectRole))
  return {
    q,
    role,
    sort,
    order: order === 'asc' || order === 'desc' ? order : DEFAULT_ORDER[sort],
    limit: PAGE_SIZES.includes(limit) ? limit : 25,
  }
}

function writeQuery(query: ProjectQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.q) params.set('q', query.q)
  if (query.role.length) params.set('role', query.role.join(','))
  if (query.sort !== 'created_at' || query.order !== DEFAULT_ORDER.created_at) {
    params.set('sort', query.sort)
    params.set('order', query.order)
  }
  if (query.limit !== 25) params.set('limit', String(query.limit))
  return params
}

function toFilterModel(query: ProjectQuery): GridFilterModel {
  const item: GridFilterItem | null = query.q
    ? { id: 1, field: 'name', operator: 'contains', value: query.q }
    : query.role.length
      ? { id: 1, field: 'role', operator: 'isAnyOf', value: query.role }
      : null
  return { items: item ? [item] : [] }
}

function fromFilterModel(model: GridFilterModel): Pick<ProjectQuery, 'q' | 'role'> {
  const item = model.items[0]
  if (item?.field === 'name' && typeof item.value === 'string') {
    return { q: item.value.trim().slice(0, SEARCH_MAX_LENGTH), role: [] }
  }
  if (item?.field === 'role' && Array.isArray(item.value)) {
    return { q: '', role: item.value as ProjectRole[] }
  }
  return { q: '', role: [] }
}

declare module '@mui/x-data-grid' {
  interface NoRowsOverlayPropsOverrides {
    filtered: boolean
    onClear: () => void
    onCreate?: () => void
  }
}

function NoProjects({
  filtered,
  onClear,
  onCreate,
}: {
  filtered: boolean
  onClear: () => void
  onCreate?: () => void
}) {
  return (
    <Stack spacing={1} sx={{ alignItems: 'center', justifyContent: 'center', height: '100%' }}>
      {filtered ? (
        <>
          <Typography>No projects match this filter</Typography>
          <Button onClick={onClear}>Clear filter</Button>
        </>
      ) : (
        <>
          <Typography>No projects yet</Typography>
          <Button variant="outlined" onClick={onCreate}>
            Create project
          </Button>
        </>
      )}
    </Stack>
  )
}

export default function ProjectsPage() {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const query = readQuery(params)
  // Cursors of the pages shown so far. cursors[i] loads page i; the first is null.
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  // The grid's own copy, so a filter being edited (no value yet) stays in the panel.
  const [filterModel, setFilterModel] = useState(() => toFilterModel(query))
  const [dialogOpen, setDialogOpen] = useState(false)
  const [created, setCreated] = useState<Project | null>(null)
  const [deletedNotice, setDeletedNotice] = useState(false)
  const [toDelete, setToDelete] = useState<Project | null>(null)
  const [toEdit, setToEdit] = useState<Project | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)

  const page = cursors.length - 1
  const projects = useProjects(query, cursors[page])
  const items = projects.data?.items ?? []
  const nextCursor = projects.data?.next_cursor ?? null
  const filtered = Boolean(query.q || query.role.length)

  function update(changes: Partial<ProjectQuery>) {
    setParams(writeQuery({ ...query, ...changes }), { replace: true })
    setCursors([null])
  }

  function changeFilter(model: GridFilterModel) {
    setFilterModel(model)
    const next = fromFilterModel(model)
    if (next.q !== query.q || next.role.join() !== query.role.join()) update(next)
  }

  function clearFilters() {
    setFilterModel({ items: [] })
    update({ q: '', role: [] })
  }

  const columns = useMemo(() => projectColumns(setToEdit, setToDelete), [])
  // Memoized: a new array on every render looks like a sort change to the grid.
  const sortModel = useMemo<GridSortModel>(
    () => [{ field: query.sort, sort: query.order }],
    [query.sort, query.order],
  )

  function changeSort(model: GridSortModel) {
    const next = model[0]
    if (!next?.sort) return
    const field = next.field as ProjectSort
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
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' }, mb: 3 }}
      >
        <Typography variant="h4" component="h1">
          Projects
        </Typography>
        <Button variant="contained" onClick={() => setDialogOpen(true)}>
          Create project
        </Button>
      </Stack>

      {projects.isError ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void projects.refetch()}>
              Retry
            </Button>
          }
        >
          Projects could not be loaded.
        </Alert>
      ) : (
        <DataGrid
          aria-label="Projects"
          rows={items}
          columns={columns}
          loading={projects.isPending}
          density="compact"
          getRowHeight={() => 'auto'}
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
          slots={{ noRowsOverlay: NoProjects }}
          slotProps={{
            loadingOverlay: { variant: 'skeleton', noRowsVariant: 'skeleton' },
            noRowsOverlay: {
              filtered,
              onClear: clearFilters,
              onCreate: () => setDialogOpen(true),
            },
          }}
          sx={{ flex: 1, minHeight: 320, '--DataGrid-overlayHeight': '160px' }}
        />
      )}

      <CreateProjectDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreated={(project) => {
          setDialogOpen(false)
          setCreated(project)
        }}
      />
      <Snackbar
        open={created !== null}
        autoHideDuration={8000}
        onClose={(_, reason) => reason !== 'clickaway' && setCreated(null)}
        message="Project created"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              const id = created?.id
              setCreated(null)
              if (id) void navigate(`/projects/${id}`)
            }}
          >
            Open
          </Button>
        }
      />
      {toEdit && (
        <EditProjectDialog
          key={toEdit.id}
          project={toEdit}
          open
          onClose={() => setToEdit(null)}
          onSaved={() => {
            setToEdit(null)
            setSavedNotice(true)
          }}
        />
      )}
      <Snackbar
        open={savedNotice}
        autoHideDuration={6000}
        onClose={(_, reason) => reason !== 'clickaway' && setSavedNotice(false)}
        message="Project saved"
      />
      {toDelete && (
        <DeleteProjectDialog
          project={toDelete}
          open
          onClose={() => setToDelete(null)}
          onDeleted={() => {
            setToDelete(null)
            setDeletedNotice(true)
            if (items.length === 1 && page > 0) setCursors((c) => c.slice(0, -1))
          }}
        />
      )}
      <Snackbar
        open={deletedNotice}
        autoHideDuration={6000}
        onClose={(_, reason) => reason !== 'clickaway' && setDeletedNotice(false)}
        message="Project deleted"
      />
    </Container>
  )
}
