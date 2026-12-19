import type { SchemaDraft } from './api'

export type FormErrors = Record<string, string>

export const MAX_FIELDS = 100
export const MAX_DISPLAY_NAME = 50
export const MAX_INSTRUCTIONS = 500

/**
 * Client-side mirror of the server's rules, so most mistakes are caught before
 * a request. The server stays the authority. Errors are keyed like the server's
 * paths, e.g. `fields[2].display_name`.
 */
export function validateDraft(draft: SchemaDraft): FormErrors {
  const errors: FormErrors = {}
  if (!draft.name.trim()) errors.name = 'Enter a name.'
  if (draft.fields.length > MAX_FIELDS) errors.fields = `A schema can have at most ${MAX_FIELDS} fields.`
  draft.fields.forEach((field, i) => {
    const at = (name: string) => `fields[${i}].${name}`
    if (!field.display_name.trim()) errors[at('display_name')] = 'Enter a display name.'
    else if (field.display_name.length > MAX_DISPLAY_NAME) {
      errors[at('display_name')] = `At most ${MAX_DISPLAY_NAME} characters.`
    }
    if (field.instructions.length > MAX_INSTRUCTIONS) {
      errors[at('instructions')] = `At most ${MAX_INSTRUCTIONS} characters.`
    }
  })
  return errors
}

/** Turn the server's field errors into the same shape as `validateDraft`. */
export function fromServerErrors(errors: { path: string; message: string }[]): FormErrors {
  const result: FormErrors = {}
  for (const error of errors) {
    result[error.path] = result[error.path] ? `${result[error.path]} ${error.message}` : error.message
  }
  return result
}
