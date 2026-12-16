import { ApiError, type Project } from './api'
import ProjectFormDialog from './ProjectFormDialog'
import { useUpdateProject } from './queries'

type Props = { project: Project; open: boolean; onClose: () => void; onSaved: () => void }

export default function EditProjectDialog({ project, open, onClose, onSaved }: Props) {
  const update = useUpdateProject(project.id)
  return (
    <ProjectFormDialog
      open={open}
      title="Edit project"
      submitLabel="Save"
      initialName={project.name}
      initialDescription={project.description ?? ''}
      mutation={update}
      errorMessage={(error) =>
        error instanceof ApiError && error.status === 403
          ? 'Only owners and admins can edit this project.'
          : error instanceof ApiError && error.status === 404
            ? 'This project no longer exists.'
            : 'The project could not be saved. Please try again.'
      }
      onClose={onClose}
      onSaved={onSaved}
    />
  )
}
