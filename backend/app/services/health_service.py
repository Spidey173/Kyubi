"""Health, readiness, and system metadata diagnostics service."""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.logging import scrub_sensitive_text
from app.db.session import check_database_connection
from app.schemas.system import (
    ApiHealthResponse,
    ApplicationHealth,
    DependencyHealth,
    HealthResponse,
    PhaseDescriptor,
    ReadinessResponse,
    SystemInfoResponse,
)
from app.storage.base import StorageBackend

logger = logging.getLogger(__name__)


def _probe_database(db: Session) -> DependencyHealth:
    """Probe database connectivity without exposing credentials."""
    try:
        db_latency_ms = check_database_connection(db)
        return DependencyHealth(
            status="healthy",
            latency_ms=db_latency_ms,
            detail="Database connection verified.",
        )
    except (SQLAlchemyError, Exception) as exc:
        logger.error("Database readiness check failed: %s", scrub_sensitive_text(str(exc)))
        return DependencyHealth(
            status="unhealthy",
            detail="Database connection probe failed.",
        )


def _probe_storage(storage: StorageBackend) -> DependencyHealth:
    """Probe storage backend health."""
    try:
        storage_status = storage.healthcheck()
        return DependencyHealth(
            status="healthy" if storage_status.healthy else "unhealthy",
            detail=storage_status.detail,
            metadata={"backend": storage_status.backend},
        )
    except Exception as exc:
        logger.error("Storage readiness check failed: %s", scrub_sensitive_text(str(exc)))
        return DependencyHealth(
            status="unhealthy",
            detail="Storage health probe failed.",
        )


def get_liveness_status(settings: Settings) -> HealthResponse:
    """Return service liveness metadata without hitting external dependencies."""
    return HealthResponse(
        status="ok",
        service=settings.APP_NAME,
        version=settings.APP_VERSION,
        environment=settings.APP_ENV,
        timestamp=datetime.now(UTC),
    )


def get_readiness_status(
    settings: Settings,
    db: Session,
    storage: StorageBackend,
) -> tuple[ReadinessResponse, bool]:
    """Check database and storage readiness, returning (response, is_ready)."""
    database_health = _probe_database(db)
    storage_health = _probe_storage(storage)
    all_healthy = database_health.status == "healthy" and storage_health.status == "healthy"

    response = ReadinessResponse(
        status="ready" if all_healthy else "degraded",
        service=settings.APP_NAME,
        version=settings.APP_VERSION,
        environment=settings.APP_ENV,
        timestamp=datetime.now(UTC),
        checks={
            "database": database_health,
            "storage": storage_health,
        },
    )
    return response, all_healthy


def get_api_health_status(
    settings: Settings,
    db: Session,
    storage: StorageBackend,
) -> ApiHealthResponse:
    """Return /api/v1/health payload reporting application and database health separately."""
    database_health = _probe_database(db)
    storage_health = _probe_storage(storage)
    all_healthy = database_health.status == "healthy" and storage_health.status == "healthy"
    return ApiHealthResponse(
        status="ok" if all_healthy else "degraded",
        timestamp=datetime.now(UTC),
        application=ApplicationHealth(
            status="healthy",
            service=settings.APP_NAME,
            version=settings.APP_VERSION,
            environment=settings.APP_ENV,
        ),
        database=database_health,
        storage=storage_health,
    )


def get_system_info(settings: Settings) -> SystemInfoResponse:
    """Return non-sensitive architectural and phase status information."""
    return SystemInfoResponse(
        service=settings.APP_NAME,
        version=settings.APP_VERSION,
        environment=settings.APP_ENV,
        api_prefix=settings.API_V1_PREFIX,
        storage_backend=settings.STORAGE_BACKEND,
        active_phase=10,
        hierarchy=[
            "Platform",
            "Company / Workspace",
            "Users & Projects",
            "Project Members (ADMIN | EDITOR | VIEWER)",
            "Datasets & Dataset Versions",
            "Data Quality Reports",
            "Dashboards & Charts",
            "Exports",
        ],
        capabilities=[
            "health_liveness_and_readiness",
            "structured_logging_and_request_correlation",
            "centralized_error_handling",
            "alembic_database_migrations",
            "streaming_storage_abstraction",
            "multi_tenant_workspaces_and_memberships",
            "workspace_scoped_projects_and_rbac",
            "centralized_permission_policy_engine",
            "universal_csv_format_detection_and_type_inference",
            "streaming_csv_ingestion_and_parquet_conversion",
            "duckdb_dataset_profiling_and_quality_validation",
            "non_destructive_cleaning_preview_and_apply",
            "universal_automatic_analytics_and_intelligence",
            "validated_filter_and_grouped_aggregation_engine",
            "automatic_dashboard_generation_and_recommendations",
            "dashboard_revisions_publication_and_widget_data",
            "advanced_dashboard_and_widget_customization",
            "responsive_breakpoint_layouts_and_theme_presets",
            "schema_aware_dashboard_builder_metadata",
            "multi_dataset_filter_mappings_and_widget_interactions",
            "explicit_dataset_version_promotion_and_rollback",
            "version_comparison_lineage_and_dependency_awareness",
            "dataset_archival_restoration_and_lifecycle_audit",
            "csv_xlsx_and_paginated_pdf_exports",
            "analytical_report_and_dashboard_snapshot_exports",
            "revocable_revision_pinned_dashboard_sharing",
            "export_job_tracking_retention_and_audit_logs",
            "request_body_limits_log_redaction_and_cache_isolation",
            "bounded_rate_limiting_and_hardened_lifecycle_guards",
        ],
        roadmap=[
            PhaseDescriptor(
                phase=1, name="Project Foundation and Architecture", status="completed"
            ),
            PhaseDescriptor(
                phase=2,
                name="Workspace, Project and Membership Management Backend",
                status="completed",
            ),
            PhaseDescriptor(
                phase=3, name="Universal CSV Upload and Processing Engine", status="completed"
            ),
            PhaseDescriptor(
                phase=4, name="Data Profiling, Validation and Cleaning", status="completed"
            ),
            PhaseDescriptor(
                phase=5, name="Automatic Analytics and Intelligence Engine", status="completed"
            ),
            PhaseDescriptor(phase=6, name="Automatic Dashboard Generation", status="completed"),
            PhaseDescriptor(
                phase=7,
                name="Advanced Dashboard Configuration and Customization",
                status="completed",
            ),
            PhaseDescriptor(
                phase=8,
                name="Advanced Dataset Management and Versioning",
                status="completed",
            ),
            PhaseDescriptor(phase=9, name="Reports, Export and Sharing", status="completed"),
            PhaseDescriptor(
                phase=10,
                name="Backend Integration, Security, Reliability and Performance Hardening",
                status="completed",
            ),
            PhaseDescriptor(
                phase=11,
                name="Authentication and Multi-Tenant Security Integration",
                status="planned",
            ),
            PhaseDescriptor(
                phase=12, name="Security, Performance and Production Readiness", status="planned"
            ),
        ],
    )
