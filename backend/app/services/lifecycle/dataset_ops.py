"""Atomic Phase 8 dataset versioning, promotion, rollback, archival, deletion & lineage service."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.dataset_lifecycle_event import DatasetLifecycleEvent
from app.models.enums import (
    DashboardStatus,
    DatasetStatus,
    LifecycleEventType,
    ProjectRole,
    VersionLifecycleStatus,
    VersionProcessingStatus,
)
from app.repositories.dashboard_repository import DashboardRepository
from app.repositories.dataset_lifecycle_repository import DatasetLifecycleRepository
from app.repositories.dataset_repository import DatasetRepository
from app.schemas.dashboard_customization import DashboardConfigurationPatchRequest
from app.schemas.dataset_lifecycle import (
    DatasetArchiveRequest,
    DatasetRestoreRequest,
    DraftSourceRebindRequest,
)
from app.services.dashboard_service import (
    DashboardService,
    _bump_dashboard_version_atomic,
    _commit_dashboard_transaction,
    _create_revision_record,
)
from app.services.dashboard_validation_service import validate_proposed_dashboard_configuration
from app.services.lifecycle.helpers import (
    _collect_dependencies_internal,
    _resolve_dataset_access,
)
from app.services.permission_service import (
    ActorIdentity,
    ProjectPermission,
)
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend


class _LifecycleDatasetOpsMixin:
    @staticmethod
    def archive_dataset(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        request: DatasetArchiveRequest,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db,
            actor,
            dataset_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
            expected_lifecycle_revision=request.expected_lifecycle_revision,
        )
        if dataset.status == DatasetStatus.ARCHIVED:
            raise ConflictError(
                "Dataset is already archived.",
                details={"code": "DATASET_ARCHIVED"},
            )

        now = datetime.now(UTC)
        prev_state = {
            "status": dataset.status.value,
            "active_version_id": str(dataset.active_version_id)
            if dataset.active_version_id
            else None,
        }
        dataset.status = DatasetStatus.ARCHIVED
        dataset.archived_at = now
        dataset.archived_by = actor.user_id
        dataset.lifecycle_revision += 1

        deps = _collect_dependencies_internal(
            db, dataset=dataset, version_id=None, hide_drafts=False
        )
        deps["dataset_status"] = DatasetStatus.ARCHIVED
        event = DatasetLifecycleEvent(
            id=uuid.uuid4(),
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=dataset.active_version_id,
            event_type=LifecycleEventType.DATASET_ARCHIVED,
            actor_id=actor.user_id,
            reason=request.reason or "Archived dataset",
            previous_state=prev_state,
            resulting_state={
                "status": DatasetStatus.ARCHIVED.value,
                "active_version_id": str(dataset.active_version_id)
                if dataset.active_version_id
                else None,
            },
            metadata_json={"dependency_summary": deps["summary"]},
        )
        DatasetLifecycleRepository.create_event(db, event)
        db.commit()
        db.refresh(dataset)
        return {
            "dataset_id": dataset.id,
            "status": dataset.status,
            "lifecycle_revision": dataset.lifecycle_revision,
            "archived_at": now,
            "event_id": event.id,
            "active_version_preserved": dataset.active_version_id,
            "dependencies": deps,
        }

    @staticmethod
    def restore_dataset(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dataset_id: uuid.UUID,
        request: DatasetRestoreRequest,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db,
            actor,
            dataset_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
            expected_lifecycle_revision=request.expected_lifecycle_revision,
        )
        if dataset.status != DatasetStatus.ARCHIVED:
            raise ConflictError(
                "Dataset is not archived and cannot be restored.",
                details={"code": "DATASET_NOT_ARCHIVED"},
            )

        warnings: list[str] = []
        active_valid = True
        preserved_active = dataset.active_version_id
        prev_state = {
            "status": dataset.status.value,
            "active_version_id": str(preserved_active) if preserved_active else None,
        }

        if preserved_active is not None:
            active_ver = DatasetRepository.get_version_in_dataset(
                db,
                workspace_id=dataset.workspace_id,
                project_id=dataset.project_id,
                dataset_id=dataset.id,
                version_id=preserved_active,
                for_update=True,
            )
            if (
                active_ver is None
                or active_ver.lifecycle_status != VersionLifecycleStatus.ACTIVE
                or not active_ver.raw_storage_key
                or not active_ver.analytical_storage_key
                or not storage.exists(active_ver.raw_storage_key)
                or not storage.exists(active_ver.analytical_storage_key)
                or storage.get_metadata(active_ver.raw_storage_key).sha256
                != active_ver.checksum_sha256
            ):
                active_valid = False
                dataset.active_version_id = None
                if (
                    active_ver is not None
                    and active_ver.lifecycle_status == VersionLifecycleStatus.ACTIVE
                ):
                    active_ver.lifecycle_status = VersionLifecycleStatus.ARCHIVED
                warnings.append(
                    "Previously active version artifacts failed revalidation upon restoration; "
                    "active pointer cleared cleanly."
                )

        dataset.status = DatasetStatus.ACTIVE
        dataset.archived_at = None
        dataset.archived_by = None
        dataset.lifecycle_revision += 1

        event = DatasetLifecycleEvent(
            id=uuid.uuid4(),
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            version_id=dataset.active_version_id,
            event_type=LifecycleEventType.DATASET_RESTORED,
            actor_id=actor.user_id,
            reason=request.reason or "Restored dataset to ACTIVE status",
            previous_state=prev_state,
            resulting_state={
                "status": DatasetStatus.ACTIVE.value,
                "active_version_id": str(dataset.active_version_id)
                if dataset.active_version_id
                else None,
            },
            metadata_json={"active_version_valid": active_valid, "warnings": warnings},
        )
        DatasetLifecycleRepository.create_event(db, event)
        db.commit()
        db.refresh(dataset)
        return {
            "dataset_id": dataset.id,
            "status": dataset.status,
            "lifecycle_revision": dataset.lifecycle_revision,
            "active_version_id": dataset.active_version_id,
            "active_version_valid": active_valid,
            "warnings": warnings,
            "event_id": event.id,
        }

    @staticmethod
    def evaluate_retention(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        dataset_id: uuid.UUID,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db, actor, dataset_id, ProjectPermission.MANAGE_PROJECT_SETTINGS
        )
        deps = _collect_dependencies_internal(
            db, dataset=dataset, version_id=None, hide_drafts=False
        )
        eligible = bool(settings.DATASET_ALLOW_DESTRUCTIVE_DELETE and deps["safe_to_delete"])
        if eligible:
            rec = "delete_eligible"
        elif dataset.status != DatasetStatus.ARCHIVED:
            rec = "archive"
        else:
            rec = "preserve"
        return {
            "dataset_id": dataset.id,
            "dataset_status": dataset.status,
            "destructive_delete_enabled": settings.DATASET_ALLOW_DESTRUCTIVE_DELETE,
            "eligible_for_permanent_delete": eligible,
            "recommended_action": rec,
            "blocking_reasons": deps["blocking_reasons"],
            "dependencies": deps,
        }

    @staticmethod
    def delete_dataset(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        dataset_id: uuid.UUID,
    ) -> dict[str, Any]:
        dataset, _ctx = _resolve_dataset_access(
            db,
            actor,
            dataset_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
        )
        if not settings.DATASET_ALLOW_DESTRUCTIVE_DELETE:
            raise ForbiddenError(
                "Destructive dataset deletion is disabled by retention policy; use dataset "
                "archival instead.",
                details={"code": "DESTRUCTIVE_DELETION_DISABLED"},
            )

        deps = _collect_dependencies_internal(
            db, dataset=dataset, version_id=None, hide_drafts=False
        )
        if not deps["safe_to_delete"]:
            # Persist blocked outcome cleanly without breaking history
            DatasetLifecycleRepository.create_event(
                db,
                DatasetLifecycleEvent(
                    id=uuid.uuid4(),
                    workspace_id=dataset.workspace_id,
                    project_id=dataset.project_id,
                    dataset_id=dataset.id,
                    version_id=dataset.active_version_id,
                    event_type=LifecycleEventType.DATASET_DELETION_BLOCKED,
                    actor_id=actor.user_id,
                    reason="Deletion blocked due to existing dependencies or audit lineage",
                    previous_state={"status": dataset.status.value},
                    resulting_state={"status": dataset.status.value},
                    metadata_json={"blocking_reasons": deps["blocking_reasons"]},
                ),
            )
            db.commit()
            raise ConflictError(
                "Dataset cannot be permanently deleted because dependent records or immutable "
                "lineage history exist.",
                details={
                    "code": "DATASET_HAS_DEPENDENCIES",
                    "blocking_reasons": deps["blocking_reasons"],
                },
            )

        return {
            "dataset_id": dataset.id,
            "deleted": False,
            "action_taken": "preserved",
            "message": "Dataset history preserved; archive instead.",
        }

    @staticmethod
    def list_lifecycle_events(
        db: Session,
        actor: ActorIdentity,
        dataset_id: uuid.UUID,
        *,
        event_type: LifecycleEventType | None = None,
        version_id: uuid.UUID | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[DatasetLifecycleEvent], int]:
        dataset, ctx = _resolve_dataset_access(
            db, actor, dataset_id, ProjectPermission.MANAGE_DATASET_VERSIONS
        )
        if ctx.effective_project_role == ProjectRole.VIEWER:
            raise ForbiddenError("Viewers cannot access dataset lifecycle audit history.")
        return DatasetLifecycleRepository.list_events(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            event_type=event_type,
            version_id=version_id,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def rebind_draft_dashboard_sources(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DraftSourceRebindRequest,
    ) -> dict[str, Any]:
        """Explicitly rebind selected draft dashboard widgets cleanly via Phase 7 validation."""
        dash = DashboardRepository.get_dashboard_by_id(
            db, dashboard_id, for_update=True, include_widgets=True
        )
        if dash is None:
            raise NotFoundError("Dashboard not found.")

        ctx = resolve_project_access(
            db,
            actor,
            dash.project_id,
            expected_workspace_id=dash.workspace_id,
            permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
        )
        if dash.status == DashboardStatus.ARCHIVED:
            raise ConflictError(
                "Archived dashboards cannot rebind sources.",
                details={"code": "DASHBOARD_ARCHIVED"},
            )
        if request.expected_version is not None and dash.version_number != request.expected_version:
            raise ConflictError(
                "Dashboard was modified concurrently; refresh latest version_number.",
                details={
                    "code": "OPTIMISTIC_LOCK_CONFLICT",
                    "expected_version": request.expected_version,
                    "current_version": dash.version_number,
                },
            )

        ds = DatasetRepository.get_dataset_in_project(
            db,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            dataset_id=request.dataset_id,
        )
        if ds is None:
            raise NotFoundError("Target dataset not found in dashboard project.")
        if ds.status != DatasetStatus.ACTIVE:
            raise ConflictError(
                "Cannot rebind draft dashboard widgets to an archived dataset.",
                details={"code": "ARCHIVED_DATASET_SOURCE"},
            )

        target_ver = DatasetRepository.get_version_in_dataset(
            db,
            workspace_id=ds.workspace_id,
            project_id=ds.project_id,
            dataset_id=ds.id,
            version_id=request.target_version_id,
        )
        if target_ver is None:
            raise NotFoundError("Target version not found in dataset.")
        if target_ver.processing_status != VersionProcessingStatus.COMPLETED:
            raise ConflictError(
                "Target version has not completed processing.",
                details={"code": "VERSION_NOT_ELIGIBLE"},
            )
        if target_ver.lifecycle_status == VersionLifecycleStatus.ARCHIVED:
            raise ConflictError(
                "Cannot rebind draft widgets to an archived dataset version.",
                details={"code": "VERSION_NOT_ELIGIBLE"},
            )

        target_set = set(request.widget_ids) if request.widget_ids is not None else None
        widget_updates: list[dict[str, Any]] = []
        rebound_ids: list[str] = []
        for w in dash.widgets:
            if w.dataset_id != ds.id:
                continue
            if target_set is not None and w.id not in target_set:
                continue
            allowed_cols = list((w.data_source_config or {}).get("allowed_filter_columns") or [])
            widget_updates.append(
                {
                    "widget_id": w.id,
                    "data_source": {
                        "dataset_id": str(ds.id),
                        "dataset_version_id": str(target_ver.id),
                        "cleaning_run_id": (
                            str(request.target_cleaning_run_id)
                            if request.target_cleaning_run_id
                            else None
                        ),
                        "allowed_filter_columns": allowed_cols,
                    },
                }
            )
            rebound_ids.append(str(w.id))

        if target_set is not None:
            found_wids = {w.id for w in dash.widgets}
            missing = target_set - found_wids
            if missing:
                raise NotFoundError("One or more widget_ids do not belong to this dashboard.")

        if not widget_updates:
            raise ValidationError(
                "No matching draft widgets found on this dashboard to rebind.",
                details={"code": "NO_REBIND_TARGETS"},
            )

        patch = DashboardConfigurationPatchRequest(
            widget_updates=widget_updates,
            change_summary=request.change_summary,
            expected_version=dash.version_number,
        )
        sim = validate_proposed_dashboard_configuration(
            db,
            actor,
            settings,
            storage,
            dashboard=dash,
            widgets=list(dash.widgets),
            patch=patch,
            strict_raise=True,
        )
        sim_by_id = {sw["id"]: sw for sw in sim.widgets}
        for w in dash.widgets:
            sw = sim_by_id[w.id]
            w.dataset_version_id = sw["dataset_version_id"]
            w.cleaning_run_id = sw["cleaning_run_id"]
            w.expected_source_checksum = sw["expected_source_checksum"]
            w.data_source_config = sw["data_source_config"]
            w.configuration = sw["configuration"]
            w.display_options = sw["display_options"]

        _bump_dashboard_version_atomic(db, dash, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dash,
            list(dash.widgets),
            actor_id=actor.user_id,
            change_summary=request.change_summary,
        )
        DatasetLifecycleRepository.create_event(
            db,
            DatasetLifecycleEvent(
                id=uuid.uuid4(),
                workspace_id=ds.workspace_id,
                project_id=ds.project_id,
                dataset_id=ds.id,
                version_id=target_ver.id,
                event_type=LifecycleEventType.DRAFT_SOURCE_REBOUND,
                actor_id=actor.user_id,
                reason=request.change_summary,
                previous_state={"dashboard_id": str(dash.id)},
                resulting_state={
                    "dashboard_id": str(dash.id),
                    "target_version_id": str(target_ver.id),
                    "target_version_number": target_ver.version_number,
                },
                metadata_json={"rebound_widget_ids": rebound_ids},
            ),
        )
        _commit_dashboard_transaction(db)
        db.refresh(dash)
        return DashboardService._format_dashboard_detail(
            dash, list(dash.widgets), serving_snapshot="draft"
        )
