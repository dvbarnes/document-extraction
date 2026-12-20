import { DatePicker } from '@mui/x-date-pickers/DatePicker'
import dayjs, { type Dayjs } from 'dayjs'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { INVALID_DATE, isIsoDate } from './form'

type Props = {
  id: string
  label: string
  /** The stored value: an ISO date (YYYY-MM-DD), empty, or text that is not a date. */
  value: string
  required: boolean
  disabled: boolean
  error: boolean
  helperText: string | undefined
  onFocus: () => void
  /** Called with an ISO date, '' when cleared, or INVALID_DATE while the typed date is incomplete. */
  onChange: (value: string) => void
}

const parse = (text: string): Dayjs | null => (isIsoDate(text) ? dayjs(text) : null)

export default function DateInput({ id, label, value, required, disabled, error, helperText, onFocus, onChange }: Props) {
  // The picker's own value, kept here so a half-typed date survives the round
  // trip through the form. It is replaced only when the stored value changes
  // from outside, such as Reset or Discard changes.
  const [draft, setDraft] = useState(() => parse(value))
  const [emitted, setEmitted] = useState(value)
  if (value !== emitted) {
    setEmitted(value)
    setDraft(parse(value))
  }

  // The picker reports a partly typed date (12/DD/2026) the same way as an
  // empty one. Its hidden input is empty only when every part is, so check it
  // whenever the picker reports no date, and again on blur, and report an
  // incomplete date instead of a cleared one.
  const inputRef = useRef<HTMLInputElement>(null)
  function checkPartial() {
    if (draft !== null || (emitted !== '' && emitted !== INVALID_DATE)) return
    const next = inputRef.current?.value ? INVALID_DATE : ''
    if (next !== emitted) {
      setEmitted(next)
      onChange(next)
    }
  }
  const checkAfterChange = useEffectEvent(checkPartial)
  useLayoutEffect(() => checkAfterChange(), [draft, emitted])

  function change(next: Dayjs | null) {
    const text = next === null ? '' : next.isValid() ? next.format('YYYY-MM-DD') : INVALID_DATE
    setDraft(next)
    setEmitted(text)
    onChange(text)
  }

  return (
    <DatePicker
      label={label}
      value={draft}
      onChange={change}
      disabled={disabled}
      slotProps={{
        textField: {
          id,
          inputRef,
          required,
          error,
          helperText,
          onFocus,
          onBlur: checkPartial,
          fullWidth: true,
          size: 'small',
          slotProps: { inputLabel: { shrink: true } },
        },
        openPickerButton: { color: 'primary' },
      }}
    />
  )
}
