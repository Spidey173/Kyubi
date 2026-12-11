"""Authentication service: registration, login, current-user profile, and demo seeding."""

from __future__ import annotations

import logging
import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.cache import auth_profile_cache, clear_auth_profile_cache, invalidate_auth_profile
from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, UnauthorizedError
from app.core.security import create_access_token, hash_password, verify_password
from app.models.enums import ProjectRole, ProjectStatus, UserStatus, WorkspaceRole, WorkspaceStatus
from app.models.project import Project
from app.models.project_membership import ProjectMembership
from app.models.user import User
from app.models.workspace import Workspace
from app.models.workspace_membership import WorkspaceMembership
from app.repositories.user_repository import UserRepository
from app.schemas.auth import (
    AuthTokenResponse,
    AuthUserResponse,
    LoginRequest,
    ProjectRoleSummary,
    RegisterRequest,
    WorkspaceRoleSummary,
)
from app.services.share_rate_limiter import get_auth_rate_limiter

logger = logging.getLogger(__name__)

DEMO_WORKSPACE_SLUG = "demo-analytics"
DEMO_PROJECT_SLUG = "q1-business-analytics"

DEMO_ACCOUNTS: tuple[dict[str, str], ...] = (
    {
        "email": "admin@analytics.dev",
        "full_name": "Admin Owner",
        "password": "Admin@1234",
        "workspace_role": WorkspaceRole.OWNER.value,
        "project_role": ProjectRole.ADMIN.value,
    },
    {
        "email": "editor@analytics.dev",
        "full_name": "Data Editor",
        "password": "Editor@1234",
        "workspace_role": WorkspaceRole.MEMBER.value,
        "project_role": ProjectRole.EDITOR.value,
    },
    {
        "email": "viewer@analytics.dev",
        "full_name": "Business Analyst",
        "password": "Viewer@1234",
        "workspace_role": WorkspaceRole.MEMBER.value,
        "project_role": ProjectRole.VIEWER.value,
    },
)


def build_auth_user_response(db: Session, user: User) -> AuthUserResponse:
    """Build current user profile including their workspace and per-project roles."""
    ws_rows = db.execute(
        select(WorkspaceMembership, Workspace)
        .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
        .where(WorkspaceMembership.user_id == user.id)
        .order_by(Workspace.created_at.asc())
    ).all()

    proj_rows = db.execute(
        select(ProjectMembership, Project)
        .join(Project, Project.id == ProjectMembership.project_id)
        .where(ProjectMembership.user_id == user.id)
        .order_by(Project.created_at.asc())
    ).all()

    return AuthUserResponse(
        id=user.id,
        email=user.email,
        full_name=user.full_name,
        status=user.status.value,
        workspaces=[
            WorkspaceRoleSummary(
                workspace_id=ws.id,
                workspace_name=ws.name,
                role=wm.workspace_role.value,
            )
            for wm, ws in ws_rows
        ],
        projects=[
            ProjectRoleSummary(
                project_id=proj.id,
                project_name=proj.name,
                workspace_id=proj.workspace_id,
                role=pm.role.value,
            )
            for pm, proj in proj_rows
        ],
    )


def register_user(
    db: Session,
    settings: Settings,
    payload: RegisterRequest,
    *,
    client_ip: str = "unknown",
) -> AuthTokenResponse:
    """Register a new user account and return a signed JWT access token."""
    get_auth_rate_limiter().check_and_record(
        f"auth:register:{client_ip}",
        limit_per_minute=settings.AUTH_REGISTER_RATE_LIMIT_PER_MINUTE,
        message="Too many registration attempts; please retry shortly.",
    )
    normalized_email = str(payload.email).strip().lower()
    existing = UserRepository.get_by_email(db, normalized_email)
    if existing is not None:
        raise ConflictError("An account with this email already exists.")

    user = UserRepository.create(
        db,
        email=normalized_email,
        full_name=payload.full_name,
        status=UserStatus.ACTIVE,
        password_hash=hash_password(payload.password),
    )

    # If the demo workspace exists in development, attach newly registered users as MEMBER
    # so an Admin can immediately assign them to projects as Editor or Viewer.
    if settings.APP_ENV == "development":
        demo_ws = db.scalar(select(Workspace).where(Workspace.slug == DEMO_WORKSPACE_SLUG))
        if demo_ws is not None:
            db.add(
                WorkspaceMembership(
                    workspace_id=demo_ws.id,
                    user_id=user.id,
                    workspace_role=WorkspaceRole.MEMBER,
                )
            )

    db.commit()
    db.refresh(user)
    invalidate_auth_profile(user.id)
    logger.info(
        "auth.register.succeeded",
        extra={
            "event": "auth.register.succeeded",
            "user_id": str(user.id),
            "email": user.email,
            "client_ip": client_ip,
        },
    )

    token = create_access_token(
        subject=str(user.id),
        email=user.email,
        secret_key=settings.JWT_SECRET_KEY,
        expires_minutes=settings.JWT_ACCESS_TOKEN_EXPIRE_MINUTES,
    )
    return AuthTokenResponse(
        access_token=token,
        user=build_auth_user_response(db, user),
    )


def login_user(
    db: Session,
    settings: Settings,
    payload: LoginRequest,
    *,
    client_ip: str = "unknown",
) -> AuthTokenResponse:
    """Authenticate an email/password pair and return a signed JWT access token."""
    normalized_email = str(payload.email).strip().lower()
    limiter = get_auth_rate_limiter()
    limiter.check_and_record(
        f"auth:login:ip:{client_ip}",
        limit_per_minute=settings.AUTH_LOGIN_RATE_LIMIT_PER_MINUTE,
        message="Too many login attempts; please retry shortly.",
    )
    limiter.check_and_record(
        f"auth:login:email:{normalized_email}",
        limit_per_minute=settings.AUTH_LOGIN_RATE_LIMIT_PER_MINUTE,
        message="Too many login attempts for this account; please retry shortly.",
    )
    user = UserRepository.get_by_email(db, normalized_email)
    if user is None or not verify_password(payload.password, user.password_hash):
        logger.warning(
            "auth.login.failed",
            extra={
                "event": "auth.login.failed",
                "email": normalized_email,
                "client_ip": client_ip,
                "reason": "invalid_credentials",
            },
        )
        raise UnauthorizedError("Invalid email or password.", code="INVALID_CREDENTIALS")

    if user.status != UserStatus.ACTIVE:
        logger.warning(
            "auth.login.failed",
            extra={
                "event": "auth.login.failed",
                "user_id": str(user.id),
                "email": normalized_email,
                "client_ip": client_ip,
                "reason": "account_inactive",
            },
        )
        raise ForbiddenError("Your user account is inactive or suspended.", code="ACCOUNT_INACTIVE")

    logger.info(
        "auth.login.succeeded",
        extra={
            "event": "auth.login.succeeded",
            "user_id": str(user.id),
            "email": user.email,
            "client_ip": client_ip,
        },
    )
    token = create_access_token(
        subject=str(user.id),
        email=user.email,
        secret_key=settings.JWT_SECRET_KEY,
        expires_minutes=settings.JWT_ACCESS_TOKEN_EXPIRE_MINUTES,
    )
    return AuthTokenResponse(
        access_token=token,
        user=build_auth_user_response(db, user),
    )


def get_current_user_profile(db: Session, user_id: uuid.UUID) -> AuthUserResponse:
    """Return the authenticated user's profile and workspace/project role assignments."""
    cached = auth_profile_cache.get(user_id)
    if cached is not None:
        return cached.model_copy(deep=True)
    user = UserRepository.get_by_id(db, user_id)
    if user is None:
        raise UnauthorizedError("User account no longer exists.", code="INVALID_TOKEN")
    profile = build_auth_user_response(db, user)
    auth_profile_cache.set(user_id, profile.model_copy(deep=True))
    return profile


def ensure_demo_accounts(db: Session) -> None:
    """Idempotently seed Admin, Editor, and Viewer demo users + a sample workspace & project."""
    try:
        demo_emails = [acct["email"] for acct in DEMO_ACCOUNTS]
        existing_users = {
            u.email: u
            for u in db.scalars(select(User).where(User.email.in_(demo_emails))).all()
        }

        users_by_email: dict[str, User] = {}
        needs_user_flush = False
        for acct in DEMO_ACCOUNTS:
            user = existing_users.get(acct["email"])
            if user is None:
                user = User(
                    email=acct["email"].strip().lower(),
                    full_name=acct["full_name"].strip(),
                    status=UserStatus.ACTIVE,
                    password_hash=hash_password(acct["password"]),
                )
                db.add(user)
                needs_user_flush = True
            elif not user.password_hash:
                user.password_hash = hash_password(acct["password"])
                needs_user_flush = True
            users_by_email[acct["email"]] = user

        if needs_user_flush:
            db.flush()

        admin_user = users_by_email["admin@analytics.dev"]
        demo_user_ids = [u.id for u in users_by_email.values()]

        ws = db.scalar(select(Workspace).where(Workspace.slug == DEMO_WORKSPACE_SLUG))
        if ws is None:
            ws = Workspace(
                name="Demo Analytics Workspace",
                slug=DEMO_WORKSPACE_SLUG,
                status=WorkspaceStatus.ACTIVE,
            )
            db.add(ws)
            db.flush()

        existing_wm_user_ids = set(
            db.scalars(
                select(WorkspaceMembership.user_id).where(
                    WorkspaceMembership.workspace_id == ws.id,
                    WorkspaceMembership.user_id.in_(demo_user_ids),
                )
            ).all()
        )
        new_wms = [
            WorkspaceMembership(
                workspace_id=ws.id,
                user_id=users_by_email[acct["email"]].id,
                workspace_role=WorkspaceRole(acct["workspace_role"]),
            )
            for acct in DEMO_ACCOUNTS
            if users_by_email[acct["email"]].id not in existing_wm_user_ids
        ]
        if new_wms:
            db.add_all(new_wms)
            db.flush()

        proj = db.scalar(
            select(Project).where(
                Project.workspace_id == ws.id,
                Project.slug == DEMO_PROJECT_SLUG,
            )
        )
        if proj is None:
            proj = Project(
                workspace_id=ws.id,
                name="Q1 Business Analytics",
                slug=DEMO_PROJECT_SLUG,
                description=(
                    "Upload any CSV to auto-generate schema profiles, "
                    "KPIs, and interactive dashboards."
                ),
                status=ProjectStatus.ACTIVE,
                created_by=admin_user.id,
            )
            db.add(proj)
            db.flush()

        existing_pm_user_ids = set(
            db.scalars(
                select(ProjectMembership.user_id).where(
                    ProjectMembership.workspace_id == ws.id,
                    ProjectMembership.project_id == proj.id,
                    ProjectMembership.user_id.in_(demo_user_ids),
                )
            ).all()
        )
        new_pms = [
            ProjectMembership(
                workspace_id=ws.id,
                project_id=proj.id,
                user_id=users_by_email[acct["email"]].id,
                role=ProjectRole(acct["project_role"]),
            )
            for acct in DEMO_ACCOUNTS
            if users_by_email[acct["email"]].id not in existing_pm_user_ids
        ]
        if new_pms:
            db.add_all(new_pms)

        db.commit()
        clear_auth_profile_cache()
    except Exception:
        db.rollback()
        logger.warning(
            "Skipped demo account seeding (database may not be migrated yet).",
            exc_info=True,
        )
