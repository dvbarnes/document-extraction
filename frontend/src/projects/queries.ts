import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  updateProject,
  type NewProject,
  type ProjectQuery,
} from './api'

export const projectKeys = {
  all: ['projects'] as const,
  /** Every page of every query of the list; invalidate this after a write. */
  lists: ['projects', 'list'] as const,
  list: (query: ProjectQuery, cursor: string | null) =>
    ['projects', 'list', query, cursor] as const,
  detail: (id: string) => ['projects', 'detail', id] as const,
}

export function useProjects(query: ProjectQuery, cursor: string | null) {
  return useQuery({
    queryKey: projectKeys.list(query, cursor),
    queryFn: ({ signal }) => listProjects(query, cursor, signal),
    // Keeps the current page on screen while the next one loads, so the grid doesn't reset.
    placeholderData: keepPreviousData,
  })
}

export function useProject(id: string) {
  return useQuery({
    queryKey: projectKeys.detail(id),
    queryFn: ({ signal }) => getProject(id, signal),
    // A 404 will not change on retry, and other failures offer a Retry button.
    retry: false,
  })
}

export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createProject,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.all }),
  })
}

export function useDeleteProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteProject,
    onSuccess: (_, id) => {
      queryClient.removeQueries({ queryKey: projectKeys.detail(id) })
      return queryClient.invalidateQueries({ queryKey: projectKeys.lists })
    },
  })
}

export function useUpdateProject(id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (changes: NewProject) => updateProject(id, changes),
    onSuccess: (project) => {
      queryClient.setQueryData(projectKeys.detail(id), project)
      return queryClient.invalidateQueries({ queryKey: projectKeys.lists })
    },
  })
}
