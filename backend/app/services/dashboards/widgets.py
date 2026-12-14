"""Dashboard lifecycle, draft/published revision management, and preview orchestration."""

from __future__ import annotations

import json
import uuid
from typing import Any, Literal

from pydantic import ValidationError as PydanticValidationError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ForbiddenError, NotFoundError, ValidationError
from app.models.dashboard_revision import DashboardRevision
from app.models.dashboard_widget import DashboardWidget
from app.models.enums import DashboardStatus, ProjectRole
from app.repositories.dashboard_repository import DashboardRepository
from app.schemas.analytics import FilterGroup
from app.schemas.dashboard import (
    DashboardReorderRequest,
    DashboardWidgetCreateRequest,
    DashboardWidgetUpdateRequest,
    WidgetSourceSpec,
)
from app.schemas.dashboard_customization import (
    WidgetInteractionSpec,
)
from app.services.dashboard_data_service import execute_widget_data
from app.services.dashboard_interaction_service import (
    extract_interactions_from_widgets,
    validate_dashboard_interactions,
)
from app.services.dashboards.helpers import (
    _bump_dashboard_version_atomic,
    _check_expected_version,
    _commit_dashboard_transaction,
    _create_revision_record,
    _enrich_widget_dict,
    _ensure_not_archived,
    _resolve_dashboard_access,
    _snapshot_widget_dict,
    _validate_all_widget_layouts,
)
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.services.widget_validation_service import (
    validate_widget_definition,
)
from app.storage.base import StorageBackend


class _DashboardWidgetsMixin:
    @staticmethod
    def add_widget(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardWidgetCreateRequest,
    ) -> dict[str, Any]:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, request.expected_version)

        current_widgets = list(dashboard.widgets)
        if len(current_widgets) >= settings.DASHBOARD_MAX_WIDGETS:
            raise ValidationError(
                f"Dashboard cannot contain more than {settings.DASHBOARD_MAX_WIDGETS} widgets.",
                details={"code": "TOO_MANY_WIDGETS"},
            )

        validated = validate_widget_definition(
            db,
            actor,
            settings,
            storage,
            project_id=dashboard.project_id,
            workspace_id=dashboard.workspace_id,
            widget_type=request.widget_type,
            chart_type=request.chart_type,
            data_source=request.data_source,
            configuration=request.configuration,
            display_options=request.display_options,
        )

        new_widget = DashboardWidget(
            id=uuid.uuid4(),
            workspace_id=dashboard.workspace_id,
            project_id=dashboard.project_id,
            dashboard_id=dashboard.id,
            dataset_id=request.data_source.dataset_id,
            dataset_version_id=request.data_source.dataset_version_id,
            cleaning_run_id=request.data_source.cleaning_run_id,
            expected_source_checksum=validated.expected_source_checksum,
            title=request.title,
            description=request.description,
            widget_type=validated.widget_type,
            chart_type=validated.chart_type,
            position_x=request.position_x,
            position_y=request.position_y,
            width=request.width,
            height=request.height,
            display_order=request.display_order or len(current_widgets),
            configuration=validated.configuration,
            data_source_config=validated.data_source_config,
            display_options=validated.display_options,
            is_visible=request.is_visible,
        )
        _validate_all_widget_layouts([*current_widgets, new_widget], dashboard.layout_config)
        all_widgets = [*current_widgets, new_widget]
        raw_ints = extract_interactions_from_widgets(all_widgets)
        if raw_ints:
            validate_dashboard_interactions(
                db,
                actor,
                storage,
                settings,
                widgets=all_widgets,
                interactions=[WidgetInteractionSpec.model_validate(i) for i in raw_ints],
                default_filters=list(dashboard.default_filters or []),
            )

        DashboardRepository.create_widgets(db, [new_widget])
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        _create_revision_record(
            db,
            dashboard,
            all_widgets,
            actor_id=actor.user_id,
            change_summary=f"Added widget '{new_widget.title}'",
        )
        _commit_dashboard_transaction(db)
        db.refresh(new_widget)
        grid_cols = int((dashboard.layout_config or {}).get("columns", 12))
        return _enrich_widget_dict(
            _snapshot_widget_dict(new_widget),
            desktop_columns=grid_cols,
            layout_config=dashboard.layout_config,
        )

    @classmethod
    def list_widgets(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        *,
        snapshot: Literal["auto", "draft", "published"] = "auto",
    ) -> list[dict[str, Any]]:
        detail = cls.get_dashboard_detail(db, actor, dashboard_id, snapshot=snapshot)
        return list(detail["widgets"])

    @staticmethod
    def update_widget(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        widget_id: uuid.UUID,
        request: DashboardWidgetUpdateRequest,
    ) -> dict[str, Any]:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, request.expected_version)

        target = next((w for w in dashboard.widgets if w.id == widget_id), None)
        if target is None:
            raise NotFoundError("Widget not found on this dashboard.")

        new_w_type = request.widget_type or target.widget_type
        new_c_type = (
            request.chart_type if "chart_type" in request.model_fields_set else target.chart_type
        )
        new_source = request.data_source or WidgetSourceSpec(
            dataset_id=target.dataset_id,
            dataset_version_id=target.dataset_version_id,
            cleaning_run_id=target.cleaning_run_id,
            allowed_filter_columns=list(
                (target.data_source_config or {}).get("allowed_filter_columns", [])
            ),
        )
        new_cfg = (
            request.configuration if request.configuration is not None else target.configuration
        )
        new_disp = (
            request.display_options
            if request.display_options is not None
            else dict(target.display_options or {})
        )

        needs_revalidation = (
            request.widget_type is not None
            or "chart_type" in request.model_fields_set
            or request.data_source is not None
            or request.configuration is not None
            or request.display_options is not None
        )
        if needs_revalidation:
            validated = validate_widget_definition(
                db,
                actor,
                settings,
                storage,
                project_id=dashboard.project_id,
                workspace_id=dashboard.workspace_id,
                widget_type=new_w_type,
                chart_type=new_c_type,
                data_source=new_source,
                configuration=new_cfg,
                display_options=new_disp,
            )
            target.widget_type = validated.widget_type
            target.chart_type = validated.chart_type
            target.dataset_id = new_source.dataset_id
            target.dataset_version_id = new_source.dataset_version_id
            target.cleaning_run_id = new_source.cleaning_run_id
            target.expected_source_checksum = validated.expected_source_checksum
            target.configuration = validated.configuration
            target.data_source_config = validated.data_source_config
            target.display_options = validated.display_options

        if request.title is not None:
            target.title = request.title
        if request.description is not None:
            target.description = request.description
        if request.position_x is not None:
            target.position_x = request.position_x
        if request.position_y is not None:
            target.position_y = request.position_y
        if request.width is not None:
            target.width = request.width
        if request.height is not None:
            target.height = request.height
        if request.display_order is not None:
            target.display_order = request.display_order
        if request.is_visible is not None:
            target.is_visible = request.is_visible

        _validate_all_widget_layouts(list(dashboard.widgets), dashboard.layout_config)
        raw_ints = extract_interactions_from_widgets(list(dashboard.widgets))
        if raw_ints:
            validate_dashboard_interactions(
                db,
                actor,
                storage,
                settings,
                widgets=list(dashboard.widgets),
                interactions=[WidgetInteractionSpec.model_validate(i) for i in raw_ints],
                default_filters=list(dashboard.default_filters or []),
            )

        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary=f"Updated widget '{target.title}'",
        )
        _commit_dashboard_transaction(db)
        db.refresh(target)
        grid_cols = int((dashboard.layout_config or {}).get("columns", 12))
        return _enrich_widget_dict(
            _snapshot_widget_dict(target),
            desktop_columns=grid_cols,
            layout_config=dashboard.layout_config,
        )

    @staticmethod
    def delete_widget(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        widget_id: uuid.UUID,
        *,
        expected_version: int | None = None,
    ) -> None:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, expected_version)

        target = next((w for w in dashboard.widgets if w.id == widget_id), None)
        if target is None:
            raise NotFoundError("Widget not found on this dashboard.")

        remaining = [w for w in dashboard.widgets if w.id != widget_id]
        wid_str = str(widget_id)
        for rem in remaining:
            disp = dict(rem.display_options or {})
            if disp.get("interactions"):
                updated_ints = []
                for inter in disp["interactions"]:
                    rem_targets = [
                        t
                        for t in (inter.get("targets") or [])
                        if str(t.get("target_widget_id")) != wid_str
                    ]
                    if rem_targets or inter.get("operation") == "reset":
                        updated_ints.append({**inter, "targets": rem_targets})
                if updated_ints:
                    disp["interactions"] = updated_ints
                else:
                    disp.pop("interactions", None)
                rem.display_options = disp

        if dashboard.default_filters:
            cleaned_filters = []
            for df in dashboard.default_filters:
                dfc = dict(df)
                if dfc.get("target_widget_ids") is not None:
                    dfc["target_widget_ids"] = [
                        x for x in dfc["target_widget_ids"] if str(x) != wid_str
                    ]
                cleaned_filters.append(dfc)
            dashboard.default_filters = cleaned_filters

        title = target.title
        DashboardRepository.delete_widget(db, target)

        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            remaining,
            actor_id=actor.user_id,
            change_summary=f"Removed widget '{title}'",
        )
        _commit_dashboard_transaction(db)

    @staticmethod
    def reorder_widgets(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: DashboardReorderRequest,
    ) -> list[dict[str, Any]]:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, request.expected_version)

        widgets_by_id = {w.id: w for w in dashboard.widgets}
        seen_ids: set[uuid.UUID] = set()
        for item in request.items:
            if item.widget_id in seen_ids:
                raise ValidationError("Duplicate widget_id in reorder payload.")
            seen_ids.add(item.widget_id)
            target = widgets_by_id.get(item.widget_id)
            if target is None:
                raise NotFoundError(f"Widget {item.widget_id} does not belong to this dashboard.")
            target.display_order = item.display_order
            if item.position_x is not None:
                target.position_x = item.position_x
            if item.position_y is not None:
                target.position_y = item.position_y
            if item.width is not None:
                target.width = item.width
            if item.height is not None:
                target.height = item.height
            disp = dict(target.display_options or {})
            if isinstance(disp.get("responsive"), dict) and "lg" in disp["responsive"]:
                disp["responsive"] = {
                    **disp["responsive"],
                    "lg": {
                        "x": target.position_x,
                        "y": target.position_y,
                        "w": target.width,
                        "h": target.height,
                        "hidden": not target.is_visible,
                    },
                }
                target.display_options = disp

        ordered_widgets = sorted(
            dashboard.widgets,
            key=lambda w: (w.display_order, w.created_at),
        )
        _validate_all_widget_layouts(ordered_widgets, dashboard.layout_config)

        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            ordered_widgets,
            actor_id=actor.user_id,
            change_summary="Reordered / repositioned dashboard widgets",
        )
        _commit_dashboard_transaction(db)
        grid_cols = int((dashboard.layout_config or {}).get("columns", 12))
        return [
            _enrich_widget_dict(
                _snapshot_widget_dict(w),
                desktop_columns=grid_cols,
                layout_config=dashboard.layout_config,
            )
            for w in ordered_widgets
        ]

    @staticmethod
    def list_revisions(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        *,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[DashboardRevision], int]:
        dashboard, ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        if is_viewer and dashboard.status != DashboardStatus.PUBLISHED:
            raise ForbiddenError("Viewers may not inspect unpublished dashboard revisions.")
        return DashboardRepository.list_revisions(
            db,
            workspace_id=dashboard.workspace_id,
            project_id=dashboard.project_id,
            dashboard_id=dashboard.id,
            published_only=is_viewer,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def get_revision(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        revision_id: uuid.UUID,
    ) -> DashboardRevision:
        dashboard, ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
        )
        rev = DashboardRepository.get_revision_by_id(
            db,
            workspace_id=dashboard.workspace_id,
            project_id=dashboard.project_id,
            dashboard_id=dashboard.id,
            revision_id=revision_id,
        )
        if rev is None:
            raise NotFoundError("Dashboard revision not found.")
        if ctx.effective_project_role == ProjectRole.VIEWER and (
            dashboard.status != DashboardStatus.PUBLISHED or not rev.is_published_snapshot
        ):
            raise ForbiddenError("Viewers may inspect only published dashboard revisions.")
        return rev

    @staticmethod
    def get_widget_data(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        widget_id: uuid.UUID,
        *,
        snapshot: Literal["auto", "draft", "published"] = "auto",
        filters_json: str | None = None,
        dashboard_filters_json: str | None = None,
        page: int = 1,
        page_size: int | None = None,
    ) -> dict[str, Any]:
        dashboard, ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
            include_widgets=True,
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        if is_viewer and (snapshot == "draft" or dashboard.status != DashboardStatus.PUBLISHED):
            raise ForbiddenError("Viewers may only retrieve widget data from published dashboards.")

        runtime_filter_group: FilterGroup | None = None
        if filters_json:
            try:
                runtime_filter_group = FilterGroup.model_validate_json(filters_json)
            except PydanticValidationError as exc:
                raise ValidationError(
                    f"Invalid runtime filters JSON: {exc.errors()[0]['msg']}",
                    details={"code": "INVALID_RUNTIME_FILTER"},
                ) from exc

        dashboard_overrides: dict[str, Any] = {}
        if dashboard_filters_json:
            try:
                parsed = json.loads(dashboard_filters_json)
                if not isinstance(parsed, dict):
                    raise ValueError("dashboard_filters must be a JSON object mapping filter_id.")
                dashboard_overrides = parsed
            except (json.JSONDecodeError, ValueError) as exc:
                raise ValidationError(
                    f"Invalid dashboard_filters JSON: {exc}",
                    details={"code": "INVALID_DASHBOARD_FILTER_OVERRIDES"},
                ) from exc

        use_published = is_viewer or snapshot == "published"
        if use_published:
            if dashboard.published_revision_id is None:
                raise NotFoundError("Dashboard has no published snapshot.")
            rev = DashboardRepository.get_revision_by_id(
                db,
                workspace_id=dashboard.workspace_id,
                project_id=dashboard.project_id,
                dashboard_id=dashboard.id,
                revision_id=dashboard.published_revision_id,
            )
            if rev is None:
                raise NotFoundError("Published snapshot not found.")
            w_snap = next(
                (w for w in (rev.widgets_snapshot or []) if w.get("id") == str(widget_id)),
                None,
            )
            if w_snap is None:
                raise NotFoundError("Widget not found in published dashboard snapshot.")
            from app.models.enums import ChartType, WidgetType

            return execute_widget_data(
                db,
                actor,
                settings,
                storage,
                dashboard_id=dashboard.id,
                widget_id=widget_id,
                project_id=dashboard.project_id,
                workspace_id=dashboard.workspace_id,
                title=str(w_snap["title"]),
                widget_type=WidgetType(w_snap["widget_type"]),
                chart_type=ChartType(w_snap["chart_type"]) if w_snap.get("chart_type") else None,
                dataset_id=uuid.UUID(w_snap["dataset_id"]) if w_snap.get("dataset_id") else None,
                dataset_version_id=uuid.UUID(w_snap["dataset_version_id"])
                if w_snap.get("dataset_version_id")
                else None,
                cleaning_run_id=uuid.UUID(w_snap["cleaning_run_id"])
                if w_snap.get("cleaning_run_id")
                else None,
                expected_source_checksum=w_snap.get("expected_source_checksum"),
                configuration=dict(w_snap.get("configuration") or {}),
                data_source_config=dict(w_snap.get("data_source_config") or {}),
                dashboard_default_filters=list(rev.default_filters or []),
                dashboard_filter_overrides=dashboard_overrides,
                runtime_filters=runtime_filter_group,
                page=page,
                page_size=page_size,
            )

        target_widget = next((w for w in dashboard.widgets if w.id == widget_id), None)
        if target_widget is None:
            raise NotFoundError("Widget not found on this dashboard.")

        return execute_widget_data(
            db,
            actor,
            settings,
            storage,
            dashboard_id=dashboard.id,
            widget_id=target_widget.id,
            project_id=dashboard.project_id,
            workspace_id=dashboard.workspace_id,
            title=target_widget.title,
            widget_type=target_widget.widget_type,
            chart_type=target_widget.chart_type,
            dataset_id=target_widget.dataset_id,
            dataset_version_id=target_widget.dataset_version_id,
            cleaning_run_id=target_widget.cleaning_run_id,
            expected_source_checksum=target_widget.expected_source_checksum,
            configuration=dict(target_widget.configuration or {}),
            data_source_config=dict(target_widget.data_source_config or {}),
            dashboard_default_filters=list(dashboard.default_filters or []),
            dashboard_filter_overrides=dashboard_overrides,
            runtime_filters=runtime_filter_group,
            page=page,
            page_size=page_size,
        )
