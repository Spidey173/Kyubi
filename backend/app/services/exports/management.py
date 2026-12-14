"""Orchestration for bounded dataset exports, dashboard exports, job queue & safety."""

from __future__ import annotations

import logging
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.orm import Session

from app.core.exceptions import (
    AppError,
    ConflictError,
    ForbiddenError,
    NotFoundError,
)
from app.models.enums import (
    ExportFormat,
    ExportJobStatus,
    ExportSourceType,
    ProjectRole,
    ReportAuditEventType,
)
from app.models.export_job import ExportJob
from app.models.report_audit_event import ReportAuditEvent
from app.repositories.export_repository import ExportRepository
from app.services.permission_service import ActorIdentity, ProjectAccessContext, ProjectPermission
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend

logger = logging.getLogger(__name__)

_CONTENT_TYPES: dict[ExportFormat, str] = {
    ExportFormat.CSV: "text/csv; charset=utf-8",
    ExportFormat.XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ExportFormat.PDF: "application/pdf",
}



class _ExportManagementMixin:
    @staticmethod
    def _authorize_job_access(
        db: Session,
        actor: ActorIdentity,
        job: ExportJob,
    ) -> ProjectAccessContext:
        ctx = resolve_project_access(
            db,
            actor,
            job.project_id,
            expected_workspace_id=job.workspace_id,
            permission=ProjectPermission.EXPORT_REPORT,
        )
        if job.export_type == ExportSourceType.DATASET_RAW:
            resolve_project_access(
                db,
                actor,
                job.project_id,
                expected_workspace_id=job.workspace_id,
                permission=ProjectPermission.UPLOAD_DATASET,
            )
        if job.export_type == ExportSourceType.DASHBOARD and job.snapshot_mode == "draft":
            resolve_project_access(
                db,
                actor,
                job.project_id,
                expected_workspace_id=job.workspace_id,
                permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            )
        return ctx

    @classmethod
    def get_export_job(
        cls,
        db: Session,
        actor: ActorIdentity,
        export_id: uuid.UUID,
    ) -> ExportJob:
        job = ExportRepository.get_job_by_id(db, export_id)
        if job is None:
            raise NotFoundError("Export job not found.")
        cls._authorize_job_access(db, actor, job)
        return job

    @staticmethod
    def list_project_exports(
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        export_type: ExportSourceType | None = None,
        status_filter: ExportJobStatus | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[ExportJob], int]:
        ctx = resolve_project_access(
            db, actor, project_id, permission=ProjectPermission.EXPORT_REPORT
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        return ExportRepository.list_jobs_in_project(
            db,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            export_type=export_type,
            status=status_filter,
            exclude_draft_dashboards=is_viewer,
            exclude_raw_datasets=is_viewer,
            limit=limit,
            offset=offset,
        )

    @classmethod
    def prepare_export_download(
        cls,
        db: Session,
        actor: ActorIdentity,
        storage: StorageBackend,
        export_id: uuid.UUID,
    ) -> tuple[ExportJob, Iterator[bytes]]:
        job = ExportRepository.get_job_by_id(db, export_id, for_update=True)
        if job is None:
            raise NotFoundError("Export job not found.")
        cls._authorize_job_access(db, actor, job)

        now = datetime.now(UTC)
        if job.status == ExportJobStatus.EXPIRED or (
            job.status == ExportJobStatus.COMPLETED
            and job.expires_at is not None
            and (
                job.expires_at.replace(tzinfo=UTC)
                if job.expires_at.tzinfo is None
                else job.expires_at
            )
            <= now
        ):
            if job.artifact_storage_key:
                storage.delete(job.artifact_storage_key)
                job.artifact_storage_key = None
            if job.status != ExportJobStatus.EXPIRED:
                job.status = ExportJobStatus.EXPIRED
                job.expired_at = now
                ExportRepository.create_audit_event(
                    db,
                    ReportAuditEvent(
                        id=uuid.uuid4(),
                        workspace_id=job.workspace_id,
                        project_id=job.project_id,
                        event_type=ReportAuditEventType.EXPORT_ARTIFACT_EXPIRED,
                        status="expired",
                        actor_id=actor.user_id,
                        export_job_id=job.id,
                        details_json={"reason": "ttl_expired_on_download"},
                    ),
                )
                db.commit()
            raise AppError(
                "Export artifact has expired and is no longer available for download.",
                code="EXPORT_ARTIFACT_EXPIRED",
                status_code=410,
            )

        if job.status != ExportJobStatus.COMPLETED or not job.artifact_storage_key:
            raise AppError(
                f"Export job is not ready for download (status={job.status.value}).",
                code="EXPORT_JOB_NOT_READY",
                status_code=409,
            )
        if not storage.exists(job.artifact_storage_key):
            raise AppError(
                "Export artifact is no longer present in storage.",
                code="EXPORT_SOURCE_UNAVAILABLE",
                status_code=404,
            )
        meta = storage.get_metadata(job.artifact_storage_key)
        if job.artifact_checksum_sha256 and meta.sha256 != job.artifact_checksum_sha256:
            raise AppError(
                "Stored export artifact failed checksum verification.",
                code="EXPORT_SOURCE_CHECKSUM_MISMATCH",
                status_code=409,
            )

        ExportRepository.create_audit_event(
            db,
            ReportAuditEvent(
                id=uuid.uuid4(),
                workspace_id=job.workspace_id,
                project_id=job.project_id,
                event_type=ReportAuditEventType.EXPORT_ARTIFACT_DOWNLOADED,
                status="success",
                actor_id=actor.user_id,
                export_job_id=job.id,
                dashboard_id=job.dashboard_id,
                dataset_id=job.dataset_id,
                dataset_version_id=job.dataset_version_id,
                details_json={"artifact_size_bytes": meta.size_bytes},
            ),
        )
        db.commit()
        return job, storage.open_stream(job.artifact_storage_key)

    @classmethod
    def cancel_export_job(
        cls,
        db: Session,
        actor: ActorIdentity,
        export_id: uuid.UUID,
    ) -> ExportJob:
        job = ExportRepository.get_job_by_id(db, export_id, for_update=True)
        if job is None:
            raise NotFoundError("Export job not found.")
        ctx = cls._authorize_job_access(db, actor, job)
        if (
            job.requested_by != actor.user_id
            and ctx.effective_project_role != ProjectRole.ADMIN
            and not ctx.is_workspace_owner
        ):
            raise ForbiddenError("Only the requester or project ADMIN may cancel an export job.")
        if job.status not in (ExportJobStatus.PENDING, ExportJobStatus.PROCESSING):
            raise ConflictError(f"Cannot cancel export job in terminal state '{job.status.value}'.")

        job.status = ExportJobStatus.CANCELLED
        job.cancelled_at = datetime.now(UTC)
        ExportRepository.create_audit_event(
            db,
            ReportAuditEvent(
                id=uuid.uuid4(),
                workspace_id=job.workspace_id,
                project_id=job.project_id,
                event_type=ReportAuditEventType.EXPORT_JOB_CANCELLED,
                status="cancelled",
                actor_id=actor.user_id,
                export_job_id=job.id,
                details_json={},
            ),
        )
        db.commit()
        db.refresh(job)
        return job

    @staticmethod
    def cleanup_expired_exports(
        db: Session,
        actor: ActorIdentity,
        storage: StorageBackend,
        project_id: uuid.UUID,
    ) -> dict[str, Any]:
        ctx = resolve_project_access(
            db, actor, project_id, permission=ProjectPermission.MANAGE_PROJECT_SETTINGS
        )
        now = datetime.now(UTC)
        expired_jobs = ExportRepository.list_expired_completed_jobs(
            db, project_id=ctx.project.id, now=now, limit=200
        )
        deleted_artifacts = 0
        for job in expired_jobs:
            if job.artifact_storage_key and storage.delete(job.artifact_storage_key):
                deleted_artifacts += 1
            job.artifact_storage_key = None
            job.status = ExportJobStatus.EXPIRED
            job.expired_at = now
            ExportRepository.create_audit_event(
                db,
                ReportAuditEvent(
                    id=uuid.uuid4(),
                    workspace_id=job.workspace_id,
                    project_id=job.project_id,
                    event_type=ReportAuditEventType.EXPORT_ARTIFACT_EXPIRED,
                    status="expired",
                    actor_id=actor.user_id,
                    export_job_id=job.id,
                    details_json={"reason": "retention_cleanup"},
                ),
            )
        db.commit()
        return {
            "project_id": ctx.project.id,
            "expired_jobs_count": len(expired_jobs),
            "deleted_artifacts_count": deleted_artifacts,
        }

    @staticmethod
    def list_audit_events(
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        event_type: ReportAuditEventType | None = None,
        dashboard_id: uuid.UUID | None = None,
        dataset_id: uuid.UUID | None = None,
        export_job_id: uuid.UUID | None = None,
        share_id: uuid.UUID | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[ReportAuditEvent], int]:
        ctx = resolve_project_access(
            db, actor, project_id, permission=ProjectPermission.MANAGE_PROJECT_SETTINGS
        )
        return ExportRepository.list_audit_events(
            db,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            event_type=event_type,
            dashboard_id=dashboard_id,
            dataset_id=dataset_id,
            export_job_id=export_job_id,
            share_id=share_id,
            limit=limit,
            offset=offset,
        )
