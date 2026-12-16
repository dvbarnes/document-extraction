import type { QueueRun } from './api'

// Replaces the head of the list with fresh data, keeping older pages already
// loaded. Rows are keyed by run id so a refresh never duplicates a record.
export function mergeRefresh(
  existing: QueueRun[],
  fresh: QueueRun[],
  freshCursor: string | null,
  existingCursor: string | null,
) {
  const ids = new Set(fresh.map((run) => run.run_id))
  // Older rows already loaded: everything after the last refreshed row. If that
  // row was not loaded before, fall back to what lies beyond the refreshed count.
  const last = fresh.at(-1)
  const at = last ? existing.findIndex((run) => run.run_id === last.run_id) : -1
  const tail = existing.slice(at >= 0 ? at + 1 : fresh.length).filter((run) => !ids.has(run.run_id))
  // If the refresh covered everything loaded, its cursor is the current one.
  const cursor = existing.length <= fresh.length ? freshCursor : existingCursor
  return { items: [...fresh, ...tail], cursor }
}
