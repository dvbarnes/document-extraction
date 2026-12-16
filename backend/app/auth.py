"""The current-user dependency used by endpoints that act for a signed-in user.

Authentication (DVB-39) is not built yet. Until it is, this dependency answers
``401`` for every request, so protected endpoints are closed rather than
trusting a client-supplied user ID. DVB-39 replaces the body of
``get_current_user_id``; endpoints and tests only depend on its signature.
Tests use ``app.dependency_overrides`` to sign in as a chosen user.
"""

import uuid

from fastapi import HTTPException, status


def get_current_user_id() -> uuid.UUID:
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail={"code": "unauthenticated", "message": "Authentication required."},
    )
