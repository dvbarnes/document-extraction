"""Content checks for uploaded PDFs. Looks at the bytes, never the filename."""

import io
from enum import StrEnum

from pypdf import PdfReader
from pypdf.errors import PyPdfError


class RejectionCode(StrEnum):
    FILE_MISSING = "file_missing"
    SIZE_MISMATCH = "size_mismatch"
    EMPTY_FILE = "empty_file"
    TOO_LARGE = "file_too_large"
    NOT_A_PDF = "not_a_pdf"
    MALFORMED_PDF = "malformed_pdf"
    ENCRYPTED_PDF = "encrypted_pdf_unsupported"
    INFECTED = "malware_detected"


REJECTION_MESSAGES = {
    RejectionCode.FILE_MISSING: "No file was uploaded for this document.",
    RejectionCode.SIZE_MISMATCH: "The uploaded file size does not match what was declared.",
    RejectionCode.EMPTY_FILE: "The file is empty.",
    RejectionCode.TOO_LARGE: "The file is larger than the allowed size.",
    RejectionCode.NOT_A_PDF: "The file is not a PDF.",
    RejectionCode.MALFORMED_PDF: "The PDF is damaged or cannot be read.",
    RejectionCode.ENCRYPTED_PDF: (
        "Password-protected or encrypted PDFs are not supported. "
        "Remove the protection and upload again."
    ),
    RejectionCode.INFECTED: "The file failed the security scan and was rejected.",
}

PDF_MAGIC = b"%PDF-"
# Readers accept the header anywhere in the first KiB; we require the start so a
# file that is "also something else" (polyglot) is not accepted.


def check_pdf(data: bytes) -> RejectionCode | None:
    """Return why ``data`` is not an acceptable PDF, or None if it is."""
    if not data:
        return RejectionCode.EMPTY_FILE
    if not data.startswith(PDF_MAGIC):
        return RejectionCode.NOT_A_PDF
    try:
        reader = PdfReader(io.BytesIO(data), strict=False)
        if reader.is_encrypted:
            return RejectionCode.ENCRYPTED_PDF
        if len(reader.pages) < 1:
            return RejectionCode.MALFORMED_PDF
    except (PyPdfError, ValueError, KeyError, TypeError, IndexError, RecursionError, OSError):
        return RejectionCode.MALFORMED_PDF
    return None
