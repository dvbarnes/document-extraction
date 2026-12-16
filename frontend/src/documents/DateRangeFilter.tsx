import { Stack, TextField } from '@mui/material'
import type { GridFilterInputValueProps } from '@mui/x-data-grid'

/** The value of the Uploaded column's "between" filter: ISO dates, either may be empty. */
export type DateRange = { from: string; to: string }

/** Filter input for the Uploaded column: two date fields. */
export default function DateRangeFilter({ item, applyValue }: GridFilterInputValueProps) {
  const range = (item.value as DateRange | undefined) ?? { from: '', to: '' }
  const set = (changes: Partial<DateRange>) =>
    applyValue({ ...item, value: { ...range, ...changes } })
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-end' }}>
      <TextField
        label="Uploaded from"
        type="date"
        size="small"
        variant="standard"
        value={range.from}
        onChange={(event) => set({ from: event.target.value })}
        slotProps={{ inputLabel: { shrink: true } }}
      />
      <TextField
        label="Uploaded to"
        type="date"
        size="small"
        variant="standard"
        value={range.to}
        onChange={(event) => set({ to: event.target.value })}
        slotProps={{ inputLabel: { shrink: true } }}
      />
    </Stack>
  )
}
