import { useState } from 'react'

export const SPLIT_DEFAULT = 50
export const SPLIT_MIN = 25
export const SPLIT_MAX = 75
const KEY = 'review.split'

export const clampSplit = (value: number) => Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, Math.round(value)))

function stored(): number {
  try {
    const value = Number(window.localStorage.getItem(KEY))
    return value ? clampSplit(value) : SPLIT_DEFAULT
  } catch {
    return SPLIT_DEFAULT
  }
}

/** The document pane's share of the width, in percent, remembered in this browser. */
export function useSplit(): [number, (value: number) => void] {
  const [split, setSplit] = useState(stored)
  function update(value: number) {
    const next = clampSplit(value)
    setSplit(next)
    try {
      window.localStorage.setItem(KEY, String(next))
    } catch {
      // Storage may be unavailable (private mode); the split still works for this visit.
    }
  }
  return [split, update]
}
