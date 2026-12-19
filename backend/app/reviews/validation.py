"""Server-side validation of reviewed values against a schema version's fields.

This is the only place that decides whether a value is valid for a field type;
the frontend shows what it returns and applies nothing but the text limit.

Value shapes (JSON): ``string`` text, ``integer`` a whole number, ``decimal`` a
number or a numeric string, ``boolean`` true/false, ``date`` an ISO ``YYYY-MM-DD``
string. ``null`` (and, for strings, blank text) means "no value".
"""

import re
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

_DECIMAL = re.compile(r"^-?\d+(\.\d+)?$")


@dataclass(frozen=True)
class ValueIssue:
    code: str
    message: str


def is_missing(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def check_length(field: dict[str, Any], value: Any) -> ValueIssue | None:
    """The text limit. Enforced on every save, as for other text inputs."""
    max_length = field.get("max_length")
    if max_length is not None and isinstance(value, str) and len(value) > max_length:
        return ValueIssue("too_long", f"At most {max_length} characters.")
    return None


def check_type(field: dict[str, Any], value: Any) -> ValueIssue | None:
    """Whether a present value has the field's type. Missing values pass."""
    if is_missing(value):
        return None
    kind = field["type"]
    if kind == "string":
        if not isinstance(value, str):
            return ValueIssue("invalid_type", "Enter text.")
    elif kind == "integer":
        if isinstance(value, bool) or not (
            isinstance(value, int)
            or (isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()))
        ):
            return ValueIssue("invalid_type", "Enter a whole number.")
    elif kind == "decimal":
        if isinstance(value, bool):
            return ValueIssue("invalid_type", "Enter a number.")
        if isinstance(value, str):
            if not _DECIMAL.match(value.strip()):
                return ValueIssue("invalid_type", "Enter a number, such as 12.50.")
        elif isinstance(value, int):
            pass
        elif isinstance(value, float):
            try:
                if not Decimal(str(value)).is_finite():
                    raise InvalidOperation
            except InvalidOperation:
                return ValueIssue("invalid_type", "Enter a number.")
        else:
            return ValueIssue("invalid_type", "Enter a number.")
    elif kind == "boolean":
        if not isinstance(value, bool):
            return ValueIssue("invalid_type", "Choose yes or no.")
    elif kind == "date":
        try:
            if not isinstance(value, str):
                raise ValueError
            date.fromisoformat(value)
        except ValueError:
            return ValueIssue("invalid_type", "Enter a date as YYYY-MM-DD.")
    return None


def check_value(field: dict[str, Any], value: Any) -> ValueIssue | None:
    """Type and length problems of a value (what the UI shows as a red error)."""
    return check_type(field, value) or check_length(field, value)


def check_approvable(field: dict[str, Any], value: Any) -> ValueIssue | None:
    """Like ``check_value`` plus the required rule, which only blocks approval."""
    if field.get("required") and is_missing(value):
        return ValueIssue("required", "This field is required.")
    return check_value(field, value)


def normalize_evidence(raw: Any) -> dict[str, Any] | None:
    """The documented evidence shape, or ``None`` when nothing usable is stored.

    A ``bbox`` is kept only when it is a complete rectangle inside the page, so a
    malformed one can never produce an invented highlight; the page and quote
    are still shown.
    """
    if not isinstance(raw, dict):
        return None

    def number(value: Any) -> float | None:
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        return float(value)

    page = raw.get("page")
    page = page if isinstance(page, int) and not isinstance(page, bool) and page >= 1 else None
    quote = raw.get("quote") if isinstance(raw.get("quote"), str) else None
    source = raw.get("source") if raw.get("source") in ("native", "ocr") else None
    width, height = number(raw.get("page_width")), number(raw.get("page_height"))
    bbox = None
    box = raw.get("bbox")
    if isinstance(box, dict) and width and height and width > 0 and height > 0:
        x, y, w, h = (number(box.get(k)) for k in ("x", "y", "width", "height"))
        if (
            x is not None
            and y is not None
            and w is not None
            and h is not None
            and w > 0
            and h > 0
            and x >= 0
            and y >= 0
            and x + w <= width + 0.5
            and y + h <= height + 0.5
        ):
            bbox = {"x": x, "y": y, "width": w, "height": h}
    if page is None and quote is None:
        return None
    return {
        "page": page,
        "quote": quote,
        "source": source,
        "bbox": bbox if page is not None else None,
        "page_width": width if bbox else None,
        "page_height": height if bbox else None,
    }
