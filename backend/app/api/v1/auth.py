"""Authentication endpoints: register, login, and current user profile."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy.orm import Session

from app.api.deps import ActorIdentity, get_app_settings, get_current_actor, get_db
from app.core.config import Settings
from app.schemas.auth import (
    AuthTokenResponse,
    AuthUserResponse,
    LoginRequest,
    RegisterRequest,
)
from app.services.auth_service import get_current_user_profile, login_user, register_user

router = APIRouter(prefix="/auth", tags=["Authentication"])


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


@router.post("/register", response_model=AuthTokenResponse, status_code=status.HTTP_201_CREATED)
def register(
    payload: RegisterRequest,
    request: Request,
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthTokenResponse:
    """Register a new account and return a JWT access token."""
    return register_user(db, settings, payload, client_ip=_client_ip(request))


@router.post("/login", response_model=AuthTokenResponse, status_code=status.HTTP_200_OK)
def login(
    payload: LoginRequest,
    request: Request,
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> AuthTokenResponse:
    """Authenticate with email and password and return a JWT access token."""
    return login_user(db, settings, payload, client_ip=_client_ip(request))


@router.get("/me", response_model=AuthUserResponse, status_code=status.HTTP_200_OK)
def me(
    actor: ActorIdentity = Depends(get_current_actor),
    db: Session = Depends(get_db),
) -> AuthUserResponse:
    """Return the authenticated user's profile and workspace/project role assignments."""
    return get_current_user_profile(db, actor.user_id)
