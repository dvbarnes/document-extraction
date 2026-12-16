import type { Project } from './api'
import ProjectFormDialog from './ProjectFormDialog'
import { useCreateProject } from './queries'

type Props = { open: boolean; onClose: () => void; onCreated: (project: Project) => void }

export default function CreateProjectDialog({ open, onClose, onCreated }: Props) {
  const create = useCreateProject()
  return (
    <ProjectFormDialog
      open={open}
      title="Create project"
      submitLabel="Create"
      mutation={create}
      errorMessage={() => 'The project could not be created. Please try again.'}
      resetOnSuccess
      onClose={onClose}
      onSaved={onCreated}
    />
  )
}
