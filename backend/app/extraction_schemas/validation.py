"""Server-side validation of an extraction schema's field definitions.

Validation collects every problem with a path such as ``fields[2].display_name``
so the editor can show it next to the field. It runs before anything is written.

Each field is identified by an ``id``: a UUID the server assigns when the field
is first saved. It never changes, so results and reviews line up across
versions. Clients send it back for existing fields and omit it for new ones.

Initial scalar type set (to be agreed with the extraction validator): ``string``,
``integer``, ``decimal``, ``boolean``, ``date``. Repeating tables and line items
are out of scope for the first release.
"""

import uuid
from dataclasses import dataclass
from typing import Any

FORMAT_VERSION = 1
FIELD_TYPES = ("string", "integer", "decimal", "boolean", "date")
MAX_FIELDS = 100
MAX_DISPLAY_NAME = 50
MAX_INSTRUCTIONS = 500


@dataclass(frozen=True)
class FieldError:
    path: str
    code: str
    message: str


def validate_fields(
    fields: list[dict[str, Any]], known_ids: frozenset[str] = frozenset()
) -> list[FieldError]:
    """Check a list of field dicts. Returns every error found; empty means valid.

    ``known_ids`` are the field ids of the version being edited (none for a new
    schema). A field may only carry one of those ids, and at most once.
    """
    errors: list[FieldError] = []
    if len(fields) > MAX_FIELDS:
        errors.append(
            FieldError(
                "fields", "too_many_fields", f"A schema can have at most {MAX_FIELDS} fields."
            )
        )
    seen_ids: set[str] = set()
    for index, field in enumerate(fields):
        base = f"fields[{index}]"
        field_id = field.get("id")
        if field_id is not None:
            if field_id not in known_ids:
                errors.append(
                    FieldError(
                        f"{base}.id",
                        "unknown_field_id",
                        "This field is not in the version being edited.",
                    )
                )
            elif field_id in seen_ids:
                errors.append(
                    FieldError(f"{base}.id", "duplicate_field_id", "This field is listed twice.")
                )
            else:
                seen_ids.add(field_id)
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
    return errors


def field_ids(definition: dict[str, Any]) -> frozenset[str]:
    return frozenset(f["id"] for f in definition["fields"])


def build_definition(fields: list[dict[str, Any]]) -> dict[str, Any]:
    """The stored definition. New fields (no ``id``) get a fresh UUID here."""
    return {
        "format_version": FORMAT_VERSION,
        "fields": [{**field, "id": field.get("id") or str(uuid.uuid4())} for field in fields],
    }
