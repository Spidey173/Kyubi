"""Orchestration for bounded dataset exports, dashboard exports, job queue & safety."""

from __future__ import annotations

import logging
import uuid

from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.exceptions import (
    NotFoundError,
)
from app.models.dashboard import Dashboard
from app.models.enums import (
    ExportFormat,
    ExportJobStatus,
)
from app.repositories.dashboard_repository import DashboardRepository
from app.repositories.export_repository import ExportRepository
from app.services.exports.execution import _ExportExecutionMixin
from app.services.exports.management import _ExportManagementMixin
from app.services.exports.render_data import (
    _assert_source_checksums,
    _build_dashboard_render_data,
    _format_row_cap,
    _tabularize_chart_data,
)
from app.services.exports.requests import _ExportRequestsMixin
from app.services.permission_service import ActorIdentity, ProjectAccessContext, ProjectPermission
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend

logger = logging.getLogger(__name__)

_CONTENT_TYPES: dict[ExportFormat, str] = {
    ExportFormat.CSV: "text/csv; charset=utf-8",
    ExportFormat.XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ExportFormat.PDF: "application/pdf",
}





class ExportService(
    _ExportRequestsMixin,
    _ExportExecutionMixin,
    _ExportManagementMixin,
):
    """Dataset and dashboard export orchestration, rendering, and lifecycle service."""


def resolve_dashboard_for_export(
    db: Session,
    actor: ActorIdentity,
    dashboard_id: uuid.UUID,
) -> tuple[Dashboard, ProjectAccessContext]:
    dashboard = DashboardRepository.get_dashboard_by_id(db, dashboard_id, include_widgets=True)
    if dashboard is None:
        raise NotFoundError("Dashboard not found.")
    ctx = resolve_project_access(
        db,
        actor,
        dashboard.project_id,
        expected_workspace_id=dashboard.workspace_id,
        permission=ProjectPermission.EXPORT_REPORT,
    )
    resolve_project_access(
        db,
        actor,
        dashboard.project_id,
        expected_workspace_id=dashboard.workspace_id,
        permission=ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
    )
    return dashboard, ctx

def execute_export_job_background(
    session_factory: sessionmaker[Session],
    storage: StorageBackend,
    settings: Settings,
    job_id: uuid.UUID,
    actor: ActorIdentity,
) -> None:
    """Execute a queued export job cleanly inside an isolated background session."""
    db = session_factory()
    try:
        job = ExportRepository.get_job_by_id(db, job_id)
        if job is None or job.status == ExportJobStatus.CANCELLED:
            return
        ExportService.execute_export_job(db, actor, settings, storage, job)
    except Exception:
        if db.in_transaction():
            db.rollback()
        logger.debug("Background export job %s exited with error status persisted", job_id)
    finally:
        if db.in_transaction():
            db.rollback()
        db.close()


__all__ = [
    "ExportService",
    "_assert_source_checksums",
    "_build_dashboard_render_data",
    "_format_row_cap",
    "_tabularize_chart_data",
    "execute_export_job_background",
    "resolve_dashboard_for_export",
]
