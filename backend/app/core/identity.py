"""Restricted development-only identity provider.

WARNING: This module exists solely to enable local development and automated testing
while authentication (JWT, login, Argon2 password hashing) is intentionally deferred.
It MUST NEVER be enabled in staging or production and NEVER reads user identity from
client-supplied request headers or payload fields.
"""

from __future__ import annotations

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConfigurationError, ForbiddenError, UnauthorizedError
from app.models.enums import UserStatus
from app.repositories.user_repository import UserRepository
from app.services.permission_service import ActorIdentity


def resolve_development_actor(db: Session, settings: Settings) -> ActorIdentity:
    """Resolve the fixed configured development identity when explicitly permitted.

    In production/staging, or when DEV_IDENTITY_ENABLED is False, access is rejected.
    """
    if settings.APP_ENV not in ("development", "test"):
        if settings.DEV_IDENTITY_ENABLED:
            raise ConfigurationError(
                "Development identity mode is strictly prohibited outside development/test."
            )
        raise UnauthorizedError(
            "Authentication is required. Development identity access is unavailable in this "
            "environment.",
            code="AUTHENTICATION_REQUIRED",
        )

    if not settings.DEV_IDENTITY_ENABLED:
        raise UnauthorizedError(
            "Authentication is required. Development identity mode is disabled.",
            code="AUTHENTICATION_REQUIRED",
        )

    user = UserRepository.get_by_email(db, settings.DEV_IDENTITY_EMAIL)
    if user is None:
        try:
            user = UserRepository.create(
                db,
                email=settings.DEV_IDENTITY_EMAIL,
                full_name=settings.DEV_IDENTITY_FULL_NAME,
                status=UserStatus.ACTIVE,
            )
            db.commit()
            db.refresh(user)
        except IntegrityError:
            db.rollback()
            user = UserRepository.get_by_email(db, settings.DEV_IDENTITY_EMAIL)
            if user is None:
                raise

    if user.status != UserStatus.ACTIVE:
        raise ForbiddenError("Configured development identity is inactive or suspended.")

    return ActorIdentity(
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        status=user.status,
        auth_mode="development_fixed",
    )
