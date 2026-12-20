import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  LinearProgress,
  Link as MuiLink,
  Skeleton,
  Snackbar,
  Stack,
  Typography,
} from '@mui/material'
import { useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError } from '../projects/api'
import type { FieldValue } from './api'
import FieldsPane from './FieldsPane'
import PaneDivider from './PaneDivider'
import NotExtracted from './NotExtracted'
import { clientError, useReviewForm } from './form'
import PdfPane, { type Highlight } from './PdfPane'
import { usePdfUrl, useReview, useWriteReview } from './queries'
import { useSplit } from './split'
import RerunDialog from './RerunDialog'
import ReviewHeader from './ReviewHeader'
import { useUnsavedGuard } from './useUnsavedGuard'

type Base = { runId: string; revision: number }
type Conflict = 'stale_revision' | 'run_replaced'

export default function ReviewPage() {
  const { projectId = '', documentId = '' } = useParams()
  const query = useReview(projectId, documentId)
  const review = query.data
  const form = useReviewForm(review)
  const { save, approval, restart } = useWriteReview(projectId, documentId)
  const dirty = form.dirtyIds.length > 0
  const guard = useUnsavedGuard(dirty)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [rerunOpen, setRerunOpen] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [split, setSplit] = useSplit()
  const panes = useRef<HTMLDivElement>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  // The success toast. The message stays set while it slides out, and `id`
  // restarts the timer when another save succeeds while it is still showing.
  const [toast, setToast] = useState<{ id: number; message: string; open: boolean } | null>(null)
  const showNotice = (message: string) => setToast((t) => ({ id: (t?.id ?? 0) + 1, message, open: true }))
  const hideNotice = () => setToast((t) => (t ? { ...t, open: false } : t))

  // The run and revision the edits are based on. While there are unsaved edits
  // a background refresh does not move it, so a save made after someone else's
  // change is refused (409) rather than silently overwriting it.
  const [base, setBase] = useState<Base | null>(null)
  const latest: Base | null = review?.run
    ? { runId: review.run.id, revision: review.revision?.revision_number ?? 0 }
    : null
  if (!dirty && latest && (base?.runId !== latest.runId || base.revision !== latest.revision)) setBase(latest)
  const based = base ?? latest

  const pdf = usePdfUrl(projectId, documentId, review?.run?.id ?? null, Boolean(review))

  if (query.isPending) {
    return (
      <Box sx={{ p: 3 }} role="status" aria-label="Loading review">
        <Skeleton variant="text" height={48} width="40%" />
        <Stack direction="row" spacing={2} sx={{ mt: 2 }}>
          <Skeleton variant="rectangular" height={480} sx={{ flex: 1 }} />
          <Skeleton variant="rectangular" height={480} sx={{ flex: 1 }} />
        </Stack>
      </Box>
    )
  }
  if (query.isError || !review) {
    const missing = query.error instanceof ApiError && query.error.status === 404
    return (
      <Box sx={{ p: 3 }}>
        {missing ? (
          <>
            <Typography variant="h5" component="h1" gutterBottom>
              There is nothing to review for this document
            </Typography>
            <Typography sx={{ mb: 1 }}>Its file may not have passed the upload checks, or you may not have access.</Typography>
          </>
        ) : (
          <Alert
            severity="error"
            action={
              <Button color="inherit" size="small" onClick={() => void query.refetch()}>
                Retry
              </Button>
            }
          >
            The review could not be loaded.
          </Alert>
        )}
        <MuiLink component={Link} to={`/projects/${projectId}`}>
          Back to project
        </MuiLink>
      </Box>
    )
  }

  const rerunning = review.rerun?.status === 'queued' || review.rerun?.status === 'processing'
  const readOnly = !review.can_edit
  const busy = save.isPending ? 'save' : approval.isPending ? 'approve' : null
  const replaced = dirty && latest !== null && base !== null && base.runId !== latest.runId
  const shownConflict: Conflict | null = conflict ?? (replaced ? 'run_replaced' : null)

  const selected = review.fields.find((f) => f.id === selectedId) ?? null
  const evidence = selected?.evidence
  const highlight: Highlight | null =
    selected && evidence?.bbox && evidence.page === page && evidence.page_width && evidence.page_height
      ? { label: selected.display_name, bbox: evidence.bbox, pageWidth: evidence.page_width, pageHeight: evidence.page_height }
      : null

  function onEvidence(id: string) {
    setSelectedId(id)
    const target = review?.fields.find((f) => f.id === id)?.evidence?.page
    if (target) setPage(target)
  }

  function focusFirstError(ids: string[]) {
    const first = ids[0]
    if (first) setTimeout(() => document.getElementById(`field-${first}`)?.focus(), 0)
  }

  async function write(kind: 'save' | 'approve') {
    if (!review?.run || !based) return
    const invalid = review.fields.filter((f) => clientError(f, form.valueOf(f)))
    if (invalid.length > 0) {
      setProblem('Some values need fixing before saving.')
      focusFirstError(invalid.map((f) => f.id))
      return
    }
    setProblem(null)
    hideNotice()
    setConflict(null)
    const body = { run_id: based.runId, base_revision_number: based.revision, values: form.values() }
    try {
      await (kind === 'save' ? save : approval).mutateAsync(body)
      form.clear()
      showNotice(kind === 'save' ? 'Draft saved. It is not approved yet.' : 'Approved.')
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && (error.code === 'stale_revision' || error.code === 'run_replaced')) {
        setConflict(error.code)
      } else if (error instanceof ApiError && error.status === 422 && error.fieldErrors.length > 0) {
        form.setServerErrors(Object.fromEntries(error.fieldErrors.map((e) => [e.path, e.message])))
        setProblem(kind === 'approve' ? 'The values can’t be approved yet. Fix the fields marked below.' : error.message)
        focusFirstError(error.fieldErrors.map((e) => e.path))
      } else {
        setProblem(`${error instanceof Error ? error.message : 'The request failed.'} Your edits are kept.`)
      }
    }
  }

  async function reload() {
    if (conflict === 'run_replaced' || replaced) form.clear()
    setConflict(null)
    await query.refetch()
  }

  // Unsaved edits only: fields go back to the last saved draft, or the extracted values.
  function discard() {
    form.clear()
    setProblem(null)
    setConflict(null)
    setDiscardOpen(false)
  }

  async function confirmRerun(schemaId: string | null) {
    try {
      await restart.mutateAsync(schemaId)
      form.clear()
      setConflict(null)
      setProblem(null)
      hideNotice()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The extraction could not be started.')
    }
    setRerunOpen(false)
  }

  return (
    <Box sx={{ height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', px: 2, py: 1.5 }}>
      <ReviewHeader
        projectId={projectId}
        review={review}
        dirtyCount={form.dirtyIds.length}
        busy={busy}
        onSave={() => void write('save')}
        onApprove={() => void write('approve')}
        onDiscard={() => (form.dirtyIds.length > 1 ? setDiscardOpen(true) : discard())}
      />
      <Stack spacing={1} sx={{ mb: 1 }} aria-live="polite">
        {rerunning && review.run && (
          <Alert severity="info" role="status">
            A new extraction is running ({review.rerun?.percent ?? 0}%). The previous values are shown read-only until it
            finishes.
            <LinearProgress variant="determinate" value={review.rerun?.percent ?? 0} sx={{ mt: 1 }} />
          </Alert>
        )}
        {review.rerun?.status === 'failed' && review.run && (
          <Alert
            severity="error"
            action={
              review.can_edit ? (
                <Button color="inherit" size="small" onClick={() => setRerunOpen(true)}>
                  Retry
                </Button>
              ) : undefined
            }
          >
            The new extraction failed: {review.rerun.error?.message} The previous values are still current.
          </Alert>
        )}
        {shownConflict && (
          <Alert
            severity="warning"
            action={
              <Button color="inherit" size="small" onClick={() => void reload()}>
                Reload
              </Button>
            }
          >
            {shownConflict === 'run_replaced'
              ? 'A new extraction replaced these values, so your edits can’t be saved. Reload to see the new values; your edits will be discarded.'
              : 'Someone else saved changes after you opened this page. Reload to see them; your edits are kept.'}
          </Alert>
        )}
        {problem && <Alert severity="error">{problem}</Alert>}
        {!review.can_edit && !rerunning && review.run && (
          <Alert severity="info">You can view this review but not change it.</Alert>
        )}
      </Stack>
      <Box
        ref={panes}
        sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: { xs: 'column', md: 'row' }, gap: { xs: 2, md: 0.5 } }}
      >
        <Box
          component="section"
          aria-label="Document"
          sx={{ flex: { xs: 1, md: `0 0 calc(${split}% - 8px)` }, minWidth: 0, minHeight: { xs: 480, md: 0 } }}
        >
          {pdf.isPending && !pdf.isError ? (
            <Skeleton variant="rectangular" height={480} role="status" aria-label="Loading document" />
          ) : (
            <PdfPane
              url={pdf.data?.url}
              urlError={pdf.isError}
              page={page}
              onPageChange={setPage}
              highlight={highlight}
              onRetry={() => void pdf.refetch()}
            />
          )}
        </Box>
        <PaneDivider value={split} onChange={setSplit} container={panes} />
        <Box component="section" aria-label="Extracted fields" sx={{ flex: 1, minWidth: 0, overflowY: 'auto', pr: 0.5 }}>
          {!review.run ? (
            <NotExtracted review={review} onStart={() => setRerunOpen(true)} />
          ) : (
            <FieldsPane
              review={review}
              valueOf={form.valueOf}
              dirtyIds={form.dirtyIds}
              serverErrors={form.serverErrors}
              selectedId={selectedId}
              readOnly={readOnly}
              onSelect={setSelectedId}
              onChange={(id: string, value: FieldValue) => form.setValue(id, value)}
              onEvidence={onEvidence}
            />
          )}
        </Box>
      </Box>
      {rerunOpen && (
        <RerunDialog
          projectId={projectId}
          currentSchemaId={review.run?.schema_id ?? null}
          first={!review.run}
          hasEdits={dirty || review.revision !== null}
          busy={restart.isPending}
          onCancel={() => setRerunOpen(false)}
          onConfirm={(id) => void confirmRerun(id)}
        />
      )}
      <Snackbar
        key={toast?.id}
        open={Boolean(toast?.open) && !problem}
        autoHideDuration={5000}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        // Only the timer or the close button dismiss it, not a click elsewhere.
        onClose={(_event, reason) => reason !== 'clickaway' && hideNotice()}
      >
        <Alert severity="success" variant="filled" onClose={hideNotice} sx={{ boxShadow: 6 }}>
          {toast?.message}
        </Alert>
      </Snackbar>
      <Dialog open={discardOpen} onClose={() => setDiscardOpen(false)} aria-labelledby="discard-title">
        <DialogTitle id="discard-title">Discard {form.dirtyIds.length} unsaved changes?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            The fields go back to their last saved values{review.revision ? ' (the saved draft)' : ' (the extracted values)'}.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDiscardOpen(false)}>Keep editing</Button>
          <Button color="error" onClick={discard}>
            Discard
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={guard.pending !== null} onClose={guard.stay} aria-labelledby="leave-title">
        <DialogTitle id="leave-title">Leave without saving?</DialogTitle>
        <DialogContent>
          <DialogContentText>You have unsaved changes. They will be lost if you leave this page.</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={guard.stay}>Stay</Button>
          <Button color="error" onClick={guard.leave}>
            Leave
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
