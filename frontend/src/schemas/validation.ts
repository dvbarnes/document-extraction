import type { SchemaDraft, SchemaField } from './api'

export type FormErrors = Record<string, string>

const KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
const INTEGER = /^-?\d+$/
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
export const MAX_FIELDS = 100
export const MAX_ALLOWED_VALUES = 100

function canonical(type: string, value: string): string | null {
  if (type === 'string') return value ? value : null
  if (type === 'integer') return INTEGER.test(value) ? String(BigInt(value)) : null
  return DECIMAL.test(value) ? String(Number(value)) : null
}

/**
 * Client-side mirror of the server's rules, so most mistakes are caught before
 * a request. The server stays the authority. Errors are keyed like the server's
 * paths, e.g. `fields[2].key`; `allowed_values[n]` errors collapse onto
 * `fields[i].allowed_values`.
 */
export function validateDraft(draft: SchemaDraft): FormErrors {
  const errors: FormErrors = {}
  if (!draft.name.trim()) errors.name = 'Enter a name.'
  if (draft.fields.length > MAX_FIELDS) errors.fields = `A schema can have at most ${MAX_FIELDS} fields.`
  const seen = new Map<string, number>()
  draft.fields.forEach((field, i) => {
    const at = (name: string) => `fields[${i}].${name}`
    if (!KEY_PATTERN.test(field.key)) {
      errors[at('key')] =
        'Use 1-64 characters: a lowercase letter, then lowercase letters, digits or underscores.'
    } else if (seen.has(field.key)) {
      errors[at('key')] = `The key '${field.key}' is already used by field ${(seen.get(field.key) ?? 0) + 1}.`
    } else {
      seen.set(field.key, i)
    }
    if (!field.display_name.trim()) errors[at('display_name')] = 'Enter a display name.'
    errors[at('allowed_values')] ??= allowedValuesError(field) ?? ''
    if (!errors[at('allowed_values')]) delete errors[at('allowed_values')]
  })
  return errors
}

function allowedValuesError(field: SchemaField): string | null {
  if (field.allowed_values.length === 0) return null
  if (field.type === 'boolean' || field.type === 'date') {
    return `Allowed values are not supported for ${field.type} fields.`
  }
  if (field.allowed_values.length > MAX_ALLOWED_VALUES) {
    return `At most ${MAX_ALLOWED_VALUES} allowed values.`
  }
  const seen = new Set<string>()
  for (const value of field.allowed_values) {
    const c = canonical(field.type, value)
    if (c === null) return `'${value}' is not a valid ${field.type} value.`
    if (seen.has(c)) return `'${value}' is listed twice.`
    seen.add(c)
  }
  return null
}

/** Turn the server's field errors into the same shape as `validateDraft`. */
export function fromServerErrors(errors: { path: string; message: string }[]): FormErrors {
  const result: FormErrors = {}
  for (const error of errors) {
    const path = error.path.replace(/\.allowed_values\[\d+\]$/, '.allowed_values')
    result[path] = result[path] ? `${result[path]} ${error.message}` : error.message
  }
  return result
}
