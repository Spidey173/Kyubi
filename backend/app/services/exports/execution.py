"""Orchestration for bounded dataset exports, dashboard exports, job queue & safety."""

from __future__ import annotations

import logging
import tempfile
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import (
    AppError,
)
from app.models.enums import (
    ExportFormat,
    ExportJobStatus,
    ExportSourceType,
    ReportAuditEventType,
)
from app.models.export_job import ExportJob
from app.models.report_audit_event import ReportAuditEvent
from app.repositories.export_repository import ExportRepository
from app.schemas.export_report import DashboardExportRequest, DatasetExportRequest
from app.services.analytical_report_service import build_analytical_report_sections
from app.services.analytics_source import (
    inspect_parquet_descriptors,
    resolve_analytical_source,
)
from app.services.export_csv_renderer import (
    render_duckdb_query_to_csv_file,
    render_structured_sections_to_csv_file,
)
from app.services.export_pdf_renderer import render_pdf_report_file
from app.services.export_safety import (
    compute_file_sha256_and_size,
)
from app.services.export_xlsx_renderer import (
    render_duckdb_query_to_xlsx_file,
    render_workbook_sections_to_xlsx_file,
)
from app.services.exports.render_data import (
    _assert_source_checksums,
    _build_dashboard_render_data,
    _format_row_cap,
)
from app.services.filter_service import compile_filter_group
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.storage.base import StorageBackend, build_tenant_storage_key
from app.utils.duckdb_helpers import (
    duckdb_connection,
    execute_duckdb_fetchall,
    materialized_storage_file,
    quote_ident,
    validate_columns_exist,
)

logger = logging.getLogger(__name__)

_CONTENT_TYPES: dict[ExportFormat, str] = {
    ExportFormat.CSV: "text/csv; charset=utf-8",
    ExportFormat.XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ExportFormat.PDF: "application/pdf",
}




class _ExportExecutionMixin:
    @classmethod
    def execute_export_job(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        job: ExportJob,
    ) -> None:
        """Render, verify SHA-256, persist via StorageBackend & record completion/failure."""
        if job.status == ExportJobStatus.CANCELLED:
            return

        job.status = ExportJobStatus.PROCESSING
        job.started_at = datetime.now(UTC)
        job.progress = 15
        db.commit()

        settings.CSV_TEMP_DIR.mkdir(parents=True, exist_ok=True)
        temp_file: Path | None = None
        storage_key: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=settings.CSV_TEMP_DIR,
                prefix=f"exp_{job.id}_",
                suffix=f".{job.export_format.value}",
                delete=False,
            ) as tmp:
                temp_file = Path(tmp.name)

            row_count, artifact_size, artifact_sha = cls._render_job_to_file(
                db, actor, settings, storage, job, temp_file
            )

            # Respect cancellation before committing final artifact
            db.refresh(job)
            if job.status == ExportJobStatus.CANCELLED:
                return

            storage_key = build_tenant_storage_key(
                str(job.workspace_id),
                str(job.project_id),
                "exports",
                str(job.id),
                job.output_filename,
            )
            with temp_file.open("rb") as fh:
                stored_meta = storage.save_stream(
                    storage_key,
                    fh,
                    content_type=job.content_type,
                    overwrite=True,
                )
            if stored_meta.sha256 != artifact_sha:
                raise AppError(
                    "Stored export artifact checksum did not match rendered output.",
                    code="EXPORT_SOURCE_CHECKSUM_MISMATCH",
                    status_code=500,
                )

            now = datetime.now(UTC)
            job.status = ExportJobStatus.COMPLETED
            job.progress = 100
            job.artifact_storage_key = storage_key
            job.artifact_size_bytes = artifact_size
            job.artifact_checksum_sha256 = artifact_sha
            job.row_count = row_count
            job.completed_at = now
            job.expires_at = now + timedelta(hours=settings.EXPORT_ARTIFACT_TTL_HOURS)
            done_evt = (
                ReportAuditEventType.DASHBOARD_EXPORT_COMPLETED
                if job.export_type == ExportSourceType.DASHBOARD
                else ReportAuditEventType.DATASET_EXPORT_COMPLETED
            )
            ExportRepository.create_audit_event(
                db,
                ReportAuditEvent(
                    id=uuid.uuid4(),
                    workspace_id=job.workspace_id,
                    project_id=job.project_id,
                    event_type=done_evt,
                    status="success",
                    actor_id=actor.user_id,
                    export_job_id=job.id,
                    dashboard_id=job.dashboard_id,
                    dataset_id=job.dataset_id,
                    dataset_version_id=job.dataset_version_id,
                    dashboard_revision_id=job.dashboard_revision_id,
                    details_json={
                        "artifact_size_bytes": artifact_size,
                        "artifact_checksum_sha256": artifact_sha,
                        "row_count": row_count,
                    },
                ),
            )
            db.commit()
        except Exception as exc:
            db.rollback()
            if storage_key is not None:
                try:
                    storage.delete(storage_key)
                except Exception:
                    logger.warning("Failed deleting partial export artifact for job %s", job.id)
            err_code = exc.code if isinstance(exc, AppError) else "EXPORT_EXECUTION_FAILED"
            err_msg = (
                exc.message
                if isinstance(exc, AppError)
                else "Export execution failed unexpectedly."
            )
            fresh = ExportRepository.get_job_by_id(db, job.id)
            if fresh is not None and fresh.status != ExportJobStatus.CANCELLED:
                fresh.status = ExportJobStatus.FAILED
                fresh.error_code = err_code
                fresh.error_message = err_msg[:1000]
                fresh.completed_at = datetime.now(UTC)
                fail_evt = (
                    ReportAuditEventType.DASHBOARD_EXPORT_FAILED
                    if fresh.export_type == ExportSourceType.DASHBOARD
                    else ReportAuditEventType.DATASET_EXPORT_FAILED
                )
                ExportRepository.create_audit_event(
                    db,
                    ReportAuditEvent(
                        id=uuid.uuid4(),
                        workspace_id=fresh.workspace_id,
                        project_id=fresh.project_id,
                        event_type=fail_evt,
                        status="failed",
                        actor_id=actor.user_id,
                        export_job_id=fresh.id,
                        dashboard_id=fresh.dashboard_id,
                        dataset_id=fresh.dataset_id,
                        dataset_version_id=fresh.dataset_version_id,
                        details_json={"error_code": err_code},
                    ),
                )
                db.commit()
            if isinstance(exc, AppError):
                raise
            logger.exception("Export job %s failed", job.id)
            raise AppError(
                "Export execution failed.",
                code="EXPORT_EXECUTION_FAILED",
                status_code=500,
            ) from exc
        finally:
            if temp_file is not None and temp_file.exists():
                temp_file.unlink(missing_ok=True)

    @staticmethod
    def _render_job_to_file(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        job: ExportJob,
        output_path: Path,
    ) -> tuple[int, int, str]:
        if job.export_type == ExportSourceType.DASHBOARD:
            cfg = dict(job.request_config or {})
            req = DashboardExportRequest.model_validate(
                {k: v for k, v in cfg.items() if not k.startswith("_")}
            )
            pdf_secs, xlsx_sheets, meta_pairs, total_rows, warnings = _build_dashboard_render_data(
                db,
                actor,
                settings,
                storage,
                dashboard_id=job.dashboard_id,  # type: ignore[arg-type]
                workspace_id=job.workspace_id,
                project_id=job.project_id,
                dashboard_title=str(cfg.get("_pinned_title") or job.report_title or "Dashboard"),
                dashboard_description=cfg.get("_pinned_description"),
                snapshot_label=job.snapshot_mode or "published",
                revision_id=job.dashboard_revision_id,
                revision_number=cfg.get("_pinned_revision_number"),
                draft_version_number=job.draft_version_number,
                default_filters=list(cfg.get("_pinned_default_filters") or []),
                widgets_snapshot=list(cfg.get("_pinned_widgets") or []),
                export_format=job.export_format,
                widget_ids=req.widget_ids,
                dashboard_filter_overrides=req.dashboard_filters,
                runtime_filters=req.runtime_filters,
                include_descriptions=req.include_descriptions,
                strict_format_compatibility=req.strict_format_compatibility,
            )
            if job.export_format == ExportFormat.PDF:
                return render_pdf_report_file(
                    output_path,
                    title=str(job.report_title or cfg.get("_pinned_title") or "Dashboard Report"),
                    subtitle=cfg.get("_pinned_description") if req.include_descriptions else None,
                    metadata_rows=meta_pairs if req.include_metadata else None,
                    sections=pdf_secs,
                    orientation=req.orientation,
                    page_size=req.page_size,
                    max_pages=settings.EXPORT_MAX_PDF_PAGES,
                    max_table_rows=settings.EXPORT_MAX_PDF_ROWS,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                )
            if job.export_format == ExportFormat.XLSX:
                return render_workbook_sections_to_xlsx_file(
                    output_path,
                    sheets=xlsx_sheets,
                    max_sheets=settings.EXPORT_MAX_XLSX_SHEETS,
                    max_rows_per_sheet=settings.EXPORT_MAX_XLSX_ROWS,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                )
            csv_secs = [
                {
                    "title": s.get("title", "Section"),
                    "key_values": s.get("key_values"),
                    "headers": s.get("headers"),
                    "rows": s.get("rows"),
                }
                for s in xlsx_sheets
            ]
            if warnings:
                csv_secs.append(
                    {"title": "Warnings", "headers": ["Warning"], "rows": [[w] for w in warnings]}
                )
            return render_structured_sections_to_csv_file(
                output_path,
                title=str(job.report_title or "Dashboard Export"),
                sections=csv_secs,
                max_bytes=settings.EXPORT_MAX_BYTES,
            )

        # Dataset or Analytical export
        req = DatasetExportRequest.model_validate(job.request_config)
        if not (job.dataset_id is not None and job.dataset_version_id is not None):
            raise ValueError("job.dataset_id and job.dataset_version_id must be set")
        req_perm = (
            ProjectPermission.UPLOAD_DATASET
            if job.export_type == ExportSourceType.DATASET_RAW
            else ProjectPermission.EXPORT_REPORT
        )
        source = resolve_analytical_source(
            db,
            actor,
            storage,
            dataset_id=job.dataset_id,
            version_id=job.dataset_version_id,
            cleaning_run_id=job.cleaning_run_id,
            permission=req_perm,
        )
        _assert_source_checksums(storage, source)

        if job.export_type == ExportSourceType.DATASET_RAW:
            with output_path.open("wb") as out_f:
                total_bytes = 0
                for chunk in storage.open_stream(source.version.raw_storage_key):
                    total_bytes += len(chunk)
                    if total_bytes > settings.EXPORT_MAX_BYTES:
                        raise AppError(
                            "Raw file exceeds max export size "
                            f"({settings.EXPORT_MAX_BYTES} bytes).",
                            code="EXPORT_LIMIT_EXCEEDED",
                            status_code=422,
                        )
                    out_f.write(chunk)
            sha, size = compute_file_sha256_and_size(output_path)
            return int(source.version.row_count or 0), size, sha

        if job.export_type == ExportSourceType.DATASET_ANALYTICS:
            if req.analytical_report is None:
                raise ValueError("Expected req.analytical_report to be set")
            raw_res, secs, est_rows = build_analytical_report_sections(
                db,
                actor,
                settings,
                storage,
                source=source,
                spec=req.analytical_report,
                filters=req.filters,
            )
            meta_pairs = [
                ("Dataset", source.dataset.name),
                ("Version", source.version.version_number),
                ("Cleaning Run", str(source.cleaning_run.id) if source.cleaning_run else "None"),
                ("Report Type", req.analytical_report.report_type),
                ("Source Checksum", source.source_checksum_sha256),
            ]
            if job.export_format == ExportFormat.PDF:
                return render_pdf_report_file(
                    output_path,
                    title=str(job.report_title or f"{source.dataset.name} Analysis"),
                    subtitle=req.report_description,
                    metadata_rows=meta_pairs,
                    sections=secs,
                    orientation=req.pdf_options.orientation,
                    page_size=req.pdf_options.page_size,
                    max_pages=settings.EXPORT_MAX_PDF_PAGES,
                    max_table_rows=settings.EXPORT_MAX_PDF_ROWS,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                )
            if job.export_format == ExportFormat.XLSX:
                sheets = [{"title": "Report Metadata", "key_values": meta_pairs}, *secs]
                return render_workbook_sections_to_xlsx_file(
                    output_path,
                    sheets=sheets,
                    max_sheets=settings.EXPORT_MAX_XLSX_SHEETS,
                    max_rows_per_sheet=settings.EXPORT_MAX_XLSX_ROWS,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                )
            del raw_res, est_rows
            return render_structured_sections_to_csv_file(
                output_path,
                title=str(job.report_title or f"{source.dataset.name} Analysis"),
                sections=[{"title": "Report Metadata", "key_values": meta_pairs}, *secs],
                max_bytes=settings.EXPORT_MAX_BYTES,
            )

        # ExportSourceType.DATASET_ROWS
        with (
            materialized_storage_file(
                storage, source.storage_key, settings.CSV_TEMP_DIR
            ) as parquet_path,
            duckdb_connection(settings.CSV_TEMP_DIR) as conn,
        ):
            descriptors, by_name = inspect_parquet_descriptors(
                conn, parquet_path, source.schema_columns_raw
            )
            cols = list(req.selected_columns or [d.name for d in descriptors])
            validate_columns_exist(cols, by_name.keys())
            if req.sort_by:
                validate_columns_exist([req.sort_by], by_name.keys())
            where_sql, filter_params, _ = compile_filter_group(req.filters, by_name, settings)
            select_sql = ", ".join(quote_ident(c) for c in cols)
            sort_dir = "DESC" if req.sort_order == "desc" else "ASC"
            order_sql = f" ORDER BY {quote_ident(req.sort_by)} {sort_dir}" if req.sort_by else ""
            cap = _format_row_cap(job.export_format, "dataset_rows", settings)
            if req.limit is not None and req.limit > cap:
                raise AppError(
                    f"Requested export limit ({req.limit}) exceeds format cap of {cap}.",
                    code="EXPORT_LIMIT_EXCEEDED",
                    status_code=422,
                )
            query_limit = req.limit if req.limit is not None else (cap + 1)
            sql = (
                f"SELECT {select_sql} FROM read_parquet(?) WHERE {where_sql}"  # noqa: S608
                f"{order_sql} LIMIT ?"
            )
            params: list[Any] = [str(parquet_path), *filter_params, query_limit]

            if job.export_format == ExportFormat.CSV:
                return render_duckdb_query_to_csv_file(
                    conn,
                    sql,
                    params,
                    columns=cols,
                    output_path=output_path,
                    max_rows=cap,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                    timeout_seconds=settings.EXPORT_EXECUTION_TIMEOUT_SECONDS,
                )
            if job.export_format == ExportFormat.XLSX:
                meta_pairs = [
                    ("Dataset", source.dataset.name),
                    ("Version Number", source.version.version_number),
                    (
                        "Cleaning Run ID",
                        str(source.cleaning_run.id) if source.cleaning_run else "None",
                    ),
                    ("Source Checksum", source.source_checksum_sha256),
                    ("Selected Columns", ", ".join(cols)),
                ]
                return render_duckdb_query_to_xlsx_file(
                    conn,
                    sql,
                    params,
                    columns=cols,
                    metadata_rows=meta_pairs,
                    output_path=output_path,
                    max_rows=cap,
                    max_bytes=settings.EXPORT_MAX_BYTES,
                    timeout_seconds=settings.EXPORT_EXECUTION_TIMEOUT_SECONDS,
                )

            # PDF for bounded tabular dataset rows
            raw_rows = execute_duckdb_fetchall(
                conn,
                sql,
                params,
                timeout_seconds=settings.EXPORT_EXECUTION_TIMEOUT_SECONDS,
            )
            if len(raw_rows) > cap:
                raise AppError(
                    f"PDF tabular dataset export is bounded to {cap} rows; use CSV or XLSX "
                    "for larger extracts.",
                    code="EXPORT_LIMIT_EXCEEDED",
                    status_code=422,
                )
            pdf_sec = [
                {
                    "title": f"Dataset Extract ({len(raw_rows)} rows)",
                    "headers": cols,
                    "rows": [list(r) for r in raw_rows],
                }
            ]
            meta_pairs = [
                ("Dataset", source.dataset.name),
                ("Version Number", source.version.version_number),
                ("Source Checksum", source.source_checksum_sha256),
                ("Row Count", len(raw_rows)),
            ]
            return render_pdf_report_file(
                output_path,
                title=str(job.report_title or source.dataset.name),
                subtitle=req.report_description,
                metadata_rows=meta_pairs,
                sections=pdf_sec,
                orientation=req.pdf_options.orientation,
                page_size=req.pdf_options.page_size,
                max_pages=settings.EXPORT_MAX_PDF_PAGES,
                max_table_rows=cap,
                max_bytes=settings.EXPORT_MAX_BYTES,
            )
