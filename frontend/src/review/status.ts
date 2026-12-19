import type { Review } from './api'

/** "Draft saved (rev 2)" and "Approved (rev 3)": saving and approving are separate states. */
export function revisionLabel(review: Review): string {
  const r = review.revision
  if (!r) return 'No draft saved'
  return r.status === 'approved' ? `Approved (rev ${r.revision_number})` : `Draft saved (rev ${r.revision_number})`
}
