import { useCallback, useMemo, useState } from 'react'
import type { FieldValue, Review, ReviewField } from './api'

/** Blank text is "no value", and numbers compare as text, so `"3"` equals `3`. */
export function normalize(value: FieldValue | undefined): string | boolean | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'boolean') return value
  const text = String(value)
  return text.trim() === '' ? null : text
}

export const sameValue = (a: FieldValue | undefined, b: FieldValue | undefined) => normalize(a) === normalize(b)

export function isMissing(value: FieldValue | undefined) {
  return normalize(value) === null
}

export function suggestionText(field: ReviewField): string {
  const s = field.suggestion
  if (s === null || s === '') return 'nothing'
  if (typeof s === 'boolean') return s ? 'Yes' : 'No'
  return String(s)
}

/** What the date picker reports while the typed date is incomplete or impossible. */
export const INVALID_DATE = 'invalid-date'

/** A real calendar date written as YYYY-MM-DD, the only form the server accepts. */
export function isIsoDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const [y, m, d] = text.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/** The rules the browser checks before saving; the server decides everything else. */
export function clientError(field: ReviewField, value: FieldValue): string | null {
  const text = normalize(value)
  if (field.type === 'date' && typeof text === 'string' && !isIsoDate(text)) {
    return text === INVALID_DATE ? 'Enter a complete date.' : `“${text}” is not a date. Pick one.`
  }
  if (field.max_length !== null && typeof text === 'string' && text.length > field.max_length) {
    return `At most ${field.max_length} characters.`
  }
  return null
}

/**
 * Unsaved edits, kept apart from the server's values. An edit exists only while
 * it differs from what the server last said, so a background refresh never
 * replaces a typed value and an edit undone by hand stops counting.
 */
export function useReviewForm(review: Review | undefined) {
  const [edits, setEdits] = useState<Record<string, FieldValue>>({})
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({})

  const fields = review?.fields
  const dirtyIds = useMemo(
    () =>
      (fields ?? [])
        .filter((f) => f.id in edits && !sameValue(edits[f.id], f.value))
        .map((f) => f.id),
    [fields, edits],
  )

  const valueOf = useCallback(
    (field: ReviewField): FieldValue => (field.id in edits ? edits[field.id] : field.value),
    [edits],
  )

  const setValue = useCallback((id: string, value: FieldValue) => {
    setEdits((current) => ({ ...current, [id]: value }))
    setServerErrors(({ [id]: _removed, ...rest }) => rest)
  }, [])

  const clear = useCallback(() => {
    setEdits({})
    setServerErrors({})
  }, [])

  const values = useCallback(
    () => Object.fromEntries((fields ?? []).map((f) => [f.id, normalize(valueOf(f))])) as Record<string, FieldValue>,
    [fields, valueOf],
  )

  return { valueOf, setValue, clear, values, dirtyIds, serverErrors, setServerErrors }
}
