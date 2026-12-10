"""Health, readiness, and platform foundation metadata schemas."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel


class HealthResponse(BaseModel):
    """Liveness response schema."""

    status: Literal["ok"]
    service: str
    version: str
    environment: str
    timestamp: datetime


class ApplicationHealth(BaseModel):
    """Application runtime health details."""

    status: Literal["healthy"]
    service: str
    version: str
    environment: str


class DependencyHealth(BaseModel):
    """Status of an individual infrastructure dependency."""

    status: Literal["healthy", "unhealthy"]
    latency_ms: float | None = None
    detail: str | None = None
    metadata: dict[str, Any] | None = None


class ApiHealthResponse(BaseModel):
    """Versioned /api/v1/health response reporting application and database separately."""

    status: Literal["ok", "degraded"]
    timestamp: datetime
    application: ApplicationHealth
    database: DependencyHealth
    storage: DependencyHealth


class ReadinessResponse(BaseModel):
    """Readiness response aggregating backing dependency checks."""

    status: Literal["ready", "degraded"]
    service: str
    version: str
    environment: str
    timestamp: datetime
    checks: dict[str, DependencyHealth]


class PhaseDescriptor(BaseModel):
    """Describes an implementation phase and its current status."""

    phase: int
    name: str
    status: Literal["completed", "in_progress", "planned"]


class SystemInfoResponse(BaseModel):
    """Non-sensitive platform foundation architecture metadata."""

    service: str
    version: str
    environment: str
    api_prefix: str
    storage_backend: str
    active_phase: int
    hierarchy: list[str]
    capabilities: list[str]
    roadmap: list[PhaseDescriptor]
