import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../projects/api'
import { approve, getFileUrl, getReview, rerun, saveDraft, type Review, type SaveBody } from './api'

export const reviewKeys = {
  review: (projectId: string, documentId: string) => ['review', projectId, documentId] as const,
  file: (projectId: string, documentId: string, runId: string | null) =>
    ['review', projectId, documentId, 'file', runId] as const,
}

const POLL_MS = 3000

/**
 * The document's current review. Polls while a re-run is in progress. The page
 * keeps unsaved edits in its own state, so a refresh never replaces them.
 */
export function useReview(projectId: string, documentId: string) {
  return useQuery({
    queryKey: reviewKeys.review(projectId, documentId),
    queryFn: ({ signal }) => getReview(projectId, documentId, signal),
    retry: (count, error) => !(error instanceof ApiError) && count < 2,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const status = query.state.data?.rerun?.status
      return status === 'queued' || status === 'processing' ? POLL_MS : false
    },
  })
}

export function usePdfUrl(projectId: string, documentId: string, runId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: reviewKeys.file(projectId, documentId, runId),
    queryFn: () => getFileUrl(projectId, documentId),
    enabled,
    retry: false,
    staleTime: Infinity,
    gcTime: 60_000,
  })
}

export function useWriteReview(projectId: string, documentId: string) {
  const queryClient = useQueryClient()
  const key = reviewKeys.review(projectId, documentId)
  const onSuccess = (data: Review) => queryClient.setQueryData(key, data)
  const save = useMutation({
    mutationFn: (body: SaveBody) => saveDraft(projectId, documentId, body),
    onSuccess,
  })
  const approval = useMutation({
    mutationFn: (body: SaveBody) => approve(projectId, documentId, body),
    onSuccess,
  })
  const restart = useMutation({
    mutationFn: (schemaId: string | null) => rerun(projectId, documentId, schemaId),
    onSuccess,
  })
  return { save, approval, restart }
}
