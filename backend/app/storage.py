"""Private S3-compatible object storage.

The bucket is never public: browsers upload with a short-lived presigned URL
that is bound to one server-generated key, one content type and one exact size.
Downloads go through the API (which checks authorization) or a presigned URL it
hands out. Object keys are generated here, never taken from the client.
"""

import uuid
from typing import Any, Protocol

import boto3
from botocore.client import Config
from botocore.exceptions import BotoCoreError, ClientError

from app.config import Settings


class StorageError(Exception):
    """Object storage failed or the object is missing. Safe to retry later."""


class ObjectNotFoundError(StorageError):
    pass


class ObjectStorage(Protocol):
    def presign_upload(
        self, key: str, *, size_bytes: int, content_type: str, expires_in: int
    ) -> str: ...

    def presign_download(self, key: str, *, filename: str, expires_in: int) -> str: ...

    def size(self, key: str) -> int:
        """Size of a stored object. Raises ObjectNotFoundError when missing."""
        ...

    def read(self, key: str, *, max_bytes: int) -> bytes:
        """The object's bytes. Reads at most ``max_bytes + 1`` so callers can detect overflow."""
        ...

    def delete(self, key: str) -> None:
        """Remove an object. Missing objects are not an error."""
        ...


def object_key(workspace_id: uuid.UUID, document_id: uuid.UUID, version_id: uuid.UUID) -> str:
    """Server-controlled key. No part of it comes from the uploaded filename."""
    return f"workspaces/{workspace_id}/documents/{document_id}/{version_id}.pdf"


class S3Storage:
    def __init__(self, settings: Settings) -> None:
        self._bucket = settings.s3_bucket
        self._client: Any = boto3.client(
            "s3",
            endpoint_url=str(settings.s3_endpoint_url) if settings.s3_endpoint_url else None,
            region_name=settings.s3_region,
            aws_access_key_id=settings.s3_access_key_id.get_secret_value(),
            aws_secret_access_key=settings.s3_secret_access_key.get_secret_value(),
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                connect_timeout=5,
                read_timeout=30,
                retries={"max_attempts": 2},
            ),
        )

    def presign_upload(
        self, key: str, *, size_bytes: int, content_type: str, expires_in: int
    ) -> str:
        try:
            return str(
                self._client.generate_presigned_url(
                    "put_object",
                    Params={
                        "Bucket": self._bucket,
                        "Key": key,
                        "ContentType": content_type,
                        "ContentLength": size_bytes,
                    },
                    ExpiresIn=expires_in,
                )
            )
        except (BotoCoreError, ClientError) as error:
            raise StorageError("could not presign upload") from error

    def presign_download(self, key: str, *, filename: str, expires_in: int) -> str:
        safe = "".join(c for c in filename if c.isalnum() or c in " ._-")[:200] or "document.pdf"
        try:
            return str(
                self._client.generate_presigned_url(
                    "get_object",
                    Params={
                        "Bucket": self._bucket,
                        "Key": key,
                        "ResponseContentType": "application/pdf",
                        "ResponseContentDisposition": f'attachment; filename="{safe}"',
                    },
                    ExpiresIn=expires_in,
                )
            )
        except (BotoCoreError, ClientError) as error:
            raise StorageError("could not presign download") from error

    def size(self, key: str) -> int:
        try:
            head = self._client.head_object(Bucket=self._bucket, Key=key)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
                raise ObjectNotFoundError(key) from error
            raise StorageError("could not read object metadata") from error
        except BotoCoreError as error:
            raise StorageError("could not read object metadata") from error
        return int(head["ContentLength"])

    def read(self, key: str, *, max_bytes: int) -> bytes:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
            data: bytes = response["Body"].read(max_bytes + 1)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
                raise ObjectNotFoundError(key) from error
            raise StorageError("could not read object") from error
        except BotoCoreError as error:
            raise StorageError("could not read object") from error
        return data

    def delete(self, key: str) -> None:
        try:
            self._client.delete_object(Bucket=self._bucket, Key=key)
        except (BotoCoreError, ClientError) as error:
            raise StorageError("could not delete object") from error
