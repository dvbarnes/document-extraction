import { Box, Button, Chip, Link as MuiLink, Stack, Typography } from '@mui/material'
import { Link } from 'react-router'
import type { Review } from './api'
import { revisionLabel } from './status'

type Props = {
  projectId: string
  review: Review
  dirtyCount: number
  busy: 'save' | 'approve' | null
  onSave: () => void
  onApprove: () => void
  onDiscard: () => void
}

export default function ReviewHeader({ projectId, review, dirtyCount, busy, onSave, onApprove, onDiscard }: Props) {
  const run = review.run
  const rerunning = review.rerun?.status === 'queued' || review.rerun?.status === 'processing'
  const locked = !review.can_edit || busy !== null
  return (
    <Box component="header" sx={{ pb: 1.5 }}>
      <MuiLink component={Link} to={`/projects/${projectId}`}>
        Back to project
      </MuiLink>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ justifyContent: 'space-between', mt: 0.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h5" component="h1" sx={{ overflowWrap: 'anywhere' }}>
            {review.file_name}
          </Typography>
          {run && (
            <Typography variant="body2" color="text.secondary">
              {run.schema_name} · version {run.schema_version_number}
              {run.extracted_at && <> · extracted {new Date(run.extracted_at).toLocaleString()}</>}
            </Typography>
          )}
        </Box>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}>
          {run && (
            <Chip
              label={revisionLabel(review)}
              color={review.revision?.status === 'approved' ? 'success' : 'default'}
              variant={review.revision ? 'filled' : 'outlined'}
            />
          )}
          {dirtyCount > 0 && (
            <>
              <Typography variant="body2" role="status">
                {dirtyCount} unsaved {dirtyCount === 1 ? 'change' : 'changes'}
              </Typography>
              <Button variant="outlined" disabled={busy !== null} onClick={onDiscard}>
                Discard changes
              </Button>
            </>
          )}
          {/* With no values yet, the fields pane offers to start an extraction. */}
          {run && (review.can_edit || rerunning) ? (
            <>
              <Button variant="outlined" disabled={locked} onClick={onSave}>
                {busy === 'save' ? 'Saving…' : 'Save draft'}
              </Button>
              <Button variant="contained" disabled={locked} onClick={onApprove}>
                {busy === 'approve' ? 'Approving…' : 'Approve'}
              </Button>
            </>
          ) : null}
        </Stack>
      </Stack>
    </Box>
  )
}
