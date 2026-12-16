"""Server-side validation of an extraction schema's field definitions.

Validation collects every problem with a path such as ``fields[2].allowed_values[1]``
so the editor can show it next to the field. It runs before anything is written.

Initial scalar type set (to be agreed with the extraction validator): ``string``,
``integer``, ``decimal``, ``boolean``, ``date``. Repeating tables and line items
are out of scope for the first release.
"""

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

FORMAT_VERSION = 1
FIELD_TYPES = ("string", "integer", "decimal", "boolean", "date")
ALLOWED_VALUE_TYPES = ("string", "integer", "decimal")
KEY_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
MAX_FIELDS = 100
MAX_ALLOWED_VALUES = 100
MAX_DISPLAY_NAME = 200
MAX_INSTRUCTIONS = 2000
MAX_ALLOWED_VALUE_LENGTH = 200
_INTEGER = re.compile(r"^-?\d+$")


@dataclass(frozen=True)
class FieldError:
    path: str
    code: str
    message: str


def _canonical(field_type: str, value: str) -> str | None:
    """The value in a comparable form, or None if it is not a valid ``field_type``."""
    if field_type == "string":
        return value if value else None
    if field_type == "integer":
        return str(int(value)) if _INTEGER.match(value) else None
    try:
        number = Decimal(value)
    except InvalidOperation:
        return None
    if not number.is_finite():
        return None
    return str(number.normalize())


def validate_fields(fields: list[dict[str, Any]]) -> list[FieldError]:
    """Check a list of field dicts. Returns every error found; empty means valid."""
    errors: list[FieldError] = []
    if len(fields) > MAX_FIELDS:
        errors.append(
            FieldError(
                "fields", "too_many_fields", f"A schema can have at most {MAX_FIELDS} fields."
            )
        )
    seen_keys: dict[str, int] = {}
    for index, field in enumerate(fields):
        base = f"fields[{index}]"
        key = field["key"]
        if not KEY_PATTERN.match(key):
            errors.append(
                FieldError(
                    f"{base}.key",
                    "invalid_key",
                    "Use 1-64 characters: a lowercase letter, then lowercase letters, "
                    "digits or underscores.",
                )
            )
        elif key in seen_keys:
            errors.append(
                FieldError(
                    f"{base}.key",
                    "duplicate_key",
                    f"The key '{key}' is already used by field {seen_keys[key] + 1}.",
                )
            )
        else:
            seen_keys[key] = index
        if not field["display_name"].strip():
            errors.append(FieldError(f"{base}.display_name", "required", "Enter a display name."))
        elif len(field["display_name"]) > MAX_DISPLAY_NAME:
            errors.append(
                FieldError(
                    f"{base}.display_name",
                    "too_long",
                    f"At most {MAX_DISPLAY_NAME} characters.",
                )
            )
        if len(field["instructions"]) > MAX_INSTRUCTIONS:
            errors.append(
                FieldError(
                    f"{base}.instructions", "too_long", f"At most {MAX_INSTRUCTIONS} characters."
                )
            )
        field_type = field["type"]
        if field_type not in FIELD_TYPES:
            errors.append(
                FieldError(
                    f"{base}.type",
                    "invalid_type",
                    f"Type must be one of: {', '.join(FIELD_TYPES)}.",
                )
            )
            continue
        allowed = field["allowed_values"]
        if not allowed:
            continue
        if field_type not in ALLOWED_VALUE_TYPES:
            errors.append(
                FieldError(
                    f"{base}.allowed_values",
                    "allowed_values_not_supported",
                    f"Allowed values are not supported for {field_type} fields.",
                )
            )
            continue
        if len(allowed) > MAX_ALLOWED_VALUES:
            errors.append(
                FieldError(
                    f"{base}.allowed_values",
                    "too_many_allowed_values",
                    f"At most {MAX_ALLOWED_VALUES} allowed values.",
                )
            )
        seen_values: set[str] = set()
        for value_index, value in enumerate(allowed):
            path = f"{base}.allowed_values[{value_index}]"
            canonical = _canonical(field_type, value)
            if canonical is None or len(value) > MAX_ALLOWED_VALUE_LENGTH:
                errors.append(
                    FieldError(
                        path,
                        "invalid_allowed_value",
                        f"'{value}' is not a valid {field_type} value.",
                    )
                )
            elif canonical in seen_values:
                errors.append(
                    FieldError(path, "invalid_allowed_value", f"'{value}' is listed twice.")
                )
            else:
                seen_values.add(canonical)
    return errors


def build_definition(fields: list[dict[str, Any]]) -> dict[str, Any]:
    return {"format_version": FORMAT_VERSION, "fields": fields}
