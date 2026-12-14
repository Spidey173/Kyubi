"""Orchestration for bounded dataset exports, dashboard exports, job queue & safety."""

from __future__ import annotations

import logging
import uuid
from typing import Any

from fastapi import BackgroundTasks
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.exceptions import (
    AppError,
    ConflictError,
    ForbiddenError,
)
from app.models.enums import (
    DashboardStatus,
    ExportFormat,
    ExportJobStatus,
    ExportSourceType,
    ProjectRole,
    ReportAuditEventType,
)
from app.models.export_job import ExportJob
from app.models.report_audit_event import ReportAuditEvent
from app.repositories.dashboard_repository import DashboardRepository
from app.repositories.export_repository import ExportRepository
from app.schemas.export_report import DashboardExportRequest, DatasetExportRequest
from app.services.analytical_report_service import build_analytical_report_sections
from app.services.analytics_source import (
    inspect_parquet_descriptors,
    resolve_analytical_source,
)
from app.services.export_safety import (
    canonical_config_hash,
    safe_download_filename,
)
from app.services.exports.render_data import (
    _assert_source_checksums,
    _format_row_cap,
)
from app.services.filter_service import compile_filter_group
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend
from app.utils.duckdb_helpers import (
    duckdb_connection,
    execute_duckdb_fetchall,
    materialized_storage_file,
    validate_columns_exist,
)

logger = logging.getLogger(__name__)

_CONTENT_TYPES: dict[ExportFormat, str] = {
    ExportFormat.CSV: "text/csv; charset=utf-8",
    ExportFormat.XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ExportFormat.PDF: "application/pdf",
}




class _ExportRequestsMixin:
    @staticmethod
    def preview_dataset_export(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        request: DatasetExportRequest,
    ) -> dict[str, Any]:
        req_perm = (
            ProjectPermission.UPLOAD_DATASET
            if request.export_scope == "raw_original"
            else ProjectPermission.EXPORT_REPORT
        )
        source = resolve_analytical_source(
            db,
            actor,
            storage,
            dataset_id=dataset_id,
            version_id=request.version_id,
            cleaning_run_id=request.cleaning_run_id,
            permission=req_perm,
        )
        if request.export_scope == "raw_original":
            resolve_project_access(
                db,
                actor,
                source.project_id,
                expected_workspace_id=source.workspace_id,
                permission=ProjectPermission.EXPORT_REPORT,
            )

        _assert_source_checksums(storage, source)

        warnings: list[str] = []
        errors: list[str] = []
        if request.export_scope == "raw_original":
            raw_meta = storage.get_metadata(source.version.raw_storage_key)
            est_rows = int(source.version.row_count or 0)
            can_sync = (
                est_rows <= settings.EXPORT_MAX_SYNC_ROWS
                and raw_meta.size_bytes <= settings.EXPORT_MAX_BYTES
            )
            return {
                "dataset_id": source.dataset.id,
                "version_id": source.version.id,
                "cleaning_run_id": None,
                "source_kind": "raw_original_csv",
                "source_checksum_sha256": source.version.checksum_sha256,
                "export_scope": request.export_scope,
                "report_type": None,
                "export_format": request.export_format,
                "selected_columns": [
                    str(c.get("name")) for c in source.schema_columns_raw if "name" in c
                ],
                "filter_summary": {"filter_rules_applied": 0},
                "estimated_row_count": est_rows,
                "estimated_size_bytes": raw_meta.size_bytes,
                "can_run_synchronously": can_sync,
                "recommended_execution_mode": "synchronous" if can_sync else "background_local",
                "valid": raw_meta.size_bytes <= settings.EXPORT_MAX_BYTES,
                "warnings": warnings,
                "errors": errors,
            }

        if request.export_scope == "analytical_report":
            if request.analytical_report is None:
                raise ValueError("Expected request.analytical_report to be set")
            _, sections, est_rows = build_analytical_report_sections(
                db,
                actor,
                settings,
                storage,
                source=source,
                spec=request.analytical_report,
                filters=request.filters,
            )
            est_bytes = max(2048, est_rows * 256)
            return {
                "dataset_id": source.dataset.id,
                "version_id": source.version.id,
                "cleaning_run_id": request.cleaning_run_id,
                "source_kind": source.source_kind,
                "source_checksum_sha256": source.source_checksum_sha256,
                "export_scope": request.export_scope,
                "report_type": request.analytical_report.report_type,
                "export_format": request.export_format,
                "selected_columns": [],
                "filter_summary": {"filters_configured": request.filters is not None},
                "estimated_row_count": est_rows,
                "estimated_size_bytes": est_bytes,
                "can_run_synchronously": True,
                "recommended_execution_mode": "synchronous",
                "valid": True,
                "warnings": warnings,
                "errors": errors,
            }

        # dataset_rows preview
        with (
            materialized_storage_file(
                storage, source.storage_key, settings.CSV_TEMP_DIR
            ) as parquet_path,
            duckdb_connection(settings.CSV_TEMP_DIR) as conn,
        ):
            descriptors, by_name = inspect_parquet_descriptors(
                conn, parquet_path, source.schema_columns_raw
            )
            cols = list(request.selected_columns or [d.name for d in descriptors])
            validate_columns_exist(cols, by_name.keys())
            if request.sort_by:
                validate_columns_exist([request.sort_by], by_name.keys())
            where_sql, filter_params, rule_count = compile_filter_group(
                request.filters, by_name, settings
            )
            cnt = execute_duckdb_fetchall(
                conn,
                f"SELECT COUNT(*) FROM read_parquet(?) WHERE {where_sql}",  # noqa: S608
                [str(parquet_path), *filter_params],
                timeout_seconds=settings.EXPORT_EXECUTION_TIMEOUT_SECONDS,
            )[0][0]
            matched_rows = int(cnt or 0)

        target_rows = min(matched_rows, request.limit) if request.limit else matched_rows
        cap = _format_row_cap(request.export_format, request.export_scope, settings)
        if target_rows > cap:
            errors.append(
                f"Estimated export row count ({target_rows}) exceeds limit of {cap} for "
                f"{request.export_format.value.upper()}."
            )
        est_bytes = max(512, target_rows * max(len(cols), 1) * 24)
        can_sync = (
            target_rows <= settings.EXPORT_MAX_SYNC_ROWS and est_bytes <= settings.EXPORT_MAX_BYTES
        )
        if not can_sync and not errors:
            warnings.append(
                f"Estimated rows ({target_rows}) exceed synchronous threshold "
                f"({settings.EXPORT_MAX_SYNC_ROWS}); export will queue asynchronously."
            )

        return {
            "dataset_id": source.dataset.id,
            "version_id": source.version.id,
            "cleaning_run_id": request.cleaning_run_id,
            "source_kind": source.source_kind,
            "source_checksum_sha256": source.source_checksum_sha256,
            "export_scope": request.export_scope,
            "report_type": None,
            "export_format": request.export_format,
            "selected_columns": cols,
            "filter_summary": {
                "filter_rules_applied": rule_count,
                "matched_rows": matched_rows,
            },
            "estimated_row_count": target_rows,
            "estimated_size_bytes": est_bytes,
            "can_run_synchronously": can_sync,
            "recommended_execution_mode": "synchronous" if can_sync else "background_local",
            "valid": len(errors) == 0,
            "warnings": warnings,
            "errors": errors,
        }

    @classmethod
    def request_dataset_export(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        request: DatasetExportRequest,
        background_tasks: BackgroundTasks | None = None,
    ) -> tuple[ExportJob, bool]:
        """Validate, persist, and run (sync or background) a dataset/analytical export."""
        req_perm = (
            ProjectPermission.UPLOAD_DATASET
            if request.export_scope == "raw_original"
            else ProjectPermission.EXPORT_REPORT
        )
        source = resolve_analytical_source(
            db,
            actor,
            storage,
            dataset_id=dataset_id,
            version_id=request.version_id,
            cleaning_run_id=request.cleaning_run_id,
            permission=req_perm,
        )
        if request.export_scope == "raw_original":
            resolve_project_access(
                db,
                actor,
                source.project_id,
                expected_workspace_id=source.workspace_id,
                permission=ProjectPermission.EXPORT_REPORT,
            )
        _assert_source_checksums(storage, source)

        # Pre-flight validation for column names, filters, sorting & caps BEFORE job creation
        est_rows = int(source.version.row_count or 0)
        if request.export_scope == "dataset_rows":
            with (
                materialized_storage_file(
                    storage, source.storage_key, settings.CSV_TEMP_DIR
                ) as pq_path,
                duckdb_connection(settings.CSV_TEMP_DIR) as conn,
            ):
                descriptors, by_name = inspect_parquet_descriptors(
                    conn, pq_path, source.schema_columns_raw
                )
                cols = list(request.selected_columns or [d.name for d in descriptors])
                validate_columns_exist(cols, by_name.keys())
                if request.sort_by:
                    validate_columns_exist([request.sort_by], by_name.keys())
                where_sql, filter_params, _ = compile_filter_group(
                    request.filters, by_name, settings
                )
                matched = int(
                    execute_duckdb_fetchall(
                        conn,
                        f"SELECT COUNT(*) FROM read_parquet(?) WHERE {where_sql}",  # noqa: S608
                        [str(pq_path), *filter_params],
                        timeout_seconds=settings.EXPORT_EXECUTION_TIMEOUT_SECONDS,
                    )[0][0]
                    or 0
                )
            est_rows = min(matched, request.limit) if request.limit else matched
            cap = _format_row_cap(request.export_format, request.export_scope, settings)
            if est_rows > cap:
                raise AppError(
                    f"Export row count ({est_rows}) exceeds limit of {cap} for "
                    f"{request.export_format.value.upper()}.",
                    code="EXPORT_LIMIT_EXCEEDED",
                    status_code=422,
                )
        elif request.export_scope == "analytical_report":
            if request.analytical_report is None:
                raise ValueError("Expected request.analytical_report to be set")
            if request.analytical_report.report_type == "version_comparison":
                est_rows = 100
            else:
                est_rows = 50

        export_type = (
            ExportSourceType.DATASET_RAW
            if request.export_scope == "raw_original"
            else (
                ExportSourceType.DATASET_ANALYTICS
                if request.export_scope == "analytical_report"
                else ExportSourceType.DATASET_ROWS
            )
        )
        cfg_dict = request.model_dump(mode="json", exclude={"idempotency_key", "prefer_async"})
        cfg_hash = canonical_config_hash(
            {
                "project_id": str(source.project_id),
                "dataset_id": str(source.dataset.id),
                "version_id": str(source.version.id),
                "cleaning_run_id": str(request.cleaning_run_id)
                if request.cleaning_run_id
                else None,
                "source_checksum": (
                    source.version.checksum_sha256
                    if export_type == ExportSourceType.DATASET_RAW
                    else source.source_checksum_sha256
                ),
                "config": cfg_dict,
            }
        )

        if request.idempotency_key:
            existing = ExportRepository.get_idempotent_job(
                db,
                project_id=source.project_id,
                requested_by=actor.user_id,
                idempotency_key=request.idempotency_key,
            )
            if existing is not None:
                if existing.config_hash != cfg_hash:
                    raise ConflictError(
                        "Idempotency key already used with a different export configuration.",
                        details={"code": "IDEMPOTENCY_KEY_CONFLICT"},
                    )
                is_async = existing.status in (ExportJobStatus.PENDING, ExportJobStatus.PROCESSING)
                return existing, is_async

        if (
            ExportRepository.count_active_jobs_in_project(db, source.project_id)
            >= settings.EXPORT_JOB_CONCURRENCY_PER_PROJECT
        ):
            raise AppError(
                "Maximum concurrent export jobs reached for this project; retry once active "
                "exports complete.",
                code="EXPORT_LIMIT_EXCEEDED",
                status_code=429,
            )

        run_async = bool(
            request.prefer_async
            or (request.export_scope == "dataset_rows" and est_rows > settings.EXPORT_MAX_SYNC_ROWS)
        )
        ext = request.export_format.value
        out_name = safe_download_filename(
            request.report_title or source.dataset.name,
            f"dataset_v{source.version.version_number}",
            ext,
        )
        src_chk = (
            source.version.checksum_sha256
            if export_type == ExportSourceType.DATASET_RAW
            else source.source_checksum_sha256
        )

        job = ExportJob(
            id=uuid.uuid4(),
            workspace_id=source.workspace_id,
            project_id=source.project_id,
            requested_by=actor.user_id,
            export_type=export_type,
            report_type=(
                request.analytical_report.report_type
                if request.analytical_report
                else request.export_scope
            ),
            export_format=request.export_format,
            snapshot_mode=None,
            dataset_id=source.dataset.id,
            dataset_version_id=source.version.id,
            cleaning_run_id=request.cleaning_run_id,
            source_checksum_sha256=src_chk,
            config_hash=cfg_hash,
            idempotency_key=request.idempotency_key,
            report_title=request.report_title or source.dataset.name,
            request_config=cfg_dict,
            lineage_metadata={
                "workspace_id": str(source.workspace_id),
                "project_id": str(source.project_id),
                "dataset_id": str(source.dataset.id),
                "version_id": str(source.version.id),
                "version_number": source.version.version_number,
                "cleaning_run_id": str(request.cleaning_run_id)
                if request.cleaning_run_id
                else None,
                "source_kind": source.source_kind,
                "source_checksum_sha256": src_chk,
                "config_hash": cfg_hash,
            },
            execution_mode="background_local" if run_async else "synchronous",
            status=ExportJobStatus.PENDING,
            progress=0,
            output_filename=out_name,
            content_type=_CONTENT_TYPES[request.export_format],
        )
        try:
            ExportRepository.create_job(db, job)
            ExportRepository.create_audit_event(
                db,
                ReportAuditEvent(
                    id=uuid.uuid4(),
                    workspace_id=source.workspace_id,
                    project_id=source.project_id,
                    event_type=ReportAuditEventType.DATASET_EXPORT_REQUESTED,
                    status="success",
                    actor_id=actor.user_id,
                    export_job_id=job.id,
                    dataset_id=source.dataset.id,
                    dataset_version_id=source.version.id,
                    details_json={
                        "export_scope": request.export_scope,
                        "export_format": request.export_format.value,
                        "execution_mode": job.execution_mode,
                        "config_hash": cfg_hash,
                    },
                ),
            )
            db.commit()
            db.refresh(job)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(
                "Duplicate or conflicting idempotent export request.",
                details={"code": "IDEMPOTENCY_KEY_CONFLICT"},
            ) from exc

        if run_async:
            if background_tasks is not None:
                bind = db.get_bind()
                target_engine = getattr(bind, "engine", bind)
                session_factory = sessionmaker(
                    bind=target_engine,
                    autoflush=False,
                    autocommit=False,
                    expire_on_commit=False,
                )
                from app.services.export_service import execute_export_job_background

                background_tasks.add_task(
                    execute_export_job_background,
                    session_factory,
                    storage,
                    settings,
                    job.id,
                    actor,
                )
            return job, True

        cls.execute_export_job(db, actor, settings, storage, job)
        db.refresh(job)
        return job, False

    @classmethod
    def request_dashboard_export(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardExportRequest,
        background_tasks: BackgroundTasks | None = None,
    ) -> tuple[ExportJob, bool]:
        """Validate snapshot permissions, pin exact revision state, and export a dashboard."""
        from app.services.export_service import resolve_dashboard_for_export

        dashboard, ctx = resolve_dashboard_for_export(db, actor, dashboard_id)
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER

        if is_viewer and (
            request.snapshot == "draft"
            or dashboard.status != DashboardStatus.PUBLISHED
            or dashboard.published_revision_id is None
        ):
            raise ForbiddenError("Viewers may export only published dashboards.")

        use_published = is_viewer or request.snapshot == "published"
        snapshot_label = "published" if use_published else "draft"

        if use_published:
            if dashboard.published_revision_id is None:
                raise AppError(
                    "Dashboard has no published revision to export.",
                    code="EXPORT_SOURCE_UNAVAILABLE",
                    status_code=409,
                )
            rev = DashboardRepository.get_revision_by_id(
                db,
                workspace_id=dashboard.workspace_id,
                project_id=dashboard.project_id,
                dashboard_id=dashboard.id,
                revision_id=dashboard.published_revision_id,
            )
            if rev is None:
                raise AppError(
                    "Published dashboard revision snapshot could not be found.",
                    code="EXPORT_SOURCE_UNAVAILABLE",
                    status_code=409,
                )
            dash_title = rev.dashboard_name or dashboard.name
            dash_desc = rev.dashboard_description if rev.dashboard_name is not None else None
            pinned_widgets = list(rev.widgets_snapshot or [])
            default_filters = list(rev.default_filters or [])
            rev_id = rev.id
            rev_num = rev.revision_number
            draft_ver = None
        else:
            from app.services.dashboard_service import _snapshot_widget_dict

            dash_title = dashboard.name
            dash_desc = dashboard.description
            pinned_widgets = [_snapshot_widget_dict(w) for w in dashboard.widgets]
            default_filters = list(dashboard.default_filters or [])
            rev_id = None
            rev_num = None
            draft_ver = dashboard.version_number

        cfg_dict = request.model_dump(mode="json", exclude={"idempotency_key", "prefer_async"})
        cfg_hash = canonical_config_hash(
            {
                "dashboard_id": str(dashboard.id),
                "snapshot": snapshot_label,
                "revision_id": str(rev_id) if rev_id else None,
                "draft_version": draft_ver,
                "config": cfg_dict,
            }
        )

        if request.idempotency_key:
            existing = ExportRepository.get_idempotent_job(
                db,
                project_id=dashboard.project_id,
                requested_by=actor.user_id,
                idempotency_key=request.idempotency_key,
            )
            if existing is not None:
                if existing.config_hash != cfg_hash:
                    raise ConflictError(
                        "Idempotency key already used with a different export configuration.",
                        details={"code": "IDEMPOTENCY_KEY_CONFLICT"},
                    )
                is_async = existing.status in (ExportJobStatus.PENDING, ExportJobStatus.PROCESSING)
                return existing, is_async

        if (
            ExportRepository.count_active_jobs_in_project(db, dashboard.project_id)
            >= settings.EXPORT_JOB_CONCURRENCY_PER_PROJECT
        ):
            raise AppError(
                "Maximum concurrent export jobs reached for this project; retry shortly.",
                code="EXPORT_LIMIT_EXCEEDED",
                status_code=429,
            )

        out_name = safe_download_filename(
            request.report_title or dash_title,
            f"dashboard_{snapshot_label}",
            request.export_format.value,
        )
        run_async = bool(request.prefer_async)

        job = ExportJob(
            id=uuid.uuid4(),
            workspace_id=dashboard.workspace_id,
            project_id=dashboard.project_id,
            requested_by=actor.user_id,
            export_type=ExportSourceType.DASHBOARD,
            report_type=f"dashboard_{snapshot_label}",
            export_format=request.export_format,
            snapshot_mode=snapshot_label,
            dashboard_id=dashboard.id,
            dashboard_revision_id=rev_id,
            draft_version_number=draft_ver,
            config_hash=cfg_hash,
            idempotency_key=request.idempotency_key,
            report_title=request.report_title or dash_title,
            request_config={
                **cfg_dict,
                "_pinned_title": dash_title,
                "_pinned_description": dash_desc,
                "_pinned_default_filters": default_filters,
                "_pinned_widgets": pinned_widgets,
                "_pinned_revision_number": rev_num,
            },
            lineage_metadata={
                "workspace_id": str(dashboard.workspace_id),
                "project_id": str(dashboard.project_id),
                "dashboard_id": str(dashboard.id),
                "snapshot_mode": snapshot_label,
                "dashboard_revision_id": str(rev_id) if rev_id else None,
                "published_revision_number": rev_num,
                "draft_version_number": draft_ver,
                "widget_ids": [str(w["id"]) for w in pinned_widgets if w.get("is_visible", True)],
                "config_hash": cfg_hash,
            },
            execution_mode="background_local" if run_async else "synchronous",
            status=ExportJobStatus.PENDING,
            progress=0,
            output_filename=out_name,
            content_type=_CONTENT_TYPES[request.export_format],
        )
        ExportRepository.create_job(db, job)
        ExportRepository.create_audit_event(
            db,
            ReportAuditEvent(
                id=uuid.uuid4(),
                workspace_id=dashboard.workspace_id,
                project_id=dashboard.project_id,
                event_type=ReportAuditEventType.DASHBOARD_EXPORT_REQUESTED,
                status="success",
                actor_id=actor.user_id,
                export_job_id=job.id,
                dashboard_id=dashboard.id,
                dashboard_revision_id=rev_id,
                details_json={
                    "snapshot_mode": snapshot_label,
                    "export_format": request.export_format.value,
                    "config_hash": cfg_hash,
                },
            ),
        )
        db.commit()
        db.refresh(job)

        if run_async:
            if background_tasks is not None:
                bind = db.get_bind()
                target_engine = getattr(bind, "engine", bind)
                session_factory = sessionmaker(
                    bind=target_engine,
                    autoflush=False,
                    autocommit=False,
                    expire_on_commit=False,
                )
                from app.services.export_service import execute_export_job_background

                background_tasks.add_task(
                    execute_export_job_background,
                    session_factory,
                    storage,
                    settings,
                    job.id,
                    actor,
                )
            return job, True

        cls.execute_export_job(db, actor, settings, storage, job)
        db.refresh(job)
        return job, False
