import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createSchema,
  deleteSchema,
  getSchema,
  listSchemas,
  updateSchema,
  type SchemaDraft,
  type SchemaQuery,
} from './api'

export const schemaKeys = {
  /** Every page of every query of the list; invalidate this after a write. */
  lists: (projectId: string) => ['schemas', projectId, 'list'] as const,
  list: (projectId: string, query: SchemaQuery, cursor: string | null) =>
    ['schemas', projectId, 'list', query, cursor] as const,
  detail: (projectId: string, schemaId: string) => ['schemas', projectId, 'detail', schemaId] as const,
}

export function useSchemas(projectId: string, query: SchemaQuery, cursor: string | null) {
  return useQuery({
    queryKey: schemaKeys.list(projectId, query, cursor),
    queryFn: ({ signal }) => listSchemas(projectId, query, cursor, signal),
    // Keeps the current page on screen while the next one loads, so the grid doesn't reset.
    placeholderData: keepPreviousData,
    retry: false,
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
      return queryClient.invalidateQueries({ queryKey: schemaKeys.lists(projectId) })
    },
  })
}

export function useDeleteSchema(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (schemaId: string) => deleteSchema(projectId, schemaId),
    onSuccess: (_result, schemaId) => {
      queryClient.removeQueries({ queryKey: schemaKeys.detail(projectId, schemaId) })
      return queryClient.invalidateQueries({ queryKey: schemaKeys.lists(projectId) })
    },
  })
}
