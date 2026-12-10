"""Shared FastAPI dependencies."""

from __future__ import annotations

import uuid
from collections.abc import Generator

from fastapi import Depends, Request
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.core.exceptions import ForbiddenError, UnauthorizedError
from app.core.identity import resolve_development_actor
from app.core.security import decode_access_token
from app.db.session import get_session_factory
from app.models.enums import UserStatus
from app.repositories.user_repository import UserRepository
from app.services.permission_service import ActorIdentity
from app.storage.base import StorageBackend
from app.storage.factory import get_storage_backend


def get_app_settings(request: Request) -> Settings:
    """Dependency returning application settings attached to app state or global cache."""
    return getattr(request.app.state, "settings", None) or get_settings()


def get_db(request: Request) -> Generator[Session, None, None]:
    """Dependency yielding a scoped database session bound to app state or global factory."""
    session_factory = getattr(request.app.state, "session_factory", None) or get_session_factory()
    db = session_factory()
    try:
        yield db
    finally:
        db.close()


def get_storage(settings: Settings = Depends(get_app_settings)) -> StorageBackend:
    """Dependency returning the configured StorageBackend."""
    return get_storage_backend(settings)


def get_current_actor(
    request: Request,
    settings: Settings = Depends(get_app_settings),
    db: Session = Depends(get_db),
) -> ActorIdentity:
    """Resolve current actor from JWT Bearer token, or dev identity fallback in dev/test."""
    auth_header = request.headers.get("Authorization")
    if auth_header:
        parts = auth_header.strip().split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
            raise UnauthorizedError(
                "Authorization header must use Bearer token format.",
                code="INVALID_TOKEN",
            )
        payload = decode_access_token(parts[1].strip(), secret_key=settings.JWT_SECRET_KEY)
        try:
            user_id = uuid.UUID(str(payload["sub"]))
        except ValueError as exc:
            raise UnauthorizedError("Invalid token subject.", code="INVALID_TOKEN") from exc

        user = UserRepository.get_by_id(db, user_id)
        if user is None:
            raise UnauthorizedError("Authenticated user no longer exists.", code="INVALID_TOKEN")
        if user.status != UserStatus.ACTIVE:
            raise ForbiddenError("User account is inactive or suspended.", code="ACCOUNT_INACTIVE")

        return ActorIdentity(
            user_id=user.id,
            email=user.email,
            full_name=user.full_name,
            status=user.status,
            auth_mode="jwt",
        )

    return resolve_development_actor(db, settings)


__all__ = [
    "ActorIdentity",
    "Session",
    "get_app_settings",
    "get_current_actor",
    "get_db",
    "get_storage",
]
