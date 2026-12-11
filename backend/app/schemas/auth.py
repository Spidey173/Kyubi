"""Pydantic schemas for JWT authentication and current-user profile responses."""

from __future__ import annotations

import uuid

from pydantic import BaseModel, ConfigDict, EmailStr, Field


class RegisterRequest(BaseModel):
    """Payload for registering a new user account."""

    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    full_name: str = Field(min_length=2, max_length=150)
    password: str = Field(min_length=8, max_length=128)


class LoginRequest(BaseModel):
    """Payload for email/password login."""

    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class WorkspaceRoleSummary(BaseModel):
    workspace_id: uuid.UUID
    workspace_name: str
    role: str


class ProjectRoleSummary(BaseModel):
    project_id: uuid.UUID
    project_name: str
    workspace_id: uuid.UUID
    role: str


class AuthUserResponse(BaseModel):
    id: uuid.UUID
    email: str
    full_name: str
    status: str
    workspaces: list[WorkspaceRoleSummary] = Field(default_factory=list)
    projects: list[ProjectRoleSummary] = Field(default_factory=list)


class AuthTokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"  # noqa: S105
    user: AuthUserResponse
