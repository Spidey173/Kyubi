"""Dashboard lifecycle, draft/published revision management, and preview orchestration."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.dashboard import Dashboard
from app.models.dashboard_widget import DashboardWidget
from app.models.enums import DashboardStatus, ProjectRole
from app.repositories.dashboard_repository import DashboardRepository
from app.schemas.dashboard import (
    DashboardCreateRequest,
    DashboardDuplicateRequest,
    DashboardGenerateRequest,
    DashboardPreviewRequest,
    DashboardPublishRequest,
    DashboardRecommendRequest,
    DashboardUpdateRequest,
    DashboardWidgetCreateRequest,
    WidgetSourceSpec,
)
from app.services.dashboard_data_service import execute_widget_data
from app.services.dashboard_layout_service import (
    LayoutBox,
    validate_responsive_layout,
)
from app.services.dashboard_recommender import recommend_dashboard_widgets
from app.services.dashboard_theme_service import (
    build_theme_from_preset,
    validate_and_normalize_theme,
)
from app.services.dashboards.helpers import (
    _bump_dashboard_version_atomic,
    _check_expected_version,
    _commit_dashboard_transaction,
    _create_revision_record,
    _ensure_not_archived,
    _normalize_dashboard_name,
    _resolve_dashboard_access,
    _validate_all_widget_layouts,
)
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.services.scoping_service import resolve_project_access
from app.services.widget_validation_service import (
    validate_dashboard_default_filters,
    validate_widget_definition,
)
from app.storage.base import StorageBackend


class _DashboardGenerationMixin:
    @staticmethod
    def recommend(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        project_id: uuid.UUID,
        request: DashboardRecommendRequest,
    ) -> dict[str, Any]:
        resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
        )
        return recommend_dashboard_widgets(
            db,
            actor,
            settings,
            storage,
            project_id=project_id,
            request=request,
        )

    @staticmethod
    def preview_dashboard(
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        project_id: uuid.UUID,
        request: DashboardPreviewRequest,
    ) -> dict[str, Any]:
        """Validate layout, widgets, and compute bounded preview data without persisting."""
        ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
        )
        if len(request.widgets) > settings.DASHBOARD_MAX_WIDGETS:
            raise ValidationError(
                f"Dashboard preview cannot exceed {settings.DASHBOARD_MAX_WIDGETS} widgets.",
                details={"code": "TOO_MANY_WIDGETS"},
            )

        clean_name, _ = _normalize_dashboard_name(request.name)
        layout_cfg = request.layout_config
        theme_clean = validate_and_normalize_theme(request.theme_config, settings)
        default_filters_clean = validate_dashboard_default_filters(
            db,
            ctx.workspace.id,
            ctx.project.id,
            request.default_filters,
            settings,
            actor=actor,
            storage=storage,
        )

        widget_validations: list[dict[str, Any]] = []
        layout_boxes: list[LayoutBox] = []
        per_widget_overrides: dict[str, dict[str, Any]] = {}
        validated_pairs: list[tuple[DashboardWidgetCreateRequest, Any]] = []
        warnings: list[str] = []

        for idx, w_req in enumerate(request.widgets):
            w_title, _ = _normalize_dashboard_name(w_req.title)
            validated = validate_widget_definition(
                db,
                actor,
                settings,
                storage,
                project_id=ctx.project.id,
                workspace_id=ctx.workspace.id,
                widget_type=w_req.widget_type,
                chart_type=w_req.chart_type,
                data_source=w_req.data_source,
                configuration=w_req.configuration,
                display_options=w_req.display_options,
            )
            box_key = f"widget_{idx}:{w_title}"
            validated_pairs.append((w_req, validated))
            if validated.display_options.get("responsive"):
                per_widget_overrides[box_key] = validated.display_options["responsive"]
            layout_boxes.append(
                LayoutBox(
                    key=box_key,
                    widget_type=validated.widget_type,
                    chart_type=validated.chart_type,
                    position_x=w_req.position_x,
                    position_y=w_req.position_y,
                    width=w_req.width,
                    height=w_req.height,
                    display_order=w_req.display_order,
                    is_visible=w_req.is_visible,
                )
            )
            widget_validations.append(
                {"index": idx, "title": w_title, "valid": True, "is_visible": w_req.is_visible}
            )

        layout_validation = validate_responsive_layout(
            layout_boxes,
            layout_cfg,
            per_widget_overrides=per_widget_overrides,
            normalize_missing=True,
        )

        widget_previews: list[dict[str, Any]] = []
        for w_req, validated in validated_pairs:
            if not w_req.is_visible:
                warnings.append(
                    f"Skipped analytics preview execution for hidden widget '{w_req.title}'."
                )
                continue
            preview_data = execute_widget_data(
                db,
                actor,
                settings,
                storage,
                dashboard_id=None,
                widget_id=None,
                project_id=ctx.project.id,
                workspace_id=ctx.workspace.id,
                title=w_req.title,
                widget_type=validated.widget_type,
                chart_type=validated.chart_type,
                dataset_id=w_req.data_source.dataset_id,
                dataset_version_id=w_req.data_source.dataset_version_id,
                cleaning_run_id=w_req.data_source.cleaning_run_id,
                expected_source_checksum=validated.expected_source_checksum,
                configuration=validated.configuration,
                data_source_config=validated.data_source_config,
                dashboard_default_filters=default_filters_clean,
                use_cache=False,
            )
            widget_previews.append(preview_data)

        return {
            "validated_config": {
                "name": clean_name,
                "description": request.description,
                "layout_config": layout_cfg.model_dump(mode="json"),
                "theme_config": theme_clean,
                "default_filters": default_filters_clean,
                "widget_count": len(validated_pairs),
            },
            "layout_validation": layout_validation,
            "widget_validations": widget_validations,
            "widget_previews": widget_previews,
            "warnings": warnings,
            "safe_to_save": True,
        }

    @classmethod
    def generate_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        project_id: uuid.UUID,
        request: DashboardGenerateRequest,
    ) -> dict[str, Any]:
        """Automatically generate and persist a DRAFT dashboard from a dataset source."""
        ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
        )
        clean_name, name_norm = _normalize_dashboard_name(request.name)
        if DashboardRepository.get_active_by_normalized_name(
            db, project_id=ctx.project.id, name_normalized=name_norm
        ):
            raise ConflictError(
                f"An active dashboard named '{clean_name}' already exists in this project.",
                details={"code": "DUPLICATE_DASHBOARD_NAME"},
            )

        rec_res = recommend_dashboard_widgets(
            db,
            actor,
            settings,
            storage,
            project_id=project_id,
            request=DashboardRecommendRequest(
                dataset_id=request.dataset_id,
                dataset_version_id=request.dataset_version_id,
                cleaning_run_id=request.cleaning_run_id,
                preferred_sections=request.preferred_sections,
                max_widgets=min(request.max_widgets, settings.DASHBOARD_MAX_WIDGETS),
            ),
            layout_config=request.layout_preferences,
        )
        if not rec_res["can_generate"] or not rec_res["recommendations"]:
            raise ValidationError(
                "Unable to generate dashboard: source dataset has no usable analytical columns "
                "or rows.",
                details={"code": "NO_USABLE_WIDGETS", "warnings": rec_res["warnings"]},
            )

        dashboard_id = uuid.uuid4()
        dashboard = Dashboard(
            id=dashboard_id,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            name=clean_name,
            description=request.description,
            status=DashboardStatus.DRAFT,
            visibility="project_members",
            version_number=1,
            layout_config=request.layout_preferences.model_dump(mode="json"),
            theme_config=build_theme_from_preset("minimal", mode="light"),
            default_filters=[],
            metadata_json={
                "generated_from": {
                    "dataset_id": str(request.dataset_id),
                    "dataset_version_id": str(request.dataset_version_id),
                    "cleaning_run_id": str(request.cleaning_run_id)
                    if request.cleaning_run_id
                    else None,
                    "source_kind": rec_res["source_kind"],
                    "source_checksum_sha256": rec_res["source_checksum_sha256"],
                },
                "sections_generated": rec_res["sections_available"],
            },
            created_by=actor.user_id,
            updated_by=actor.user_id,
        )

        widgets: list[DashboardWidget] = []
        for rec in rec_res["recommendations"]:
            ds_spec = WidgetSourceSpec.model_validate(rec["data_source"])
            validated = validate_widget_definition(
                db,
                actor,
                settings,
                storage,
                project_id=ctx.project.id,
                workspace_id=ctx.workspace.id,
                widget_type=rec["widget_type"],
                chart_type=rec["chart_type"],
                data_source=ds_spec,
                configuration=rec["configuration"],
                display_options=rec.get("display_options"),
            )
            widgets.append(
                DashboardWidget(
                    id=uuid.uuid4(),
                    workspace_id=ctx.workspace.id,
                    project_id=ctx.project.id,
                    dashboard_id=dashboard_id,
                    dataset_id=ds_spec.dataset_id,
                    dataset_version_id=ds_spec.dataset_version_id,
                    cleaning_run_id=ds_spec.cleaning_run_id,
                    expected_source_checksum=validated.expected_source_checksum,
                    title=rec["title"],
                    description=rec["description"],
                    widget_type=validated.widget_type,
                    chart_type=validated.chart_type,
                    position_x=rec["position_x"],
                    position_y=rec["position_y"],
                    width=rec["width"],
                    height=rec["height"],
                    display_order=rec["display_order"],
                    configuration=validated.configuration,
                    data_source_config=validated.data_source_config,
                    display_options=validated.display_options,
                    is_visible=True,
                )
            )

        _validate_all_widget_layouts(widgets, dashboard.layout_config)

        try:
            DashboardRepository.create_dashboard(db, dashboard)
            DashboardRepository.create_widgets(db, widgets)
            _create_revision_record(
                db,
                dashboard,
                widgets,
                actor_id=actor.user_id,
                change_summary="Initial automatically generated dashboard draft",
            )
            db.commit()
            db.refresh(dashboard)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(
                f"An active dashboard named '{clean_name}' already exists in this project.",
                details={"code": "DUPLICATE_DASHBOARD_NAME"},
            ) from exc

        gen_summary = {
            "widget_count": len(widgets),
            "sections_available": rec_res["sections_available"],
            "warnings": rec_res["warnings"],
            "source_kind": rec_res["source_kind"],
            "source_checksum_sha256": rec_res["source_checksum_sha256"],
        }
        return cls._format_dashboard_detail(
            dashboard,
            widgets,
            serving_snapshot="draft",
            generation_summary=gen_summary,
        )

    @classmethod
    def create_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        storage: StorageBackend,
        project_id: uuid.UUID,
        request: DashboardCreateRequest,
    ) -> dict[str, Any]:
        ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
        )
        if len(request.widgets) > settings.DASHBOARD_MAX_WIDGETS:
            raise ValidationError(
                f"Dashboard cannot exceed {settings.DASHBOARD_MAX_WIDGETS} widgets.",
                details={"code": "TOO_MANY_WIDGETS"},
            )

        clean_name, name_norm = _normalize_dashboard_name(request.name)
        if DashboardRepository.get_active_by_normalized_name(
            db, project_id=ctx.project.id, name_normalized=name_norm
        ):
            raise ConflictError(
                f"An active dashboard named '{clean_name}' already exists in this project.",
                details={"code": "DUPLICATE_DASHBOARD_NAME"},
            )

        theme_clean = validate_and_normalize_theme(request.theme_config, settings)
        default_filters_clean = validate_dashboard_default_filters(
            db,
            ctx.workspace.id,
            ctx.project.id,
            request.default_filters,
            settings,
            actor=actor,
            storage=storage,
        )

        dashboard_id = uuid.uuid4()
        dashboard = Dashboard(
            id=dashboard_id,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            name=clean_name,
            description=request.description,
            status=DashboardStatus.DRAFT,
            visibility="project_members",
            version_number=1,
            layout_config=request.layout_config.model_dump(mode="json"),
            theme_config=theme_clean,
            default_filters=default_filters_clean,
            metadata_json=request.metadata,
            created_by=actor.user_id,
            updated_by=actor.user_id,
        )

        widgets: list[DashboardWidget] = []
        for idx, w_req in enumerate(request.widgets):
            validated = validate_widget_definition(
                db,
                actor,
                settings,
                storage,
                project_id=ctx.project.id,
                workspace_id=ctx.workspace.id,
                widget_type=w_req.widget_type,
                chart_type=w_req.chart_type,
                data_source=w_req.data_source,
                configuration=w_req.configuration,
                display_options=w_req.display_options,
            )
            widgets.append(
                DashboardWidget(
                    id=uuid.uuid4(),
                    workspace_id=ctx.workspace.id,
                    project_id=ctx.project.id,
                    dashboard_id=dashboard_id,
                    dataset_id=w_req.data_source.dataset_id,
                    dataset_version_id=w_req.data_source.dataset_version_id,
                    cleaning_run_id=w_req.data_source.cleaning_run_id,
                    expected_source_checksum=validated.expected_source_checksum,
                    title=w_req.title,
                    description=w_req.description,
                    widget_type=validated.widget_type,
                    chart_type=validated.chart_type,
                    position_x=w_req.position_x,
                    position_y=w_req.position_y,
                    width=w_req.width,
                    height=w_req.height,
                    display_order=w_req.display_order or idx,
                    configuration=validated.configuration,
                    data_source_config=validated.data_source_config,
                    display_options=validated.display_options,
                    is_visible=w_req.is_visible,
                )
            )

        _validate_all_widget_layouts(widgets, dashboard.layout_config)

        try:
            DashboardRepository.create_dashboard(db, dashboard)
            DashboardRepository.create_widgets(db, widgets)
            _create_revision_record(
                db,
                dashboard,
                widgets,
                actor_id=actor.user_id,
                change_summary="Initial dashboard draft created",
            )
            db.commit()
            db.refresh(dashboard)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(
                f"An active dashboard named '{clean_name}' already exists in this project.",
                details={"code": "DUPLICATE_DASHBOARD_NAME"},
            ) from exc

        return cls._format_dashboard_detail(
            dashboard, widgets, serving_snapshot="draft"
        )

    @staticmethod
    def list_dashboards(
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        status: DashboardStatus | None = None,
        search: str | None = None,
        sort_by: str = "updated_at",
        sort_order: str = "desc",
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Dashboard], int]:
        ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER
        return DashboardRepository.list_dashboards(
            db,
            workspace_id=ctx.workspace.id,
            project_id=ctx.project.id,
            status=status,
            published_only=is_viewer,
            search=search,
            sort_by=sort_by,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )

    @classmethod
    def get_dashboard_detail(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        *,
        snapshot: Literal["auto", "draft", "published"] = "auto",
    ) -> dict[str, Any]:
        dashboard, ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.VIEW_PUBLISHED_DASHBOARD,
            include_widgets=True,
        )
        is_viewer = ctx.effective_project_role == ProjectRole.VIEWER

        if is_viewer:
            if snapshot == "draft" or dashboard.status != DashboardStatus.PUBLISHED:
                raise ForbiddenError("Viewers may only access published dashboards.")
            use_published = True
        else:
            use_published = snapshot == "published"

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
                raise NotFoundError("Published dashboard snapshot not found.")
            return cls._format_published_detail(dashboard, rev)

        return cls._format_dashboard_detail(
            dashboard, list(dashboard.widgets), serving_snapshot="draft"
        )

    @classmethod
    def update_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        settings: Settings,
        dashboard_id: uuid.UUID,
        request: DashboardUpdateRequest,
        *,
        storage: StorageBackend | None = None,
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

        if request.name is not None:
            clean_name, name_norm = _normalize_dashboard_name(request.name)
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

        if request.description is not None:
            dashboard.description = request.description
        if request.layout_config is not None:
            new_layout = request.layout_config.model_dump(mode="json")
            _validate_all_widget_layouts(list(dashboard.widgets), new_layout)
            dashboard.layout_config = new_layout
        if request.theme_config is not None:
            dashboard.theme_config = validate_and_normalize_theme(request.theme_config, settings)
        if request.default_filters is not None:
            dashboard.default_filters = validate_dashboard_default_filters(
                db,
                dashboard.workspace_id,
                dashboard.project_id,
                request.default_filters,
                settings,
                actor=actor,
                storage=storage,
                widgets=list(dashboard.widgets),
            )
        if request.metadata is not None:
            dashboard.metadata_json = request.metadata

        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary="Updated dashboard configuration",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, list(dashboard.widgets), serving_snapshot="draft"
        )

    @staticmethod
    def archive_dashboard(
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        *,
        expected_version: int | None = None,
    ) -> Dashboard:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.MANAGE_PROJECT_SETTINGS,
            for_update=True,
            include_widgets=True,
        )
        if dashboard.status == DashboardStatus.ARCHIVED:
            raise ConflictError("Dashboard is already archived.")
        _check_expected_version(dashboard, expected_version)

        now = datetime.now(UTC)
        dashboard.status = DashboardStatus.ARCHIVED
        dashboard.archived_at = now
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        _create_revision_record(
            db,
            dashboard,
            list(dashboard.widgets),
            actor_id=actor.user_id,
            change_summary="Archived dashboard",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return dashboard

    @classmethod
    def duplicate_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: DashboardDuplicateRequest,
    ) -> dict[str, Any]:
        source_dash, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.CREATE_CUSTOMIZE_DASHBOARD,
            include_widgets=True,
        )
        clean_name, name_norm = _normalize_dashboard_name(request.name)
        if DashboardRepository.get_active_by_normalized_name(
            db, project_id=source_dash.project_id, name_normalized=name_norm
        ):
            raise ConflictError(
                f"An active dashboard named '{clean_name}' already exists in this project.",
                details={"code": "DUPLICATE_DASHBOARD_NAME"},
            )

        id_map: dict[str, str] = {str(w.id): str(uuid.uuid4()) for w in source_dash.widgets}
        new_id = uuid.uuid4()
        remapped_filters: list[dict[str, Any]] = []
        for f in source_dash.default_filters or []:
            fc = dict(f)
            if fc.get("target_widget_ids"):
                fc["target_widget_ids"] = [
                    id_map.get(str(wid), str(wid)) for wid in fc["target_widget_ids"]
                ]
            remapped_filters.append(fc)

        new_dash = Dashboard(
            id=new_id,
            workspace_id=source_dash.workspace_id,
            project_id=source_dash.project_id,
            name=clean_name,
            description=request.description
            if request.description is not None
            else source_dash.description,
            status=DashboardStatus.DRAFT,
            visibility="project_members",
            version_number=1,
            layout_config=dict(source_dash.layout_config or {}),
            theme_config=dict(source_dash.theme_config or {}),
            default_filters=remapped_filters,
            metadata_json={
                **dict(source_dash.metadata_json or {}),
                "duplicated_from_dashboard_id": str(source_dash.id),
            },
            created_by=actor.user_id,
            updated_by=actor.user_id,
        )

        copied_widgets: list[DashboardWidget] = []
        for w in source_dash.widgets:
            disp_copy = dict(w.display_options or {})
            if disp_copy.get("interactions"):
                new_ints = []
                for inter in disp_copy["interactions"]:
                    ic = dict(inter)
                    ic["source_widget_id"] = id_map.get(
                        str(ic.get("source_widget_id")), str(ic.get("source_widget_id"))
                    )
                    ic["targets"] = [
                        {
                            **tgt,
                            "target_widget_id": id_map.get(
                                str(tgt.get("target_widget_id")), str(tgt.get("target_widget_id"))
                            ),
                        }
                        for tgt in (ic.get("targets") or [])
                    ]
                    new_ints.append(ic)
                disp_copy["interactions"] = new_ints

            copied_widgets.append(
                DashboardWidget(
                    id=uuid.UUID(id_map[str(w.id)]),
                    workspace_id=source_dash.workspace_id,
                    project_id=source_dash.project_id,
                    dashboard_id=new_id,
                    dataset_id=w.dataset_id,
                    dataset_version_id=w.dataset_version_id,
                    cleaning_run_id=w.cleaning_run_id,
                    expected_source_checksum=w.expected_source_checksum,
                    title=w.title,
                    description=w.description,
                    widget_type=w.widget_type,
                    chart_type=w.chart_type,
                    position_x=w.position_x,
                    position_y=w.position_y,
                    width=w.width,
                    height=w.height,
                    display_order=w.display_order,
                    configuration=dict(w.configuration or {}),
                    data_source_config=dict(w.data_source_config or {}),
                    display_options=disp_copy,
                    is_visible=w.is_visible,
                )
            )

        DashboardRepository.create_dashboard(db, new_dash)
        DashboardRepository.create_widgets(db, copied_widgets)
        _create_revision_record(
            db,
            new_dash,
            copied_widgets,
            actor_id=actor.user_id,
            change_summary=f"Duplicated from dashboard {source_dash.id}",
        )
        db.commit()
        db.refresh(new_dash)
        return cls._format_dashboard_detail(
            new_dash, copied_widgets, serving_snapshot="draft"
        )

    @classmethod
    def publish_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        request: DashboardPublishRequest,
    ) -> dict[str, Any]:
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.PUBLISH_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, request.expected_version)

        widgets = list(dashboard.widgets)
        if not widgets:
            raise ValidationError(
                "Cannot publish an empty dashboard with zero widgets.",
                details={"code": "EMPTY_DASHBOARD_CANNOT_PUBLISH"},
            )
        _validate_all_widget_layouts(widgets, dashboard.layout_config)

        now = datetime.now(UTC)
        dashboard.status = DashboardStatus.PUBLISHED
        dashboard.published_at = now
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        rev = _create_revision_record(
            db,
            dashboard,
            widgets,
            actor_id=actor.user_id,
            change_summary=request.change_summary,
            is_published_snapshot=True,
            published_at=now,
        )
        dashboard.published_revision_id = rev.id
        dashboard.published_revision_number = rev.revision_number
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, widgets, serving_snapshot="draft"
        )

    @classmethod
    def unpublish_dashboard(
        cls,
        db: Session,
        actor: ActorIdentity,
        dashboard_id: uuid.UUID,
        *,
        expected_version: int | None = None,
    ) -> dict[str, Any]:
        """Return a published dashboard cleanly to DRAFT while preserving revision snapshots."""
        dashboard, _ctx = _resolve_dashboard_access(
            db,
            actor,
            dashboard_id,
            ProjectPermission.PUBLISH_DASHBOARD,
            for_update=True,
            include_widgets=True,
        )
        _ensure_not_archived(dashboard)
        _check_expected_version(dashboard, expected_version)
        if dashboard.status != DashboardStatus.PUBLISHED:
            raise ConflictError("Dashboard is not currently published.")

        dashboard.status = DashboardStatus.DRAFT
        dashboard.published_revision_id = None
        dashboard.published_revision_number = None
        _bump_dashboard_version_atomic(db, dashboard, updated_by=actor.user_id)

        widgets = list(dashboard.widgets)
        _create_revision_record(
            db,
            dashboard,
            widgets,
            actor_id=actor.user_id,
            change_summary="Unpublished dashboard to DRAFT",
        )
        _commit_dashboard_transaction(db)
        db.refresh(dashboard)
        return cls._format_dashboard_detail(
            dashboard, widgets, serving_snapshot="draft"
        )
