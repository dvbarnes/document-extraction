import type { SchemaDraft } from './api'

export type FormErrors = Record<string, string>

export const MAX_NAME = 50
export const MAX_FIELDS = 100
export const MAX_DISPLAY_NAME = 50
export const MAX_INSTRUCTIONS = 500
/** Upper bound for a string field's own maximum length. */
export const MAX_TEXT_LIMIT = 10_000

/**
 * Client-side mirror of the server's rules, so most mistakes are caught before
 * a request. The server stays the authority. Errors are keyed like the server's
 * paths, e.g. `fields[2].display_name`.
 */
export function validateDraft(draft: SchemaDraft): FormErrors {
  const errors: FormErrors = {}
  if (!draft.name.trim()) errors.name = 'Enter a name.'
  else if (draft.name.length > MAX_NAME) errors.name = `At most ${MAX_NAME} characters.`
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
    if (field.max_length !== null) {
      if (field.type !== 'string') errors[at('max_length')] = 'Only string fields can have a maximum length.'
      else if (!Number.isInteger(field.max_length) || field.max_length < 1 || field.max_length > MAX_TEXT_LIMIT) {
        errors[at('max_length')] = `Enter a whole number from 1 to ${MAX_TEXT_LIMIT.toLocaleString('en-US')}.`
      }
    }
  })
  return errors
}
