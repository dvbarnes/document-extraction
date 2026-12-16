import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createSchema, getSchema, listSchemas, updateSchema, type SchemaDraft } from './api'

export const schemaKeys = {
  list: (projectId: string) => ['schemas', projectId, 'list'] as const,
  detail: (projectId: string, schemaId: string) => ['schemas', projectId, 'detail', schemaId] as const,
}

export function useSchemas(projectId: string) {
  return useInfiniteQuery({
    queryKey: schemaKeys.list(projectId),
    queryFn: ({ pageParam, signal }) => listSchemas(projectId, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  })
}

export function useSchema(projectId: string, schemaId: string, enabled: boolean) {
  return useQuery({
    queryKey: schemaKeys.detail(projectId, schemaId),
    queryFn: ({ signal }) => getSchema(projectId, schemaId, signal),
    enabled,
    retry: false,
  })
}

export function useSaveSchema(projectId: string, schemaId: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ baseVersion, draft }: { baseVersion: number; draft: SchemaDraft }) =>
      schemaId === null ? createSchema(projectId, draft) : updateSchema(projectId, schemaId, baseVersion, draft),
    onSuccess: (schema) => {
      queryClient.setQueryData(schemaKeys.detail(projectId, schema.id), schema)
      return queryClient.invalidateQueries({ queryKey: schemaKeys.list(projectId) })
    },
  })
}
