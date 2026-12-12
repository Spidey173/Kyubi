"""Atomic Phase 8 dataset versioning, promotion, rollback, archival, deletion & lineage service."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, NotFoundError
from app.models.dataset import Dataset
from app.models.dataset_version import DatasetVersion
from app.models.enums import (
    DashboardStatus,
    ProfileStatus,
    QualitySeverity,
)
from app.repositories.dataset_lifecycle_repository import DatasetLifecycleRepository
from app.repositories.dataset_repository import DatasetRepository
from app.repositories.profiling_repository import ProfilingRepository
from app.services.permission_service import (
    ActorIdentity,
    ProjectAccessContext,
    ProjectPermission,
)
from app.services.scoping_service import resolve_project_access
from app.storage.base import StorageBackend


def _resolve_dataset_access(
    db: Session,
    actor: ActorIdentity,
    dataset_id: uuid.UUID,
    permission: ProjectPermission,
    *,
    for_update: bool = False,
    expected_lifecycle_revision: int | None = None,
) -> tuple[Dataset, ProjectAccessContext]:
    dataset = DatasetRepository.get_dataset_by_id(db, dataset_id)
    if dataset is None:
        raise NotFoundError("Dataset not found.")

    context = resolve_project_access(
        db,
        actor,
        dataset.project_id,
        expected_workspace_id=dataset.workspace_id,
        permission=permission,
    )
    if for_update:
        locked = DatasetRepository.get_dataset_in_project(
            db,
            workspace_id=dataset.workspace_id,
            project_id=dataset.project_id,
            dataset_id=dataset.id,
            for_update=True,
        )
        if locked is None:
            raise ValueError("Expected locked to be set")
        dataset = locked

    if (
        expected_lifecycle_revision is not None
        and dataset.lifecycle_revision != expected_lifecycle_revision
    ):
        raise ConflictError(
            "Dataset lifecycle state changed concurrently; refresh to obtain latest revision.",
            details={
                "code": "LIFECYCLE_CONCURRENCY_CONFLICT",
                "expected_lifecycle_revision": expected_lifecycle_revision,
                "current_lifecycle_revision": dataset.lifecycle_revision,
            },
        )
    return dataset, context

def _build_validation_report(
    db: Session,
    settings: Settings,
    storage: StorageBackend,
    *,
    dataset: Dataset,
    version: DatasetVersion,
    require_profile_override: bool | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Run hard integrity/artifact/checksum checks and non-blocking profile quality warnings."""
    hard_failures: list[dict[str, str]] = []
    warnings_diag: list[dict[str, str]] = []
    info_diag: list[dict[str, str]] = []
    warning_msgs: list[str] = []

    raw_exists = bool(version.raw_storage_key and storage.exists(version.raw_storage_key))
    pq_exists = bool(
        version.analytical_storage_key and storage.exists(version.analytical_storage_key)
    )
    artifacts_present = raw_exists and pq_exists
    if not artifacts_present:
        raise ConflictError(
            f"Required source artifacts are missing for version v{version.version_number}.",
            details={
                "code": "VERSION_ARTIFACT_MISSING",
                "raw_exists": raw_exists,
                "analytical_exists": pq_exists,
            },
        )

    raw_meta = storage.get_metadata(version.raw_storage_key)
    checksum_verified = raw_meta.sha256 == version.checksum_sha256
    if not checksum_verified:
        raise ConflictError(
            f"Source artifact checksum mismatch for version v{version.version_number}.",
            details={
                "code": "VERSION_CHECKSUM_MISMATCH",
                "expected_checksum": version.checksum_sha256,
                "actual_checksum": raw_meta.sha256,
            },
        )
    storage.get_metadata(version.analytical_storage_key or "")

    if version.column_count is None or version.column_count <= 0:
        hard_failures.append(
            {
                "code": "NO_COLUMNS",
                "severity": "ERROR",
                "message": "Dataset version contains zero columns.",
            }
        )
    if version.row_count is None or version.row_count <= 0:
        hard_failures.append(
            {
                "code": "EMPTY_DATASET",
                "severity": "ERROR",
                "message": "Dataset version contains zero data rows and cannot be promoted.",
            }
        )

    profile = ProfilingRepository.get_profile_by_version(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version.id,
    )
    need_profile = (
        require_profile_override
        if require_profile_override is not None
        else settings.DATASET_PROMOTION_REQUIRE_PROFILE
    )

    if profile is None or profile.status != ProfileStatus.COMPLETED:
        msg = "Version has not been profiled yet; promoting based on schema ingestion metadata."
        if need_profile:
            hard_failures.append(
                {
                    "code": "PROFILE_REQUIRED_FOR_PROMOTION",
                    "severity": "ERROR",
                    "message": "Completed profile is required prior to version activation.",
                }
            )
        else:
            warnings_diag.append(
                {"code": "PROFILE_NOT_AVAILABLE", "severity": "WARNING", "message": msg}
            )
            warning_msgs.append(msg)
    else:
        info_diag.append(
            {
                "code": "PROFILE_COMPLETED",
                "severity": "INFO",
                "message": (
                    f"Profiled {profile.total_rows} rows across {profile.total_columns} columns "
                    f"({profile.missing_percentage}% missing cells)."
                ),
            }
        )
        for issue in profile.quality_issues or []:
            sev = str(issue.get("severity", "INFO"))
            icode = str(issue.get("issue_code", "QUALITY_ISSUE"))
            desc = str(issue.get("description", "Quality issue detected."))
            if sev == QualitySeverity.CRITICAL.value and icode == "EMPTY_DATASET":
                hard_failures.append({"code": icode, "severity": "ERROR", "message": desc})
            elif sev in (
                QualitySeverity.CRITICAL.value,
                QualitySeverity.HIGH.value,
                QualitySeverity.MEDIUM.value,
            ):
                warnings_diag.append({"code": icode, "severity": "WARNING", "message": desc})
                warning_msgs.append(f"[{sev}] {desc}")
            else:
                info_diag.append({"code": icode, "severity": "INFO", "message": desc})

    summary = {
        "eligible": len(hard_failures) == 0,
        "artifacts_present": artifacts_present,
        "checksum_verified": checksum_verified,
        "hard_failures": hard_failures,
        "warnings": warnings_diag,
        "info": info_diag,
    }
    return summary, warning_msgs

def _collect_dependencies_internal(
    db: Session,
    *,
    dataset: Dataset,
    version_id: uuid.UUID | None,
    hide_drafts: bool,
) -> dict[str, Any]:
    """Assemble batched dependencies without exposing draft titles/IDs to VIEWERs."""
    widget_pairs = DatasetLifecycleRepository.list_widget_bindings_with_dashboards(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version_id,
    )
    pub_pairs = DatasetLifecycleRepository.list_published_revisions_in_project(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
    )
    cleaning_runs = DatasetLifecycleRepository.list_cleaning_runs_for_dataset(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version_id,
    )
    analyses = DatasetLifecycleRepository.list_analyses_for_dataset(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version_id,
    )
    event_count = DatasetLifecycleRepository.count_events_for_dataset(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
    )
    export_jobs_count = DatasetLifecycleRepository.count_export_jobs_for_dataset(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version_id,
    )
    report_audit_count = DatasetLifecycleRepository.count_report_audit_events_for_dataset(
        db,
        workspace_id=dataset.workspace_id,
        project_id=dataset.project_id,
        dataset_id=dataset.id,
        version_id=version_id,
    )

    draft_by_dash: dict[uuid.UUID, dict[str, Any]] = {}
    all_dashboard_refs_count = len(widget_pairs)
    for w, d in widget_pairs:
        if d.status == DashboardStatus.DRAFT or d.status == DashboardStatus.PUBLISHED:
            entry = draft_by_dash.setdefault(
                d.id,
                {
                    "dashboard_id": d.id,
                    "name": d.name,
                    "status": d.status.value,
                    "widget_count": 0,
                    "bound_version_ids": set(),
                },
            )
            entry["widget_count"] += 1
            if w.dataset_version_id is not None:
                entry["bound_version_ids"].add(w.dataset_version_id)

    ds_str = str(dataset.id)
    ver_str = str(version_id) if version_id else None
    published_revs: list[dict[str, Any]] = []
    for rev, dash in pub_pairs:
        matched_vers: set[uuid.UUID] = set()
        for w_snap in rev.widgets_snapshot or []:
            if str(w_snap.get("dataset_id")) != ds_str:
                continue
            snap_vid = w_snap.get("dataset_version_id")
            if ver_str is not None and str(snap_vid) != ver_str:
                continue
            if snap_vid:
                matched_vers.add(uuid.UUID(str(snap_vid)))
        if matched_vers:
            published_revs.append(
                {
                    "dashboard_id": dash.id,
                    "dashboard_name": dash.name,
                    "revision_id": rev.id,
                    "revision_number": rev.revision_number,
                    "published_at": rev.published_at,
                    "bound_version_ids": sorted(matched_vers, key=str),
                }
            )

    draft_list: list[dict[str, Any]] = []
    redacted_drafts = 0
    for item in draft_by_dash.values():
        if hide_drafts and item["status"] != DashboardStatus.PUBLISHED.value:
            redacted_drafts += 1
            continue
        draft_list.append(
            {
                **item,
                "bound_version_ids": sorted(item["bound_version_ids"], key=str),
            }
        )

    is_target_active = (
        dataset.active_version_id is not None
        if version_id is None
        else (dataset.active_version_id == version_id)
    )
    blocking: list[str] = []
    if is_target_active:
        blocking.append("Active version pointer cannot be deleted while active.")
    if published_revs:
        blocking.append(
            f"Referenced by {len(published_revs)} immutable published dashboard revision(s)."
        )
    if all_dashboard_refs_count > 0:
        blocking.append(f"Referenced by {all_dashboard_refs_count} dashboard widget binding(s).")
    if cleaning_runs:
        blocking.append(f"Has {len(cleaning_runs)} cleaning run lineage record(s).")
    if analyses:
        blocking.append(f"Has {len(analyses)} persisted analytical result(s).")
    if version_id is None and event_count > 0:
        blocking.append(f"Dataset holds {event_count} immutable lifecycle audit event(s).")
    if export_jobs_count > 0:
        blocking.append(f"Referenced by {export_jobs_count} export job record(s).")
    if report_audit_count > 0:
        blocking.append(f"Dataset holds {report_audit_count} immutable report audit event(s).")

    return {
        "dataset_id": dataset.id,
        "dataset_status": dataset.status,
        "version_id": version_id,
        "has_active_version": dataset.active_version_id is not None,
        "safe_to_delete": len(blocking) == 0,
        "blocking_reasons": blocking,
        "summary": {
            "widget_bindings": all_dashboard_refs_count,
            "published_revisions": len(published_revs),
            "cleaning_runs": len(cleaning_runs),
            "analyses": len(analyses),
            "lifecycle_events": event_count,
            "export_jobs": export_jobs_count,
            "report_audit_events": report_audit_count,
        },
        "draft_dashboards": draft_list,
        "redacted_draft_dashboards_count": redacted_drafts,
        "published_dashboard_revisions": published_revs,
        "cleaning_runs_count": len(cleaning_runs),
        "analyses_count": len(analyses),
        "lifecycle_event_count": event_count,
    }
