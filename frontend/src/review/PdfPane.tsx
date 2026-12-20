import ChevronLeft from '@mui/icons-material/ChevronLeft'
import ChevronRight from '@mui/icons-material/ChevronRight'
import RotateRight from '@mui/icons-material/RotateRight'
import ZoomIn from '@mui/icons-material/ZoomIn'
import ZoomOut from '@mui/icons-material/ZoomOut'
import { Alert, Box, Button, IconButton, Paper, Skeleton, Stack, Tooltip, Typography } from '@mui/material'
import { useEffect, useRef, useState } from 'react'
import type { BBox } from './api'
import { ZOOM_STEPS, evidenceRect, pageSize, type Rotation } from './evidenceRect'
import { openPdf, type PdfDocument, type PdfPage } from './pdf'

export type Highlight = {
  label: string
  bbox: BBox
  pageWidth: number
  pageHeight: number
}

type Props = {
  url: string | undefined
  urlError: boolean
  page: number
  onPageChange: (page: number) => void
  /** The selected field's evidence when it is on the current page and has coordinates. */
  highlight: Highlight | null
  onRetry: () => void
}

export default function PdfPane({ url, urlError, page, onPageChange, highlight, onRetry }: Props) {
  const [doc, setDoc] = useState<PdfDocument | null>(null)
  const [failedLoad, setFailedLoad] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [zoomIndex, setZoomIndex] = useState(2)
  const [rotation, setRotation] = useState<Rotation>(0)
  const [pdfPage, setPdfPage] = useState<PdfPage | null>(null)
  const [failedPage, setFailedPage] = useState<string | null>(null)
  const [failedRender, setFailedRender] = useState<PdfPage | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const markRef = useRef<HTMLDivElement>(null)
  const zoom = ZOOM_STEPS[zoomIndex]

  useEffect(() => {
    if (!url) return
    let cancelled = false
    let opened: PdfDocument | null = null
    openPdf(url)
      .then((d) => {
        if (cancelled) return d.destroy()
        opened = d
        setDoc(d)
      })
      .catch(() => !cancelled && setFailedLoad(`${url}#${attempt}`))
    return () => {
      cancelled = true
      opened?.destroy()
      setDoc(null)
    }
  }, [url, attempt])

  const pages = doc?.numPages ?? 0
  const current = Math.min(Math.max(page, 1), Math.max(pages, 1))

  useEffect(() => {
    if (!doc) return
    let cancelled = false
    doc
      .getPage(current)
      .then((p) => !cancelled && setPdfPage(p))
      .catch(() => !cancelled && setFailedPage(`${attempt}:${current}`))
    return () => {
      cancelled = true
    }
  }, [doc, current, attempt])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!pdfPage || !canvas) return
    const job = pdfPage.render(canvas, zoom, rotation)
    job.promise.catch((error: { name?: string }) => {
      if (error?.name !== 'RenderingCancelledException') setFailedRender(pdfPage)
    })
    return () => job.cancel()
  }, [pdfPage, zoom, rotation])

  useEffect(() => {
    markRef.current?.scrollIntoView?.({ block: 'center', inline: 'center' })
  }, [highlight, zoom, rotation, current])

  const failed =
    urlError || failedLoad === `${url}#${attempt}` || failedPage === `${attempt}:${current}` || (pdfPage !== null && failedRender === pdfPage)
  if (failed) {
    return (
      <Alert
        severity="error"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              setAttempt((n) => n + 1)
              onRetry()
            }}
          >
            Retry
          </Button>
        }
      >
        The document could not be displayed. The extracted values are still available.
      </Alert>
    )
  }

  const rect = highlight && pdfPage ? placed(highlight, zoom, rotation) : null
  const size = pdfPage ? pageSize(pdfPage.width, pdfPage.height, zoom, rotation) : null

  return (
    <Stack sx={{ height: '100%', minHeight: 0 }}>
      {/* Three columns: nothing on the left, page navigation centered, the
          other tools on the right. A narrow pane stacks them instead. */}
      <Box sx={{ containerType: 'inline-size', pb: 1 }}>
        <Box
          role="toolbar"
          aria-label="PDF controls"
          sx={{
            display: 'grid',
            gridTemplateColumns: '1fr auto 1fr',
            alignItems: 'center',
            '@container (max-width: 440px)': { gridTemplateColumns: '1fr', justifyItems: 'center' },
          }}
        >
          <Box sx={{ '@container (max-width: 440px)': { display: 'none' } }} />
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <Tooltip title="Previous page">
              <span>
                <IconButton color="primary" aria-label="Previous page" disabled={current <= 1} onClick={() => onPageChange(current - 1)}>
                  <ChevronLeft />
                </IconButton>
              </span>
            </Tooltip>
            <Typography aria-live="polite" sx={{ minWidth: 90, textAlign: 'center' }}>
              {pages ? `Page ${current} of ${pages}` : 'Loading…'}
            </Typography>
            <Tooltip title="Next page">
              <span>
                <IconButton color="primary" aria-label="Next page" disabled={current >= pages} onClick={() => onPageChange(current + 1)}>
                  <ChevronRight />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ alignItems: 'center', justifySelf: 'end', '@container (max-width: 440px)': { justifySelf: 'center' } }}
          >
            <IconButton color="primary" aria-label="Zoom out" disabled={zoomIndex === 0} onClick={() => setZoomIndex(zoomIndex - 1)}>
              <ZoomOut />
            </IconButton>
            <Typography sx={{ minWidth: 48, textAlign: 'center' }}>{Math.round(zoom * 100)}%</Typography>
            <IconButton
              color="primary"
              aria-label="Zoom in"
              disabled={zoomIndex === ZOOM_STEPS.length - 1}
              onClick={() => setZoomIndex(zoomIndex + 1)}
            >
              <ZoomIn />
            </IconButton>
            <IconButton color="primary" aria-label="Rotate" onClick={() => setRotation(((rotation + 90) % 360) as Rotation)}>
              <RotateRight />
            </IconButton>
          </Stack>
        </Box>
      </Box>
      <Paper variant="outlined" sx={{ flex: 1, minHeight: 0, overflow: 'auto', bgcolor: 'grey.100', p: 1 }}>
        {!pdfPage || !size ? (
          <Skeleton variant="rectangular" height={480} role="status" aria-label="Loading document" />
        ) : (
          <Box sx={{ position: 'relative', width: size.width, height: size.height, mx: 'auto', bgcolor: 'common.white' }}>
            <canvas ref={canvasRef} aria-label={`Page ${current}`} style={{ display: 'block' }} />
            {rect && highlight && (
              <Box
                ref={markRef}
                data-testid="evidence-highlight"
                role="img"
                aria-label={`Evidence for ${highlight.label}`}
                sx={{
                  position: 'absolute',
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  height: rect.height,
                  border: 2,
                  borderColor: 'primary.main',
                  bgcolor: 'rgba(25, 118, 210, 0.2)',
                  pointerEvents: 'none',
                }}
              >
                <Box
                  component="span"
                  sx={{
                    position: 'absolute',
                    bottom: '100%',
                    left: -2,
                    px: 0.5,
                    fontSize: 12,
                    whiteSpace: 'nowrap',
                    color: 'common.white',
                    bgcolor: 'primary.main',
                  }}
                >
                  {highlight.label}
                </Box>
              </Box>
            )}
          </Box>
        )}
      </Paper>
    </Stack>
  )
}

function placed(h: Highlight, zoom: number, rotation: Rotation) {
  return evidenceRect(h.bbox, h.pageWidth, h.pageHeight, zoom, rotation)
}
