import UploadFileIcon from '@mui/icons-material/UploadFile'
import { Alert, Box, Button, LinearProgress, Stack, Typography } from '@mui/material'
import { useRef } from 'react'
import type { UploadItem } from './useUploads'

type ButtonProps = { onFiles: (files: File[]) => void }

export default function UploadButton({ onFiles }: ButtonProps) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button
        variant="contained"
        startIcon={<UploadFileIcon />}
        onClick={() => input.current?.click()}
      >
        Upload PDF
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        accept="application/pdf,.pdf"
        hidden
        aria-label="PDF files"
        data-testid="upload-input"
        onChange={(event) => {
          onFiles(Array.from(event.target.files ?? []))
          event.target.value = ''
        }}
      />
    </>
  )
}

type ListProps = {
  items: UploadItem[]
  onRetry: (item: UploadItem) => void
  onDismiss: (id: number) => void
}

export function UploadList({ items, onRetry, onDismiss }: ListProps) {
  if (items.length === 0) return null
  return (
    <Stack spacing={1} component="ul" aria-label="Uploads" sx={{ listStyle: 'none', p: 0, m: 0 }}>
      {items.map((item) => (
        <li key={item.id}>
          {item.phase === 'error' ? (
            <Alert
              severity="error"
              action={
                <>
                  {item.retry && (
                    <Button color="inherit" size="small" onClick={() => onRetry(item)}>
                      {item.retry === 'complete' ? 'Try again' : 'Start again'}
                    </Button>
                  )}
                  <Button color="inherit" size="small" onClick={() => onDismiss(item.id)}>
                    Dismiss
                  </Button>
                </>
              }
            >
              <Box sx={{ overflowWrap: 'anywhere' }}>
                {item.file.name}: {item.message}
              </Box>
            </Alert>
          ) : (
            <Box>
              <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                {item.file.name}
                {item.phase === 'done' && ' — uploaded'}
                {item.phase === 'finishing' && ' — checking…'}
              </Typography>
              {item.phase !== 'done' && (
                <LinearProgress
                  aria-label={`Uploading ${item.file.name}`}
                  variant={item.progress === null ? 'indeterminate' : 'determinate'}
                  value={(item.progress ?? 0) * 100}
                />
              )}
              {item.phase === 'done' && (
                <Button size="small" onClick={() => onDismiss(item.id)}>
                  Dismiss
                </Button>
              )}
            </Box>
          )}
        </li>
      ))}
    </Stack>
  )
}
