"""Health and readiness probe endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.api.deps import get_app_settings, get_db, get_storage
from app.core.config import Settings
from app.schemas.system import ApiHealthResponse, HealthResponse, ReadinessResponse
from app.services.health_service import (
    get_api_health_status,
    get_liveness_status,
    get_readiness_status,
)
from app.storage.base import StorageBackend

router = APIRouter(tags=["Health"])
v1_health_router = APIRouter(tags=["Health"])


@router.get(
    "/health",
    response_model=HealthResponse,
    summary="Service liveness probe",
    description="Returns basic service liveness metadata without querying external dependencies.",
)
def liveness_probe(
    settings: Settings = Depends(get_app_settings),
) -> HealthResponse:
    """Check whether the API process is alive."""
    return get_liveness_status(settings)


@router.get(
    "/health/ready",
    response_model=ReadinessResponse,
    responses={
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "model": ReadinessResponse,
            "description": "One or more backing dependencies are unavailable.",
        }
    },
    summary="Service readiness probe",
    description="Verifies PostgreSQL connectivity and storage backend read/write health.",
)
def readiness_probe(
    settings: Settings = Depends(get_app_settings),
    db: Session = Depends(get_db),
    storage: StorageBackend = Depends(get_storage),
) -> ReadinessResponse | JSONResponse:
    """Check whether the API is ready to serve requests."""
    payload, is_ready = get_readiness_status(settings, db, storage)
    if is_ready:
        return payload
    return JSONResponse(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        content=payload.model_dump(mode="json"),
    )


@v1_health_router.get(
    "/health",
    response_model=ApiHealthResponse,
    summary="Versioned application and database health check",
    description="Reports application health, database connectivity, and storage health separately.",
)
def api_v1_health(
    settings: Settings = Depends(get_app_settings),
    db: Session = Depends(get_db),
    storage: StorageBackend = Depends(get_storage),
) -> ApiHealthResponse:
    """Return application and backing dependency health separately."""
    return get_api_health_status(settings, db, storage)
