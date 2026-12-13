"""Deterministic, non-destructive DuckDB cleaning preview and persistence engine."""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.dataset_cleaning_run import DatasetCleaningRun
from app.models.enums import (
    CleaningRunStatus,
    DatasetStatus,
    ProjectRole,
    VersionLifecycleStatus,
)
from app.repositories.dataset_repository import DatasetRepository
from app.repositories.profiling_repository import ProfilingRepository
from app.schemas.cleaning import (
    CleaningRequest,
)
from app.services.cleaning.pipeline import (
    _canonical_config_hash,
    _execute_cleaning_pipeline,
    _resolve_source_version,
)
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend, build_tenant_storage_key
from app.utils.duckdb_helpers import (
    duckdb_connection,
    materialized_storage_file,
    to_json_scalar,
)

logger = logging.getLogger(__name__)

_PREVIEW_SAMPLE_LIMIT = 20
_ROW_ID_COL = "__analytics_internal_row_id__"
_NUMERIC_TYPES = frozenset(
    {"BIGINT", "INTEGER", "SMALLINT", "TINYINT", "HUGEINT", "DOUBLE", "FLOAT", "DECIMAL"}
)
_STRING_BOOL_TRUE = "('true', 't', 'yes', 'y', '1')"
_STRING_BOOL_FALSE = "('false', 'f', 'no', 'n', '0')"




class CleaningService:
    """Preview, non-destructive execution, and inspection of dataset cleaning pipelines."""

    @staticmethod
    def preview_cleaning(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        version_id: uuid.UUID,
        request: CleaningRequest,
    ) -> dict[str, Any]:
        version = _resolve_source_version(
            db, actor, dataset_id, version_id, ProjectPermission.CLEAN_DATASET
        )
        with materialized_storage_file(
            storage,
            version.analytical_storage_key or "",
            settings.CSV_TEMP_DIR,
        ) as parquet_path:
            result = _execute_cleaning_pipeline(
                parquet_path,
                version,
                request.operations,
                settings.CSV_TEMP_DIR,
                output_parquet_path=None,
            )
        return {
            "dataset_id": version.dataset_id,
            "source_version_id": version.id,
            "summary": result["summary"],
            "output_schema": result["output_schema"],
            "sample_rows": result["sample_rows"],
        }

    @staticmethod
    def apply_cleaning(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        version_id: uuid.UUID,
        request: CleaningRequest,
    ) -> DatasetCleaningRun:
        version = _resolve_source_version(
            db, actor, dataset_id, version_id, ProjectPermission.CLEAN_DATASET
        )
        if version.dataset.status != DatasetStatus.ACTIVE:
            raise ConflictError(
                "Archived datasets cannot create new cleaning runs.",
                details={"code": "DATASET_ARCHIVED"},
            )
        if version.lifecycle_status == VersionLifecycleStatus.ARCHIVED:
            raise ConflictError(
                "Archived dataset versions cannot create new cleaning runs.",
                details={"code": "VERSION_NOT_ELIGIBLE"},
            )
        canonical_config, config_hash = _canonical_config_hash(request.operations)

        if request.idempotency_key is not None:
            existing_idem = ProfilingRepository.get_cleaning_run_by_idempotency(
                db,
                workspace_id=version.workspace_id,
                project_id=version.project_id,
                dataset_id=version.dataset_id,
                source_version_id=version.id,
                idempotency_key=request.idempotency_key,
            )
            if existing_idem is not None:
                if existing_idem.config_hash != config_hash:
                    raise ConflictError(
                        "Idempotency key was already used with a different cleaning configuration.",
                        details={"code": "IDEMPOTENCY_KEY_CONFLICT"},
                    )
                if existing_idem.status in (
                    CleaningRunStatus.PENDING,
                    CleaningRunStatus.PROCESSING,
                ):
                    raise ConflictError(
                        "A cleaning run with this idempotency key is already in progress."
                    )
                if existing_idem.status == CleaningRunStatus.COMPLETED:
                    return existing_idem

        active_dup = ProfilingRepository.get_active_cleaning_run_for_config(
            db,
            source_version_id=version.id,
            config_hash=config_hash,
        )
        if active_dup is not None:
            raise ConflictError(
                "A cleaning run with this configuration is already executing on this version.",
                details={"code": "CONCURRENT_CLEANING_RUN", "run_id": str(active_dup.id)},
            )

        run = DatasetCleaningRun(
            id=uuid.uuid4(),
            workspace_id=version.workspace_id,
            project_id=version.project_id,
            dataset_id=version.dataset_id,
            source_version_id=version.id,
            status=CleaningRunStatus.PROCESSING,
            config_hash=config_hash,
            idempotency_key=request.idempotency_key,
            cleaning_config=canonical_config,
            input_row_count=version.row_count,
            input_column_count=version.column_count,
            started_at=datetime.now(UTC),
            created_by=actor.user_id,
        )
        try:
            ProfilingRepository.create_cleaning_run(db, run)
            db.commit()
            db.refresh(run)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(
                "Conflicting or concurrent cleaning run detected for this dataset version.",
                details={"code": "CONCURRENT_CLEANING_RUN"},
            ) from exc

        output_temp_parquet = settings.CSV_TEMP_DIR / f"cleaned_{run.id.hex}.parquet"
        persisted_output_key: str | None = None

        try:
            with materialized_storage_file(
                storage,
                version.analytical_storage_key or "",
                settings.CSV_TEMP_DIR,
            ) as source_parquet_path:
                exec_result = _execute_cleaning_pipeline(
                    source_parquet_path,
                    version,
                    request.operations,
                    settings.CSV_TEMP_DIR,
                    output_parquet_path=output_temp_parquet,
                )

            summary = exec_result["summary"]
            if not summary["safe_to_apply"]:
                err_msg = "; ".join(summary["errors"]) or "Cleaning validation failed."
                run.status = CleaningRunStatus.FAILED
                run.cleaning_summary = summary
                run.error_code = "TYPE_CONVERSION_FAILED"
                run.error_message = err_msg
                run.completed_at = datetime.now(UTC)
                db.commit()
                raise ValidationError(
                    err_msg,
                    details={
                        "code": "TYPE_CONVERSION_FAILED",
                        "run_id": str(run.id),
                        "conversion_failures": summary["conversion_failures"],
                    },
                )

            target_key = build_tenant_storage_key(
                str(version.workspace_id),
                str(version.project_id),
                "datasets",
                str(version.dataset_id),
                "versions",
                str(version.id),
                "cleaned",
                str(run.id),
                "cleaned.parquet",
            )

            with output_temp_parquet.open("rb") as pq_stream:
                obj_meta = storage.save_stream(
                    target_key,
                    pq_stream,
                    content_type="application/vnd.apache.parquet",
                    overwrite=False,
                )
            persisted_output_key = target_key

            run.status = CleaningRunStatus.COMPLETED
            run.cleaning_summary = summary
            run.input_row_count = summary["before_rows"]
            run.input_column_count = summary["before_columns"]
            run.output_row_count = summary["after_rows"]
            run.output_column_count = summary["after_columns"]
            run.output_file_size = obj_meta.size_bytes
            run.output_checksum_sha256 = obj_meta.sha256
            run.output_storage_key = target_key
            run.output_schema_metadata = {
                "columns": exec_result["output_schema"],
                "analytical_format": "parquet",
            }
            run.completed_at = datetime.now(UTC)
            db.commit()
            db.refresh(run)
            return run
        except ValidationError as exc:
            if db.in_transaction():
                db.rollback()
            if run.status != CleaningRunStatus.FAILED:
                err_code = (
                    str(exc.details.get("code"))
                    if isinstance(exc.details, dict) and exc.details.get("code")
                    else "CLEANING_VALIDATION_FAILED"
                )
                run.status = CleaningRunStatus.FAILED
                run.error_code = err_code[:64]
                run.error_message = exc.message[:500]
                run.completed_at = datetime.now(UTC)
                db.add(run)
                db.commit()
            raise
        except Exception as exc:
            logger.exception("Cleaning apply failed for run %s", run.id)
            if db.in_transaction():
                db.rollback()
            if persisted_output_key is not None:
                try:
                    storage.delete(persisted_output_key)
                except Exception:
                    logger.warning(
                        "Failed deleting partial cleaned artifact for run %s",
                        run.id,
                    )
            try:
                run.status = CleaningRunStatus.FAILED
                run.error_code = "CLEANING_EXECUTION_FAILED"
                run.error_message = str(exc)[:500]
                run.completed_at = datetime.now(UTC)
                db.add(run)
                db.commit()
            except Exception:
                db.rollback()
            raise
        finally:
            output_temp_parquet.unlink(missing_ok=True)

    @staticmethod
    def list_cleaning_runs(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        *,
        source_version_id: uuid.UUID | None = None,
        status: CleaningRunStatus | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[DatasetCleaningRun], int]:
        dataset = DatasetRepository.get_dataset_by_id(db, dataset_id)
        if dataset is None:
            raise NotFoundError("Dataset not found.")
        context = resolve_project_access(
            db,
            actor,
            dataset.project_id,
            expected_workspace_id=dataset.workspace_id,
            permission=ProjectPermission.INSPECT_DATA,
        )
        completed_only = context.effective_project_role == ProjectRole.VIEWER
        return ProfilingRepository.list_cleaning_runs(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            source_version_id=source_version_id,
            status=status,
            completed_only=completed_only,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def get_cleaning_run(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        run_id: uuid.UUID,
    ) -> DatasetCleaningRun:
        dataset = DatasetRepository.get_dataset_by_id(db, dataset_id)
        if dataset is None:
            raise NotFoundError("Dataset not found.")
        context = resolve_project_access(
            db,
            actor,
            dataset.project_id,
            expected_workspace_id=dataset.workspace_id,
            permission=ProjectPermission.INSPECT_DATA,
        )
        run = ProfilingRepository.get_cleaning_run_by_id(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            run_id=run_id,
        )
        if run is None:
            raise NotFoundError("Cleaning run not found for this dataset.")
        if (
            context.effective_project_role == ProjectRole.VIEWER
            and run.status != CleaningRunStatus.COMPLETED
        ):
            raise ForbiddenError("Viewers can inspect completed cleaning runs only.")
        return run

    @staticmethod
    def get_cleaning_run_rows(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        run_id: uuid.UUID,
        *,
        limit: int = 20,
        offset: int = 0,
    ) -> dict[str, Any]:
        run = CleaningService.get_cleaning_run(db, actor, dataset_id, run_id)
        if run.status != CleaningRunStatus.COMPLETED or not run.output_storage_key:
            raise ConflictError("Cleaned data is only available for completed cleaning runs.")

        with materialized_storage_file(
            storage,
            run.output_storage_key,
            settings.CSV_TEMP_DIR,
        ) as pq_path:
            with duckdb_connection(settings.CSV_TEMP_DIR) as conn:
                describe_rows = conn.execute(
                    "DESCRIBE SELECT * FROM read_parquet(?)",
                    [str(pq_path)],
                ).fetchall()
                cols = [str(r[0]) for r in describe_rows]
                raw_rows = conn.execute(
                    "SELECT * FROM read_parquet(?) LIMIT ? OFFSET ?",
                    [str(pq_path), limit, offset],
                ).fetchall()
                rows = [
                    {cols[idx]: to_json_scalar(raw_row[idx]) for idx in range(len(cols))}
                    for raw_row in raw_rows
                ]
        return {
            "run_id": run.id,
            "dataset_id": run.dataset_id,
            "source_version_id": run.source_version_id,
            "total_rows": int(run.output_row_count or 0),
            "limit": limit,
            "offset": offset,
            "columns": cols,
            "rows": rows,
        }
