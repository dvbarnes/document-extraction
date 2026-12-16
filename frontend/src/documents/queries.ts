import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { deleteDocument, listDocuments, type DocumentQuery } from './api'

export const documentKeys = {
  all: (projectId: string) => ['documents', projectId] as const,
  list: (projectId: string, query: DocumentQuery, cursor: string | null) =>
    ['documents', projectId, 'list', query, cursor] as const,
}

export function useDocuments(projectId: string, query: DocumentQuery, cursor: string | null) {
  return useQuery({
    queryKey: documentKeys.list(projectId, query, cursor),
    queryFn: ({ signal }) => listDocuments(projectId, query, cursor, signal),
    placeholderData: keepPreviousData,
    retry: false,
  })
}

export function useInvalidateDocuments(projectId: string) {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: documentKeys.all(projectId) })
}

export function useDeleteDocument(projectId: string) {
  const invalidate = useInvalidateDocuments(projectId)
  return useMutation({
    mutationFn: (documentId: string) => deleteDocument(projectId, documentId),
    onSuccess: invalidate,
  })
}
