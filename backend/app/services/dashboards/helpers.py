"""Dashboard lifecycle, draft/published revision management, and preview orchestration."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.models.dashboard import Dashboard
from app.models.dashboard_revision import DashboardRevision
from app.models.dashboard_widget import DashboardWidget
from app.models.enums import DashboardStatus
from app.repositories.dashboard_repository import DashboardRepository
from app.schemas.dashboard import (
    LayoutGridConfig,
)
from app.services.dashboard_layout_service import (
    LayoutBox,
    compute_responsive_layout,
    validate_responsive_layout,
)
from app.services.permission_service import ActorIdentity, ProjectAccessContext, ProjectPermission
from app.services.scoping_service import resolve_project_access


def _normalize_dashboard_name(name: str) -> tuple[str, str]:
    cleaned = " ".join(name.strip().split())
    if len(cleaned) < 2:
        raise ValidationError(
            "Dashboard name must contain at least 2 non-whitespace characters.",
            details={"code": "INVALID_DASHBOARD_NAME", "field": "name"},
        )
    return cleaned, cleaned.lower()

def _check_expected_version(dashboard: Dashboard, expected_version: int | None) -> None:
    if expected_version is not None and dashboard.version_number != expected_version:
        raise ConflictError(
            "Dashboard was modified concurrently; refresh to obtain the latest version_number.",
            details={
                "code": "OPTIMISTIC_LOCK_CONFLICT",
                "expected_version": expected_version,
                "current_version": dashboard.version_number,
            },
        )

def _bump_dashboard_version_atomic(
    db: Session,
    dashboard: Dashboard,
    *,
    updated_by: uuid.UUID,
) -> int:
    """Atomically bump dashboard version_number via DB-level CAS to prevent lost updates."""
    prev_version = int(dashboard.version_number)
    new_version = prev_version + 1
    try:
        cas = db.execute(
            update(Dashboard)
            .where(
                Dashboard.id == dashboard.id,
                Dashboard.version_number == prev_version,
            )
            .values(version_number=new_version)
        )
    except (IntegrityError, OperationalError) as exc:
        db.rollback()
        raise ConflictError(
            "Dashboard was modified concurrently; refresh to obtain the latest version_number.",
            details={"code": "OPTIMISTIC_LOCK_CONFLICT"},
        ) from exc
    if cas.rowcount != 1:
        db.rollback()
        raise ConflictError(
            "Dashboard was modified concurrently; refresh to obtain the latest version_number.",
            details={"code": "OPTIMISTIC_LOCK_CONFLICT"},
        )
    dashboard.version_number = new_version
    dashboard.updated_by = updated_by
    return new_version

def _commit_dashboard_transaction(db: Session) -> None:
    try:
        db.commit()
    except (IntegrityError, OperationalError) as exc:
        db.rollback()
        raise ConflictError(
            "Dashboard was modified concurrently; refresh to obtain the latest version_number.",
            details={"code": "OPTIMISTIC_LOCK_CONFLICT"},
        ) from exc

def _ensure_not_archived(dashboard: Dashboard) -> None:
    if dashboard.status == DashboardStatus.ARCHIVED:
        raise ConflictError(
            "Archived dashboards cannot be modified or published.",
            details={"code": "DASHBOARD_ARCHIVED"},
        )

def _snapshot_widget_dict(w: DashboardWidget) -> dict[str, Any]:
    return {
        "id": str(w.id),
        "workspace_id": str(w.workspace_id),
        "project_id": str(w.project_id),
        "dashboard_id": str(w.dashboard_id),
        "dataset_id": str(w.dataset_id) if w.dataset_id else None,
        "dataset_version_id": str(w.dataset_version_id) if w.dataset_version_id else None,
        "cleaning_run_id": str(w.cleaning_run_id) if w.cleaning_run_id else None,
        "expected_source_checksum": w.expected_source_checksum,
        "title": w.title,
        "description": w.description,
        "widget_type": w.widget_type.value,
        "chart_type": w.chart_type.value if w.chart_type else None,
        "position_x": w.position_x,
        "position_y": w.position_y,
        "width": w.width,
        "height": w.height,
        "display_order": w.display_order,
        "configuration": w.configuration,
        "data_source_config": w.data_source_config,
        "display_options": w.display_options,
        "is_visible": w.is_visible,
        "created_at": w.created_at.isoformat() if w.created_at else None,
        "updated_at": w.updated_at.isoformat() if w.updated_at else None,
    }

def _enrich_widget_dict(
    w_dict: dict[str, Any],
    *,
    desktop_columns: int = 12,
    layout_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    from app.models.enums import ChartType, WidgetType

    w_type = WidgetType(w_dict["widget_type"])
    c_type = ChartType(w_dict["chart_type"]) if w_dict.get("chart_type") else None
    box = LayoutBox(
        key=str(w_dict["id"]),
        widget_type=w_type,
        chart_type=c_type,
        position_x=int(w_dict["position_x"]),
        position_y=int(w_dict["position_y"]),
        width=int(w_dict["width"]),
        height=int(w_dict["height"]),
        display_order=int(w_dict["display_order"]),
        is_visible=bool(w_dict["is_visible"]),
    )
    computed = compute_responsive_layout(box, desktop_columns=desktop_columns)
    bp_cfg = (layout_config or {}).get("breakpoints") or {}
    if bp_cfg:
        for bp in ("lg", "md", "sm"):
            if bp in bp_cfg and "columns" in bp_cfg[bp]:
                computed[bp]["columns"] = int(bp_cfg[bp]["columns"])
    overrides = (w_dict.get("display_options") or {}).get("responsive") or {}
    for bp in ("lg", "md", "sm"):
        if bp in overrides and isinstance(overrides[bp], dict):
            computed[bp].update(overrides[bp])
    out = dict(w_dict)
    out["responsive_layout"] = computed
    return out

def _create_revision_record(
    db: Session,
    dashboard: Dashboard,
    widgets: list[DashboardWidget],
    *,
    actor_id: uuid.UUID,
    change_summary: str,
    is_published_snapshot: bool = False,
    published_at: datetime | None = None,
) -> DashboardRevision:
    next_rev = DashboardRepository.get_latest_revision_number(db, dashboard.id) + 1
    revision = DashboardRevision(
        id=uuid.uuid4(),
        workspace_id=dashboard.workspace_id,
        project_id=dashboard.project_id,
        dashboard_id=dashboard.id,
        revision_number=next_rev,
        change_summary=change_summary[:255],
        is_published_snapshot=is_published_snapshot,
        dashboard_name=dashboard.name,
        dashboard_description=dashboard.description,
        layout_config=dict(dashboard.layout_config or {}),
        theme_config=dict(dashboard.theme_config or {}),
        default_filters=list(dashboard.default_filters or []),
        widgets_snapshot=[_snapshot_widget_dict(w) for w in widgets],
        created_by=actor_id,
        published_at=published_at,
    )
    return DashboardRepository.create_revision(db, revision)

def _validate_all_widget_layouts(
    widgets: list[DashboardWidget],
    layout_config: dict[str, Any],
) -> dict[str, Any]:
    grid_cfg = LayoutGridConfig.model_validate(layout_config or {})
    boxes = [
        LayoutBox(
            key=str(w.id),
            widget_type=w.widget_type,
            chart_type=w.chart_type,
            position_x=w.position_x,
            position_y=w.position_y,
            width=w.width,
            height=w.height,
            display_order=w.display_order,
            is_visible=w.is_visible,
        )
        for w in widgets
    ]
    per_widget_overrides = {
        str(w.id): (w.display_options or {}).get("responsive") or {} for w in widgets
    }
    return validate_responsive_layout(
        boxes,
        grid_cfg,
        per_widget_overrides=per_widget_overrides,
        normalize_missing=True,
    )

def _resolve_dashboard_access(
    db: Session,
    actor: ActorIdentity,
    dashboard_id: uuid.UUID,
    permission: ProjectPermission,
    *,
    for_update: bool = False,
    include_widgets: bool = False,
) -> tuple[Dashboard, ProjectAccessContext]:
    dashboard = DashboardRepository.get_dashboard_by_id(
        db,
        dashboard_id,
        for_update=for_update,
        include_widgets=include_widgets,
    )
    if dashboard is None:
        raise NotFoundError("Dashboard not found.")

    context = resolve_project_access(
        db,
        actor,
        dashboard.project_id,
        expected_workspace_id=dashboard.workspace_id,
        permission=permission,
    )
    return dashboard, context
