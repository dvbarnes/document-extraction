import { describe, expect, it } from 'vitest'
import { INVALID_DATE, clientError, isIsoDate } from './form'
import type { ReviewField } from './api'

describe('isIsoDate', () => {
  it('accepts only real calendar dates written as YYYY-MM-DD', () => {
    expect(isIsoDate('2026-01-31')).toBe(true)
    expect(isIsoDate('2028-02-29')).toBe(true)
    expect(isIsoDate('2026-02-30')).toBe(false)
    expect(isIsoDate('2026-13-01')).toBe(false)
    expect(isIsoDate('01/31/2026')).toBe(false)
    expect(isIsoDate('2026-1-31')).toBe(false)
  })
})

describe('clientError for dates', () => {
  const field = { type: 'date', max_length: null } as ReviewField
  it('asks for a complete date while the picker holds a partial one', () => {
    expect(clientError(field, INVALID_DATE)).toBe('Enter a complete date.')
  })
  it('allows an empty value and a valid date', () => {
    expect(clientError(field, null)).toBeNull()
    expect(clientError(field, '')).toBeNull()
    expect(clientError(field, '2026-01-31')).toBeNull()
  })
})
