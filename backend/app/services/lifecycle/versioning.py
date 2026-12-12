"""Atomic Phase 8 dataset versioning, promotion, rollback, archival, deletion & lineage service."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.models.dataset import Dataset
from app.models.dataset_lifecycle_event import DatasetLifecycleEvent
from app.models.dataset_version import DatasetVersion
from app.models.enums import (
    DashboardStatus,
    DatasetStatus,
    LifecycleEventType,
    ProjectRole,
    VersionLifecycleStatus,
    VersionProcessingStatus,
)
from app.repositories.dataset_lifecycle_repository import DatasetLifecycleRepository
from app.repositories.dataset_repository import DatasetRepository
from app.repositories.profiling_repository import ProfilingRepository
from app.schemas.dataset_lifecycle import (
    VersionArchiveRequest,
    VersionPromotionRequest,
    VersionRollbackRequest,
)
from app.services.lifecycle.helpers import (
    _build_validation_report,
    _collect_dependencies_internal,
    _resolve_dataset_access,
)
from app.services.permission_service import (
    ActorIdentity,
    ProjectPermission,
)
from app.storage.base import StorageBackend


class _LifecycleVersioningMixin:
    @staticmethod
    def get_active_version(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db, actor, dataset_id, ProjectPermission.INSPECT_DATA
        )
        active_ver = None
        if dataset.active_version_id is not None:
            active_ver = DatasetRepository.get_version_in_dataset(
                db,
                workspace_id=dataset.workspace_id,
                project_id=dataset.project_id,
                dataset_id=dataset.id,
                version_id=dataset.active_version_id,
            )

        last_evt = DatasetLifecycleRepository.get_latest_activation_event(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
        )
        prev_id = None
        prev_num = None
        if last_evt and last_evt.previous_state.get("active_version_id"):
            prev_id = uuid.UUID(str(last_evt.previous_state["active_version_id"]))
            prev_num = last_evt.previous_state.get("active_version_number")

        return {
            "dataset_id": dataset.id,
            "dataset_status": dataset.status,
            "lifecycle_revision": dataset.lifecycle_revision,
            "has_active_version": active_ver is not None,
            "active_version": active_ver,
            "previous_active_version_id": prev_id,
            "previous_active_version_number": prev_num,
        }

    @staticmethod
    def _activate_version(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        *,
        dataset_id: uuid.UUID,
        target_version_id: uuid.UUID,
        operation: str,
        reason: str | None,
        expected_lifecycle_revision: int | None,
        require_profile: bool | None = None,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db,
            actor,
            dataset_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
            expected_lifecycle_revision=expected_lifecycle_revision,
        )
        if dataset.status != DatasetStatus.ACTIVE:
            raise ConflictError(
                f"Cannot {operation} version on an archived dataset.",
                details={"code": "DATASET_ARCHIVED"},
            )

        target = DatasetRepository.get_version_in_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=target_version_id,
            for_update=True,
        )
        if target is None:
            raise NotFoundError("Requested version not found in this dataset.")

        if target.lifecycle_status == VersionLifecycleStatus.ACTIVE:
            raise ConflictError(
                f"Version v{target.version_number} is already the active version.",
                details={"code": "ACTIVE_VERSION_CONFLICT"},
            )
        if target.processing_status != VersionProcessingStatus.COMPLETED:
            raise ConflictError(
                f"Cannot {operation} version v{target.version_number} in processing status "
                f"'{target.processing_status.value}'.",
                details={"code": "VERSION_NOT_ELIGIBLE"},
            )
        if target.lifecycle_status not in (
            VersionLifecycleStatus.READY,
            VersionLifecycleStatus.SUPERSEDED,
        ):
            raise ValidationError(
                f"Version v{target.version_number} lifecycle status "
                f"'{target.lifecycle_status.value}' is not eligible for {operation}.",
                details={"code": "INVALID_VERSION_TRANSITION"},
            )

        validation, warning_msgs = _build_validation_report(
            db,
            settings,
            storage,
            dataset=dataset,
            version=target,
            require_profile_override=require_profile,
        )
        if not validation["eligible"]:
            raise ValidationError(
                f"Version v{target.version_number} failed pre-{operation} validation checks.",
                details={"code": "VERSION_NOT_ELIGIBLE", "validation": validation},
            )

        prev_active = DatasetRepository.get_active_version_in_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            for_update=True,
        )
        expected_rev = dataset.lifecycle_revision
        now = datetime.now(UTC)
        prev_state = {
            "active_version_id": str(prev_active.id) if prev_active else None,
            "active_version_number": prev_active.version_number if prev_active else None,
            "target_version_lifecycle": target.lifecycle_status.value,
        }
        event_type = (
            LifecycleEventType.VERSION_PROMOTED
            if operation == "promote"
            else LifecycleEventType.VERSION_ROLLED_BACK
        )

        # Report drafts bound to other versions cleanly WITHOUT modifying or rebinding them
        widget_pairs = DatasetLifecycleRepository.list_widget_bindings_with_dashboards(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
        )
        affected_by_dash: dict[uuid.UUID, dict[str, Any]] = {}
        for w, dash in widget_pairs:
            if w.dataset_version_id != target.id and dash.status != DashboardStatus.ARCHIVED:
                item = affected_by_dash.setdefault(
                    dash.id,
                    {
                        "dashboard_id": dash.id,
                        "name": dash.name,
                        "status": dash.status.value,
                        "widget_count": 0,
                        "bound_version_ids": set(),
                    },
                )
                item["widget_count"] += 1
                if w.dataset_version_id is not None:
                    item["bound_version_ids"].add(w.dataset_version_id)

        affected_list = [
            {**v, "bound_version_ids": sorted(v["bound_version_ids"], key=str)}
            for v in affected_by_dash.values()
        ]

        try:
            cas = db.execute(
                update(Dataset)
                .where(
                    Dataset.id == dataset.id,
                    Dataset.lifecycle_revision == expected_rev,
                )
                .values(
                    lifecycle_revision=expected_rev + 1,
                    active_version_id=None,
                    updated_at=now,
                )
            )
            if cas.rowcount != 1:
                db.rollback()
                raise ConflictError(
                    "Concurrent active version transition conflict; retry with latest state.",
                    details={"code": "LIFECYCLE_CONCURRENCY_CONFLICT"},
                )

            if prev_active is not None:
                prev_active.lifecycle_status = VersionLifecycleStatus.SUPERSEDED
                prev_active.superseded_at = now
                db.flush()

            target.lifecycle_status = VersionLifecycleStatus.ACTIVE
            target.promoted_at = now
            target.promoted_by = actor.user_id
            target.promotion_reason = reason
            dataset.active_version_id = target.id
            dataset.lifecycle_revision = expected_rev + 1

            event = DatasetLifecycleEvent(
                id=uuid.uuid4(),
                workspace_id=dataset.workspace_id,
                project_id=dataset.project_id,
                dataset_id=dataset.id,
                version_id=target.id,
                event_type=event_type,
                actor_id=actor.user_id,
                reason=reason or f"{operation.title()}d version v{target.version_number} to ACTIVE",
                previous_state=prev_state,
                resulting_state={
                    "active_version_id": str(target.id),
                    "active_version_number": target.version_number,
                    "target_version_lifecycle": target.lifecycle_status.value,
                    "previous_version_lifecycle": (
                        prev_active.lifecycle_status.value if prev_active else None
                    ),
                },
                metadata_json={
                    "checksum_sha256": target.checksum_sha256,
                    "warnings": warning_msgs,
                },
            )
            DatasetLifecycleRepository.create_event(db, event)
            db.commit()
            db.refresh(dataset)
            db.refresh(target)
            if prev_active is not None:
                db.refresh(prev_active)
        except (IntegrityError, OperationalError) as exc:
            db.rollback()
            raise ConflictError(
                "Concurrent active version transition conflict; retry with latest state.",
                details={"code": "LIFECYCLE_CONCURRENCY_CONFLICT"},
            ) from exc

        return {
            "event_id": event.id,
            "operation": operation,
            "dataset_id": dataset.id,
            "lifecycle_revision": dataset.lifecycle_revision,
            "previous_active_version": prev_active,
            "active_version": target,
            "validation": validation,
            "warnings": warning_msgs,
            "affected_draft_dashboards_count": len(affected_list),
            "affected_draft_dashboards": affected_list,
            "transitioned_at": now,
        }

    @classmethod
    def promote_version(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        version_id: uuid.UUID,
        request: VersionPromotionRequest,
    ) -> dict[str, Any]:
        return cls._activate_version(
            db,
            actor,
            settings,
            storage,
            dataset_id=dataset_id,
            target_version_id=version_id,
            operation="promote",
            reason=request.reason,
            expected_lifecycle_revision=request.expected_lifecycle_revision,
            require_profile=request.require_profile,
        )

    @classmethod
    def rollback_version(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        request: VersionRollbackRequest,
    ) -> dict[str, Any]:
        return cls._activate_version(
            db,
            actor,
            settings,
            storage,
            dataset_id=dataset_id,
            target_version_id=request.target_version_id,
            operation="rollback",
            reason=request.reason,
            expected_lifecycle_revision=request.expected_lifecycle_revision,
            require_profile=False,
        )

    @staticmethod
    def archive_version(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        version_id: uuid.UUID,
        request: VersionArchiveRequest,
    ) -> DatasetVersion:
        dataset, _ctx = _resolve_dataset_access(
            db,
            actor,
            dataset_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
            expected_lifecycle_revision=request.expected_lifecycle_revision,
        )
        version = DatasetRepository.get_version_in_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version_id,
            for_update=True,
        )
        if version is None:
            raise NotFoundError("Dataset version not found.")
        if (
            dataset.active_version_id == version.id
            or version.lifecycle_status == VersionLifecycleStatus.ACTIVE
        ):
            raise ConflictError(
                "Cannot archive the currently active version; promote another version first.",
                details={"code": "ACTIVE_VERSION_CONFLICT"},
            )
        if version.lifecycle_status == VersionLifecycleStatus.ARCHIVED:
            raise ConflictError(
                "Dataset version is already archived.",
                details={"code": "INVALID_VERSION_TRANSITION"},
            )

        deps = _collect_dependencies_internal(
            db, dataset=dataset, version_id=version.id, hide_drafts=False
        )
        if deps["published_dashboard_revisions"]:
            raise ConflictError(
                "Cannot archive a version referenced by published dashboard snapshots.",
                details={"code": "VERSION_IN_USE"},
            )

        prev_status = version.lifecycle_status.value
        now = datetime.now(UTC)
        version.lifecycle_status = VersionLifecycleStatus.ARCHIVED
        version.archived_at = now
        dataset.lifecycle_revision += 1

        DatasetLifecycleRepository.create_event(
            db,
            DatasetLifecycleEvent(
                id=uuid.uuid4(),
                workspace_id=dataset.workspace_id,
                project_id=dataset.project_id,
                dataset_id=dataset.id,
                version_id=version.id,
                event_type=LifecycleEventType.VERSION_ARCHIVED,
                actor_id=actor.user_id,
                reason=request.reason or f"Archived version v{version.version_number}",
                previous_state={"lifecycle_status": prev_status},
                resulting_state={"lifecycle_status": VersionLifecycleStatus.ARCHIVED.value},
                metadata_json={"artifacts_preserved": True},
            ),
        )
        db.commit()
        db.refresh(version)
        return version

    @staticmethod
    def get_version_lineage(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        version_id: uuid.UUID,
    ) -> dict[str, Any]:
        dataset, ctx = _resolve_dataset_access(
            db, actor, dataset_id, ProjectPermission.INSPECT_DATA
        )
        version = DatasetRepository.get_version_in_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version_id,
        )
        if version is None:
            raise NotFoundError("Dataset version not found in this dataset.")

        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        jobs, _total_jobs = DatasetRepository.list_jobs_for_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            limit=50,
            offset=0,
        )
        version_jobs = [
            {
                "id": j.id,
                "status": j.status.value,
                "progress": j.progress,
                "completed_at": j.completed_at,
                "created_at": j.created_at,
            }
            for j in jobs
            if j.dataset_version_id == version.id
        ]

        profile = ProfilingRepository.get_profile_by_version(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version.id,
        )
        runs = DatasetLifecycleRepository.list_cleaning_runs_for_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version.id,
        )
        analyses = DatasetLifecycleRepository.list_analyses_for_dataset(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version.id,
        )
        deps = _collect_dependencies_internal(
            db, dataset=dataset, version_id=version.id, hide_drafts=is_viewer
        )
        widget_pairs = DatasetLifecycleRepository.list_widget_bindings_with_dashboards(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=version.id,
        )

        visible_widgets: list[dict[str, Any]] = []
        redacted_drafts = 0
        for w, d in widget_pairs:
            if is_viewer and d.status != DashboardStatus.PUBLISHED:
                redacted_drafts += 1
                continue
            visible_widgets.append(
                {
                    "widget_id": w.id,
                    "widget_title": w.title,
                    "dashboard_id": d.id,
                    "dashboard_name": d.name,
                    "dashboard_status": d.status.value,
                    "cleaning_run_id": w.cleaning_run_id,
                }
            )

        missing_stages: list[str] = []
        if profile is None:
            missing_stages.append("profile")
        if not runs:
            missing_stages.append("cleaning_runs")
        if not analyses:
            missing_stages.append("analyses")
        if not visible_widgets and redacted_drafts == 0:
            missing_stages.append("dashboard_widgets")
        if not deps["published_dashboard_revisions"]:
            missing_stages.append("published_dashboard_revisions")

        return {
            "dataset_id": dataset.id,
            "version_id": version.id,
            "version_number": version.version_number,
            "lifecycle_status": version.lifecycle_status,
            "processing_status": version.processing_status.value,
            "raw_upload": {
                "original_filename": version.original_filename,
                "file_size": version.file_size,
                "checksum_sha256": version.checksum_sha256,
                "detected_encoding": version.detected_encoding,
                "detected_delimiter": version.detected_delimiter,
                "row_count": version.row_count,
                "column_count": version.column_count,
                "created_at": version.created_at,
                "created_by": version.created_by,
            },
            "processing_jobs": version_jobs,
            "profile": (
                {
                    "id": profile.id,
                    "status": profile.status.value,
                    "issue_count": profile.issue_count,
                    "missing_percentage": profile.missing_percentage,
                    "completed_at": profile.completed_at,
                }
                if profile is not None
                else None
            ),
            "cleaning_runs": [
                {
                    "id": r.id,
                    "status": r.status.value,
                    "output_row_count": r.output_row_count,
                    "output_column_count": r.output_column_count,
                    "output_checksum_sha256": r.output_checksum_sha256,
                    "completed_at": r.completed_at,
                }
                for r in runs
            ],
            "analyses": [
                {
                    "id": a.id,
                    "analysis_type": a.analysis_type.value,
                    "analysis_name": a.analysis_name,
                    "status": a.status.value,
                    "source_cleaning_run_id": a.source_cleaning_run_id,
                    "completed_at": a.completed_at,
                }
                for a in analyses
            ],
            "dashboard_widgets": visible_widgets,
            "published_dashboard_revisions": deps["published_dashboard_revisions"],
            "redacted_draft_widget_count": redacted_drafts,
            "missing_stages": missing_stages,
        }

    @staticmethod
    def get_dependencies(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        *,
        version_id: uuid.UUID | None = None,
    ) -> dict[str, Any]:
        dataset, ctx = _resolve_dataset_access(
            db, actor, dataset_id, ProjectPermission.INSPECT_DATA
        )
        if version_id is not None:
            v = DatasetRepository.get_version_in_dataset(
                db,
                workspace_id=dataset.workspace_id,
                project_id=dataset.project_id,
                dataset_id=dataset.id,
                version_id=version_id,
            )
            if v is None:
                raise NotFoundError("Dataset version not found in this dataset.")
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        return _collect_dependencies_internal(
            db,
            dataset=dataset,
            version_id=version_id,
            hide_drafts=is_viewer,
        )
