import { Alert, Box, Button, LinearProgress, Typography } from '@mui/material'
import type { Review } from './api'

type Props = {
  review: Review
  onStart: () => void
}

/** The fields pane of a document with no finished extraction yet. */
export default function NotExtracted({ review, onStart }: Props) {
  const status = review.rerun?.status
  if (status === 'queued' || status === 'processing') {
    const percent = review.rerun?.percent ?? 0
    return (
      <Alert severity="info" role="status">
        The document is being extracted ({percent}%). The values appear here when it finishes.
        <LinearProgress variant="determinate" value={percent} sx={{ mt: 1 }} />
      </Alert>
    )
  }
  if (status === 'failed') {
    return (
      <Alert
        severity="error"
        action={
          review.can_edit ? (
            <Button color="inherit" size="small" onClick={onStart}>
              Retry
            </Button>
          ) : undefined
        }
      >
        The extraction failed: {review.rerun?.error?.message}
      </Alert>
    )
  }
  return (
    <Box sx={{ p: 3, textAlign: 'center' }}>
      <Typography variant="h6" component="h2" gutterBottom>
        Not extracted yet
      </Typography>
      {review.can_edit ? (
        <>
          <Typography color="text.secondary" sx={{ mb: 2 }}>
            Choose a schema to extract its fields from this document.
          </Typography>
          <Button variant="contained" onClick={onStart}>
            Start extraction
          </Button>
        </>
      ) : (
        <Typography color="text.secondary">A reviewer can start an extraction for this document.</Typography>
      )}
    </Box>
  )
}
