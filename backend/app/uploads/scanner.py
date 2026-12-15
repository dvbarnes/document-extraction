"""Malware scanning.

The scanner is ClamAV (``clamd``), spoken to over TCP with the ``INSTREAM``
protocol: no extra Python dependency and the file never touches the API host's
disk. Scanning ``disabled`` exists for local development and is refused in
production by the settings validator.

A scanner that cannot be reached is *not* a clean result: ``scan`` raises
``ScannerUnavailableError`` and the upload stays pending so completion can be
retried.
"""

import socket
import struct
from dataclasses import dataclass
from typing import Protocol

from app.config import ScannerBackend, Settings

CHUNK_SIZE = 64 * 1024


class ScannerUnavailableError(Exception):
    """The scanner could not give an answer. Retry later; do not treat as clean."""


@dataclass(frozen=True)
class ScanResult:
    clean: bool
    # Signature name when infected. Logged, never shown to the user.
    signature: str | None = None


class Scanner(Protocol):
    def scan(self, data: bytes) -> ScanResult: ...


class ClamAVScanner:
    def __init__(self, host: str, port: int, timeout: float) -> None:
        self._host = host
        self._port = port
        self._timeout = timeout

    def scan(self, data: bytes) -> ScanResult:
        try:
            with socket.create_connection((self._host, self._port), timeout=self._timeout) as s:
                s.settimeout(self._timeout)
                s.sendall(b"zINSTREAM\0")
                for start in range(0, len(data), CHUNK_SIZE):
                    chunk = data[start : start + CHUNK_SIZE]
                    s.sendall(struct.pack("!I", len(chunk)) + chunk)
                s.sendall(struct.pack("!I", 0))
                reply = b""
                while not reply.endswith(b"\0") and len(reply) < 4096:
                    part = s.recv(1024)
                    if not part:
                        break
                    reply += part
        except OSError as error:
            raise ScannerUnavailableError("scanner unreachable") from error
        return parse_clamd_reply(reply)


def parse_clamd_reply(reply: bytes) -> ScanResult:
    text = reply.rstrip(b"\0\n").decode("ascii", errors="replace")
    if text.endswith("OK"):
        return ScanResult(clean=True)
    if text.endswith("FOUND"):
        signature = text.removeprefix("stream:").removesuffix("FOUND").strip()
        return ScanResult(clean=False, signature=signature)
    # "... ERROR" (for example size limit exceeded) or an empty reply.
    raise ScannerUnavailableError("scanner returned an error")


class DisabledScanner:
    def scan(self, data: bytes) -> ScanResult:
        return ScanResult(clean=True)


def build_scanner(settings: Settings) -> Scanner:
    if settings.scanner_backend == ScannerBackend.DISABLED:
        return DisabledScanner()
    return ClamAVScanner(settings.clamd_host, settings.clamd_port, settings.clamd_timeout_seconds)
