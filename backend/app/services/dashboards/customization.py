"""Dashboard lifecycle, draft/published revision management, and preview orchestration."""

from __future__ import annotations

import uuid
from typing import Any, Literal

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.dashboard import Dashboard
from app.models.dashboard_revision import DashboardRevision
from app.models.dashboard_widget import DashboardWidget
from app.models.enums import DashboardStatus, ProjectRole
from app.repositories.dashboard_repository import DashboardRepository
from app.schemas.dashboard import (
    LayoutGridConfig,
)
from app.schemas.dashboard_customization import (
    DashboardConfigurationPatchRequest,
    DashboardInteractionsUpdateRequest,
    DashboardLayoutUpdateRequest,
    DashboardThemeConfig,
    ThemePresetApplyRequest,
    WidgetInteractionExecuteRequest,
    WidgetInteractionSpec,
)
from app.services.dashboard_data_service import execute_widget_data
from app.services.dashboard_interaction_service import (
    apply_interactions_to_widgets,
    execute_widget_interaction,
    extract_interactions_from_widgets,
    validate_dashboard_interactions,
)
from app.services.dashboard_layout_service import (
    LayoutBox,
    validate_responsive_layout,
)
from app.services.dashboard_theme_service import (
    build_theme_from_preset,
)
from app.services.dashboard_validation_service import validate_proposed_dashboard_configuration
from app.services.dashboards.helpers import (
    _bump_dashboard_version_atomic,
    _check_expected_version,
    _commit_dashboard_transaction,
    _create_revision_record,
    _enrich_widget_dict,
    _ensure_not_archived,
    _normalize_dashboard_name,
    _resolve_dashboard_access,
    _snapshot_widget_dict,
)
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.services.widget_validation_service import (
    validate_dashboard_filters,
)
from app.storage.base import StorageBackend


class _DashboardCustomizationMixin:
    @staticmethod
    def validate_layout(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: DashboardLayoutUpdateRequest,
    ) -> dict[str, Any]:
        """Validate responsive lg/md/sm layout configuration and placements without persisting."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            include_widgets=True,
        )
        grid_cfg = LayoutGridConfig.model_validate(request.layout_config or {})
        placement_by_id = {p.widget_id: p for p in request.placements}

        boxes: list[LayoutBox] = []
        overrides: dict[str, dict[str, Any]] = {}
        for w in dashboard.widgets:
            p = placement_by_id.get(w.id)
            px = p.position_x if (p and p.position_x is not None) else w.position_x
            py = p.position_y if (p and p.position_y is not None) else w.position_y
            pw = p.width if (p and p.width is not None) else w.width
            ph = p.height if (p and p.height is not None) else w.height
            order = p.display_order if p is not None else w.display_order
            vis = p.is_visible if (p and p.is_visible is not None) else w.is_visible
            resp_ov = (
                p.responsive.model_dump(mode="json", exclude_none=True)
                if (p and p.responsive is not None)
                else ((w.display_options or {}).get("responsive") or {})
            )
            if resp_ov:
                overrides[str(w.id)] = resp_ov
            boxes.append(
                LayoutBox(
                    key=str(w.id),
                    widget_type=w.widget_type,
                    chart_type=w.chart_type,
                    position_x=px,
                    position_y=py,
                    width=pw,
                    height=ph,
                    display_order=order,
                    is_visible=vis,
                )
            )

        res = validate_responsive_layout(
            boxes,
            grid_cfg,
            per_widget_overrides=overrides,
            normalize_missing=request.normalize_responsive,
        )
        return {
            "valid": True,
            "layout_config": grid_cfg.model_dump(mode="json"),
            "layout_validation": res,
            "normalized_placements": res["normalized_placements"],
        }

    @classmethod
    def update_layout(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: DashboardLayoutUpdateRequest,
    ) -> dict[str, Any]:
        """Atomically validate and apply responsive grid layout settings to dashboard draft."""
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
        for p in request.placements:
            if p.widget_id in seen_ids:
                raise ValidationError(
                    f"Duplicate widget_id '{p.widget_id}' in layout placements.",
                    details={"code": "INVALID_RESPONSIVE_LAYOUT"},
                )
            seen_ids.add(p.widget_id)
            if p.widget_id not in widgets_by_id:
                raise NotFoundError(
                    f"Widget '{p.widget_id}' does not belong to dashboard '{dashboard_id}'."
                )

        grid_cfg = LayoutGridConfig.model_validate(request.layout_config or {})
        placement_by_id = {p.widget_id: p for p in request.placements}

        boxes: list[LayoutBox] = []
        overrides: dict[str, dict[str, Any]] = {}
        for w in dashboard.widgets:
            p = placement_by_id.get(w.id)
            px = p.position_x if (p and p.position_x is not None) else w.position_x
            py = p.position_y if (p and p.position_y is not None) else w.position_y
            pw = p.width if (p and p.width is not None) else w.width
            ph = p.height if (p and p.height is not None) else w.height
            order = p.display_order if p is not None else w.display_order
            vis = p.is_visible if (p and p.is_visible is not None) else w.is_visible
            resp_ov = (
                p.responsive.model_dump(mode="json", exclude_none=True)
                if (p and p.responsive is not None)
                else ((w.display_options or {}).get("responsive") or {})
            )
            if resp_ov:
                overrides[str(w.id)] = resp_ov
            boxes.append(
                LayoutBox(
                    key=str(w.id),
                    widget_type=w.widget_type,
                    chart_type=w.chart_type,
                    position_x=px,
                    position_y=py,
                    width=pw,
                    height=ph,
                    display_order=order,
                    is_visible=vis,
                )
            )

        res = validate_responsive_layout(
            boxes,
            grid_cfg,
            per_widget_overrides=overrides,
            normalize_missing=request.normalize_responsive,
        )

        # Commit atomic placement changes to widgets & dashboard
        normalized = res["normalized_placements"]
        for w in dashboard.widgets:
            w_norm = normalized[str(w.id)]
            lg = w_norm["lg"]
            p = placement_by_id.get(w.id)
            w.position_x = int(lg["x"])
            w.position_y = int(lg["y"])
            w.width = int(lg["w"])
            w.height = int(lg["h"])
            if p is not None:
                w.display_order = p.display_order
                if p.is_visible is not None:
                    w.is_visible = p.is_visible
            disp = dict(w.display_options or {})
            disp["schema_version"] = max(2, int(disp.get("schema_version", 2)))
            disp["responsive"] = {
                "lg": {k: lg[k] for k in ("x", "y", "w", "h", "hidden")},
                "md": {k: w_norm["md"][k] for k in ("x", "y", "w", "h", "hidden")},
                "sm": {k: w_norm["sm"][k] for k in ("x", "y", "w", "h", "hidden")},
            }
            w.display_options = disp

        dashboard.layout_config = grid_cfg.model_dump(mode="json")
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary="Updated responsive dashboard layout",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, list(dashboard.widgets), serving_snapshot="draft"
        )

    @staticmethod
    def apply_theme_preset(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: ThemePresetApplyRequest,
    ) -> dict[str, Any]:
        """Preview or apply a built-in deterministic presentation preset to a draft."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            for_update=not request.preview_only,
            include_widgets=True,
        )
        new_theme = build_theme_from_preset(request.preset, mode=request.mode)
        if request.preview_only:
            return {
                "preview_only": True,
                "dashboard_id": dashboard.id,
                "theme_config": new_theme,
                "version_number": dashboard.version_number,
            }

        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, request.expected_version)
        dashboard.theme_config = new_theme
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary=f"Applied theme preset '{request.preset}' ({request.mode})",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return {
            "preview_only": False,
            "dashboard_id": dashboard.id,
            "theme_config": dashboard.theme_config,
            "version_number": dashboard.version_number,
        }

    @staticmethod
    def validate_filters(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        filters: list[Any],
    ) -> dict[str, Any]:
        """Validate multi-dataset filter mappings and widget compatibility without persisting."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            include_widgets=True,
        )
        from app.schemas.dashboard import DashboardFilterSpec

        errors: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []
        compat: list[dict[str, Any]] = []
        try:
            specs = [DashboardFilterSpec.model_validate(item) for item in filters]
            _norm, compat, f_warns = validate_dashboard_filters(
                db,
                actor,
                storage,
                workspace_id=dashboard.workspace_id,
                project_id=dashboard.project_id,
                filters=specs,
                settings=settings,
                widgets=list(dashboard.widgets),
            )
            for fw in f_warns:
                warnings.append(
                    {
                        "error_code": "FILTER_COMPATIBILITY_WARNING",
                        "path": "filters",
                        "message": fw,
                        "severity": "WARNING",
                    }
                )
        except Exception as exc:
            from app.core.exceptions import AppError

            code = "INVALID_FILTER_MAPPING"
            if isinstance(exc, AppError) and isinstance(exc.details, dict):
                code = str(exc.details.get("code") or code)
            errors.append(
                {
                    "error_code": code,
                    "path": "filters",
                    "message": getattr(exc, "message", str(exc)),
                    "severity": "ERROR",
                    "suggested_correction": (
                        "Verify mapped datasets, column names, types & operators."
                    ),
                }
            )
        return {
            "valid": len(errors) == 0,
            "errors": errors,
            "warnings": warnings,
            "filters": compat,
        }

    @classmethod
    def update_interactions(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardInteractionsUpdateRequest,
    ) -> dict[str, Any]:
        """Atomically validate and save declarative widget interactions on a dashboard draft."""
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

        widgets = list(dashboard.widgets)
        validate_dashboard_interactions(
            db,
            actor,
            storage,
            settings,
            widgets=widgets,
            interactions=request.interactions,
            default_filters=list(dashboard.default_filters or []),
        )
        apply_interactions_to_widgets(widgets, request.interactions)
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            widgets,
            actor_id=actor.user_id,
            change_summary="Updated widget interaction graph",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, widgets, serving_snapshot="draft"
        )

    @staticmethod
    def validate_configuration(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardConfigurationPatchRequest,
    ) -> dict[str, Any]:
        """Run full centralized validation without modifying stored configuration."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            include_widgets=True,
        )
        sim = validate_proposed_dashboard_configuration(
            db,
            actor,
            settings,
            storage,
            dashboard=dashboard,
            widgets=list(dashboard.widgets),
            patch=request,
            strict_raise=False,
        )
        return {
            "valid": len(sim.errors) == 0,
            "dashboard_id": dashboard.id,
            "config_schema_version": settings.DASHBOARD_CONFIG_SCHEMA_VERSION,
            "errors": sim.errors,
            "warnings": sim.warnings,
            "layout_validation": sim.layout_validation,
            "filter_compatibility": sim.filter_compatibility,
            "interaction_validation": sim.interaction_validation,
        }

    @staticmethod
    def preview_configuration(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardConfigurationPatchRequest,
    ) -> dict[str, Any]:
        """Validate and preview bounded widget data for proposed draft customizations."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            include_widgets=True,
        )
        sim = validate_proposed_dashboard_configuration(
            db,
            actor,
            settings,
            storage,
            dashboard=dashboard,
            widgets=list(dashboard.widgets),
            patch=request,
            strict_raise=False,
        )
        if sim.errors:
            return {
                "validated_config": {
                    "name": sim.name,
                    "description": sim.description,
                    "layout_config": sim.layout_config,
                    "theme_config": sim.theme_config,
                    "default_filters": sim.default_filters,
                    "interactions": sim.interactions,
                    "widget_count": len(sim.widgets),
                },
                "layout_validation": sim.layout_validation or {"valid": False},
                "widget_validations": [],
                "filter_compatibility": sim.filter_compatibility,
                "interaction_validation": sim.interaction_validation,
                "issues": [*sim.errors, *sim.warnings],
                "widget_previews": [],
                "warnings": [w["message"] for w in sim.warnings],
                "safe_to_save": False,
            }

        previews: list[dict[str, Any]] = []
        warn_msgs = [w["message"] for w in sim.warnings]
        widget_vals: list[dict[str, Any]] = []
        from app.models.enums import ChartType, WidgetType

        for idx, sw in enumerate(sim.widgets):
            w_type = (
                sw["widget_type"]
                if isinstance(sw["widget_type"], WidgetType)
                else WidgetType(sw["widget_type"])
            )
            c_type = (
                sw["chart_type"]
                if (sw["chart_type"] is None or isinstance(sw["chart_type"], ChartType))
                else ChartType(sw["chart_type"])
            )
            widget_vals.append(
                {
                    "index": idx,
                    "widget_id": str(sw["id"]),
                    "title": sw["title"],
                    "valid": True,
                    "is_visible": bool(sw["is_visible"]),
                }
            )
            if not sw["is_visible"]:
                warn_msgs.append(f"Skipped preview execution for hidden widget '{sw['title']}'.")
                continue
            previews.append(
                execute_widget_data(
                    db,
                    actor,
                    settings,
                    storage,
                    dashboard_id=dashboard.id,
                    widget_id=sw["id"],
                    project_id=dashboard.project_id,
                    workspace_id=dashboard.workspace_id,
                    title=str(sw["title"]),
                    widget_type=w_type,
                    chart_type=c_type,
                    dataset_id=sw["dataset_id"],
                    dataset_version_id=sw["dataset_version_id"],
                    cleaning_run_id=sw["cleaning_run_id"],
                    expected_source_checksum=sw["expected_source_checksum"],
                    configuration=sw["configuration"],
                    data_source_config=sw["data_source_config"],
                    dashboard_default_filters=sim.default_filters,
                    use_cache=False,
                )
            )

        return {
            "validated_config": {
                "name": sim.name,
                "description": sim.description,
                "layout_config": sim.layout_config,
                "theme_config": sim.theme_config,
                "default_filters": sim.default_filters,
                "interactions": sim.interactions,
                "widget_count": len(sim.widgets),
            },
            "layout_validation": sim.layout_validation or {"valid": True},
            "widget_validations": widget_vals,
            "filter_compatibility": sim.filter_compatibility,
            "interaction_validation": sim.interaction_validation,
            "issues": sim.warnings,
            "widget_previews": previews,
            "warnings": warn_msgs,
            "safe_to_save": True,
        }

    @classmethod
    def customize_configuration(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: DashboardConfigurationPatchRequest,
    ) -> dict[str, Any]:
        """Atomically validate and apply multi-part dashboard customizations to draft."""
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

        sim = validate_proposed_dashboard_configuration(
            db,
            actor,
            settings,
            storage,
            dashboard=dashboard,
            widgets=list(dashboard.widgets),
            patch=request,
            strict_raise=True,
        )

        if request.name is not None:
            clean_name, name_norm = _normalize_dashboard_name(sim.name)
            dup = DashboardRepository.get_active_by_normalized_name(
                db,
                project_id=dashboard.project_id,
                name_normalized=name_norm,
                exclude_dashboard_id=dashboard.id,
            )
            if dup is not None:
                raise ConflictError(
                    f"An active dashboard named '{clean_name}' already exists in this project.",
                    details={"code": "DUPLICATE_DASHBOARD_NAME"},
                )
            dashboard.name = clean_name

        dashboard.description = sim.description
        dashboard.layout_config = sim.layout_config
        dashboard.theme_config = sim.theme_config
        dashboard.default_filters = sim.default_filters
        dashboard.metadata_json = sim.metadata

        sim_by_id = {sw["id"]: sw for sw in sim.widgets}
        for w in dashboard.widgets:
            sw = sim_by_id[w.id]
            w.title = sw["title"]
            w.description = sw["description"]
            w.widget_type = sw["widget_type"]
            w.chart_type = sw["chart_type"]
            w.dataset_id = sw["dataset_id"]
            w.dataset_version_id = sw["dataset_version_id"]
            w.cleaning_run_id = sw["cleaning_run_id"]
            w.expected_source_checksum = sw["expected_source_checksum"]
            w.position_x = int(sw["position_x"])
            w.position_y = int(sw["position_y"])
            w.width = int(sw["width"])
            w.height = int(sw["height"])
            w.display_order = int(sw["display_order"])
            w.is_visible = bool(sw["is_visible"])
            w.configuration = sw["configuration"]
            w.data_source_config = sw["data_source_config"]
            w.display_options = sw["display_options"]

        if request.interactions is not None:
            apply_interactions_to_widgets(
                list(dashboard.widgets),
                [WidgetInteractionSpec.model_validate(i) for i in sim.interactions],
            )

        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)
        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary=request.change_summary,
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, list(dashboard.widgets), serving_snapshot="draft"
        )

    @staticmethod
    def execute_interaction(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        dashboard_id: uuid.UUID,
        request: WidgetInteractionExecuteRequest,
    ) -> dict[str, Any]:
        """Execute a registered interaction rule against published (or draft for editors/admins)."""
        dashboard, ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
            include_widgets=True,
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        if is_viewer and (
            request.snapshot == "draft" or dashboard.status != DashboardStatus.PUBLISHED
        ):
            raise ForbiddenError("Viewers may only trigger interactions on published dashboards.")

        use_published = is_viewer or request.snapshot == "published"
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
            widgets_snaps = list(rev.widgets_snapshot or [])
            default_filters = list(rev.default_filters or [])
        else:
            widgets_snaps = [_snapshot_widget_dict(w) for w in dashboard.widgets]
            default_filters = list(dashboard.default_filters or [])

        return execute_widget_interaction(
            db,
            actor,
            settings,
            storage,
            dashboard_id=dashboard.id,
            project_id=dashboard.project_id,
            workspace_id=dashboard.workspace_id,
            widgets_snapshot=widgets_snaps,
            default_filters=default_filters,
            request=request,
        )

    @staticmethod
    def _format_dashboard_detail(
        dashboard: Dashboard,
        widgets: list[DashboardWidget],
        *,
        serving_snapshot: Literal["draft", "published"],
        generation_summary: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        grid_cols = int((dashboard.layout_config or {}).get("columns", 12))
        ordered = sorted(widgets, key=lambda w: w.display_order)
        widget_dicts = [
            _enrich_widget_dict(
                _snapshot_widget_dict(w),
                desktop_columns=grid_cols,
                layout_config=dashboard.layout_config,
            )
            for w in ordered
        ]
        normalized_theme = DashboardThemeConfig.model_validate(
            dashboard.theme_config or {}
        ).model_dump(mode="json")
        return {
            "id": dashboard.id,
            "workspace_id": dashboard.workspace_id,
            "project_id": dashboard.project_id,
            "name": dashboard.name,
            "description": dashboard.description,
            "status": dashboard.status,
            "visibility": dashboard.visibility,
            "version_number": dashboard.version_number,
            "published_revision_id": dashboard.published_revision_id,
            "published_revision_number": dashboard.published_revision_number,
            "created_by": dashboard.created_by,
            "updated_by": dashboard.updated_by,
            "created_at": dashboard.created_at,
            "updated_at": dashboard.updated_at,
            "published_at": dashboard.published_at,
            "archived_at": dashboard.archived_at,
            "config_schema_version": 2,
            "layout_config": LayoutGridConfig.model_validate(
                dashboard.layout_config or {}
            ).model_dump(mode="json"),
            "theme_config": normalized_theme,
            "default_filters": dashboard.default_filters,
            "interactions": extract_interactions_from_widgets(widget_dicts),
            "metadata": dashboard.metadata_json,
            "widgets": widget_dicts,
            "serving_snapshot": serving_snapshot,
            "generation_summary": generation_summary,
        }

    @staticmethod
    def _format_published_detail(
        dashboard: Dashboard,
        rev: DashboardRevision,
    ) -> dict[str, Any]:
        grid_cols = int((rev.layout_config or {}).get("columns", 12))
        ordered_snaps = sorted(
            rev.widgets_snapshot or [],
            key=lambda w: int(w.get("display_order", 0)),
        )
        widget_dicts = [
            _enrich_widget_dict(
                w,
                desktop_columns=grid_cols,
                layout_config=rev.layout_config,
            )
            for w in ordered_snaps
        ]
        normalized_theme = DashboardThemeConfig.model_validate(rev.theme_config or {}).model_dump(
            mode="json"
        )
        return {
            "id": dashboard.id,
            "workspace_id": dashboard.workspace_id,
            "project_id": dashboard.project_id,
            "name": rev.dashboard_name or dashboard.name,
            "description": (
                rev.dashboard_description
                if rev.dashboard_name is not None
                else dashboard.description
            ),
            "status": dashboard.status,
            "visibility": dashboard.visibility,
            "version_number": dashboard.version_number,
            "published_revision_id": dashboard.published_revision_id,
            "published_revision_number": dashboard.published_revision_number,
            "created_by": dashboard.created_by,
            "updated_by": rev.created_by,
            "created_at": dashboard.created_at,
            "updated_at": rev.created_at,
            "published_at": rev.published_at or dashboard.published_at,
            "archived_at": dashboard.archived_at,
            "config_schema_version": 2,
            "layout_config": LayoutGridConfig.model_validate(rev.layout_config or {}).model_dump(
                mode="json"
            ),
            "theme_config": normalized_theme,
            "default_filters": rev.default_filters,
            "interactions": extract_interactions_from_widgets(widget_dicts),
            "metadata": dashboard.metadata_json,
            "widgets": widget_dicts,
            "serving_snapshot": "published",
            "generation_summary": None,
        }
