import { Box } from '@mui/material'
import type { KeyboardEvent, PointerEvent, RefObject } from 'react'
import { SPLIT_DEFAULT, SPLIT_MAX, SPLIT_MIN } from './split'

type Props = {
  /** The document pane's share of the width, in percent. */
  value: number
  onChange: (value: number) => void
  /** The element both panes sit in; drag positions are measured against it. */
  container: RefObject<HTMLElement | null>
}

const STEP = 2

/**
 * A draggable, keyboard-accessible divider between the document and fields
 * panes. Double-click (or Enter) restores the even split.
 */
export default function PaneDivider({ value, onChange, container }: Props) {
  function fromPointer(event: PointerEvent<HTMLElement>) {
    const rect = container.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return
    onChange(((event.clientX - rect.left) / rect.width) * 100)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const next =
      event.key === 'ArrowLeft'
        ? value - STEP
        : event.key === 'ArrowRight'
          ? value + STEP
          : event.key === 'Home'
            ? SPLIT_MIN
            : event.key === 'End'
              ? SPLIT_MAX
              : event.key === 'Enter'
                ? SPLIT_DEFAULT
                : null
    if (next === null) return
    event.preventDefault()
    onChange(next)
  }

  return (
    <Box
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize document and fields"
      aria-valuenow={value}
      aria-valuemin={SPLIT_MIN}
      aria-valuemax={SPLIT_MAX}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) fromPointer(event)
      }}
      onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
      onDoubleClick={() => onChange(SPLIT_DEFAULT)}
      onKeyDown={onKeyDown}
      sx={{
        display: { xs: 'none', md: 'flex' },
        flex: '0 0 12px',
        cursor: 'col-resize',
        touchAction: 'none',
        justifyContent: 'center',
        borderRadius: 1,
        outline: 'none',
        '&::after': {
          content: '""',
          width: 4,
          my: 1,
          borderRadius: 2,
          bgcolor: 'divider',
          transition: 'background-color 120ms',
        },
        '&:hover::after, &:focus-visible::after, &:active::after': { bgcolor: 'primary.main' },
      }}
    />
  )
}
