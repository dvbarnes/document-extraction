import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { mergeRefresh } from './queueMerge'
import { fetchQueue, retryRun, type Actor, type QueueRun, type RunStatus } from './api'

const FILTERS: { value: RunStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'queued', label: 'Queued' },
  { value: 'processing', label: 'Processing' },
  { value: 'ready_for_review', label: 'Ready for review' },
  { value: 'failed', label: 'Failed' },
  { value: 'canceled', label: 'Canceled' },
]

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  processing: 'Processing',
  ready_for_review: 'Ready for review',
  failed: 'Failed',
  canceled: 'Canceled',
}

const MAX_PAGE_SIZE = 100
// Automatic refresh gives up after this many consecutive failures.
const MAX_REFRESH_FAILURES = 3

export type DocumentQueueProps = {
  actor: Actor
  pageSize?: number
  // Delay between automatic refreshes while something is queued or processing.
  refreshMs?: number
  // Upper bound on automatic refreshes before the user must ask for more.
  maxRefreshes?: number
}

type RetryState = { pending: boolean; error?: string }

function isActive(run: QueueRun) {
  return run.status === 'queued' || run.status === 'processing'
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

export default function DocumentQueue(props: DocumentQueueProps) {
  const { workspaceId, userId } = props.actor
  const [filter, setFilter] = useState<RunStatus | 'all'>('all')
  const [reloadKey, setReloadKey] = useState(0)
  return (
    <section aria-labelledby="queue-heading" className="queue">
      <div className="queue-header">
        <h2 id="queue-heading">Document queue</h2>
        <label>
          Show{' '}
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value as RunStatus | 'all')}
          >
            {FILTERS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {/* A new key starts a fresh list, so nothing from the old filter or workspace lingers. */}
      <QueueView
        key={`${workspaceId}:${userId}:${filter}:${reloadKey}`}
        {...props}
        filter={filter}
        onReload={() => setReloadKey((n) => n + 1)}
      />
    </section>
  )
}

function QueueView({
  actor,
  filter,
  onReload,
  pageSize = 25,
  refreshMs = 3000,
  maxRefreshes = 100,
}: DocumentQueueProps & { filter: RunStatus | 'all'; onReload: () => void }) {
  const { workspaceId, userId } = actor
  const [items, setItems] = useState<QueueRun[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState('')
  const [moreState, setMoreState] = useState<{ pending: boolean; error?: string }>({
    pending: false,
  })
  const [retries, setRetries] = useState<Record<string, RetryState>>({})
  const [refreshPaused, setRefreshPaused] = useState(false)
  // Bumped to restart the bounded refresh loop.
  const [refreshGeneration, setRefreshGeneration] = useState(0)

  const itemsRef = useRef(items)
  const cursorRef = useRef(cursor)
  useEffect(() => {
    itemsRef.current = items
    cursorRef.current = cursor
  })
  const retriesInFlight = useRef(new Set<string>())
  const moreController = useRef<AbortController | null>(null)

  const statuses = useMemo(() => (filter === 'all' ? [] : [filter]), [filter])
  const hasActive = items.some(isActive)

  // First page.
  useEffect(() => {
    const controller = new AbortController()
    fetchQueue({ workspaceId, userId }, { statuses, limit: pageSize }, controller.signal)
      .then((page) => {
        setItems(page.items)
        setCursor(page.next_cursor)
        setPhase('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setLoadError(message(error))
        setPhase('error')
      })
    return () => {
      controller.abort()
      moreController.current?.abort()
    }
  }, [workspaceId, userId, statuses, pageSize])

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const limit = Math.min(MAX_PAGE_SIZE, Math.max(pageSize, itemsRef.current.length))
      const page = await fetchQueue({ workspaceId, userId }, { statuses, limit }, signal)
      if (signal?.aborted) return
      const merged = mergeRefresh(itemsRef.current, page.items, page.next_cursor, cursorRef.current)
      setItems(merged.items)
      setCursor(merged.cursor)
    },
    [workspaceId, userId, statuses, pageSize],
  )

  // Bounded refresh: runs only while something is in progress, and stops on
  // unmount, when nothing is active, after repeated failures, or at the limit.
  useEffect(() => {
    if (phase !== 'ready' || !hasActive) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let ticks = 0
    let failures = 0
    const schedule = () => {
      timer = setTimeout(tick, refreshMs)
    }
    const tick = async () => {
      if (document.hidden) return schedule() // does not count toward the limit
      if (ticks >= maxRefreshes) return setRefreshPaused(true)
      ticks += 1
      try {
        await refresh(controller.signal)
        failures = 0
      } catch {
        if (controller.signal.aborted) return
        failures += 1
        if (failures >= MAX_REFRESH_FAILURES) return setRefreshPaused(true)
      }
      if (!controller.signal.aborted) schedule()
    }
    schedule()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [phase, hasActive, refresh, refreshMs, maxRefreshes, refreshGeneration])

  const manualRefresh = () => {
    setRefreshPaused(false)
    setRefreshGeneration((n) => n + 1)
    refresh().catch((error: unknown) => setLoadError(message(error)))
  }

  const loadMore = async () => {
    if (!cursor || moreState.pending) return
    const controller = new AbortController()
    moreController.current = controller
    setMoreState({ pending: true })
    try {
      const page = await fetchQueue(
        { workspaceId, userId },
        { statuses, limit: pageSize, cursor },
        controller.signal,
      )
      if (controller.signal.aborted) return
      setItems((current) => {
        const known = new Set(current.map((run) => run.run_id))
        return [...current, ...page.items.filter((run) => !known.has(run.run_id))]
      })
      setCursor(page.next_cursor)
      setMoreState({ pending: false })
    } catch (error) {
      if (!controller.signal.aborted) setMoreState({ pending: false, error: message(error) })
    }
  }

  const retry = async (run: QueueRun) => {
    // A ref, not state: two clicks in the same tick must not both pass.
    if (retriesInFlight.current.has(run.run_id)) return
    retriesInFlight.current.add(run.run_id)
    setRetries((current) => ({ ...current, [run.run_id]: { pending: true } }))
    try {
      await retryRun({ workspaceId, userId }, run.run_id)
      setRetries((current) => ({ ...current, [run.run_id]: { pending: false } }))
      setRefreshPaused(false)
      setRefreshGeneration((n) => n + 1)
      await refresh().catch(() => undefined)
    } catch (error) {
      // Stays visible until the next attempt.
      setRetries((current) => ({
        ...current,
        [run.run_id]: { pending: false, error: message(error) },
      }))
    } finally {
      retriesInFlight.current.delete(run.run_id)
    }
  }

  return (
    <>
      <div className="queue-toolbar">
        <button type="button" onClick={manualRefresh} disabled={phase !== 'ready'}>
          Refresh
        </button>
      </div>
      {refreshPaused && (
        <p role="status" className="queue-note">
          Automatic refresh is paused. Use Refresh to check again.
        </p>
      )}

      {phase === 'loading' && <p role="status">Loading documents…</p>}

      {phase === 'error' && (
        <div role="alert" className="queue-error">
          <p>Could not load documents: {loadError}</p>
          <button type="button" onClick={onReload}>
            Try again
          </button>
        </div>
      )}

      {phase === 'ready' && items.length === 0 && (
        <p>{filter === 'all' ? 'No documents yet.' : 'No documents match this filter.'}</p>
      )}

      {phase === 'ready' && items.length > 0 && (
        <ul className="queue-list" aria-label="Documents">
          {items.map((run) => (
            <QueueRow key={run.run_id} run={run} retry={retries[run.run_id]} onRetry={retry} />
          ))}
        </ul>
      )}

      {phase === 'ready' && cursor && (
        <button type="button" onClick={loadMore} disabled={moreState.pending}>
          {moreState.pending ? 'Loading…' : 'Load more'}
        </button>
      )}
      {moreState.error && <p role="alert">Could not load more: {moreState.error}</p>}
    </>
  )
}

function QueueRow({
  run,
  retry,
  onRetry,
}: {
  run: QueueRun
  retry: RetryState | undefined
  onRetry: (run: QueueRun) => void
}) {
  const { progress } = run
  return (
    <li className="queue-row" data-status={run.status}>
      <div>
        <strong>{run.document_title}</strong>{' '}
        <span className="queue-meta">
          {run.filename} · v{run.version_number}
        </span>
        {run.retry_of_run_id && <span className="queue-meta"> · retry</span>}
      </div>
      <div>
        <span className={`status status-run-${run.status}`}>{STATUS_LABELS[run.status]}</span>
        {isActive(run) && run.current_stage && (
          <span className="queue-meta"> Stage: {run.current_stage}</span>
        )}
      </div>
      {isActive(run) && (
        <progress
          max={100}
          value={progress.percent}
          aria-label={`Progress for ${run.document_title}`}
        >
          {progress.percent}%
        </progress>
      )}
      {run.status === 'failed' && run.error && (
        <p className="queue-failure">
          Failed{run.current_stage ? ` during ${run.current_stage}` : ''}: {run.error.message}{' '}
          <span className="queue-meta">({run.error.code})</span>
        </p>
      )}
      <div className="queue-actions">
        <a href={`#/documents/${run.document_id}?run=${run.run_id}`}>
          Open<span className="visually-hidden"> {run.document_title}</span>
        </a>
        {run.review_ready && <span className="queue-meta">Ready for review</span>}
        {run.status === 'failed' && run.retried_by_run_id && (
          <span className="queue-meta">Retried</span>
        )}
        {run.can_retry && (
          <button type="button" onClick={() => onRetry(run)} disabled={retry?.pending}>
            {retry?.pending ? 'Retrying…' : 'Retry'}
          </button>
        )}
      </div>
      {retry?.error && (
        <p role="alert" className="queue-error">
          Retry failed: {retry.error}
        </p>
      )}
    </li>
  )
}
