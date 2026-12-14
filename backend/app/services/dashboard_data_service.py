"""Widget data execution engine delegating to Phase 5 analytical services."""

from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
import uuid
from collections import OrderedDict
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import ConflictError, ForbiddenError, ValidationError
from app.models.enums import ChartType, DatasetStatus, QualitySeverity, WidgetType
from app.repositories.profiling_repository import ProfilingRepository
from app.schemas.analytics import (
    FilterGroup,
    FilterOperator,
    FilterRule,
)
from app.services.analytics_source import (
    ColumnDescriptor,
    inspect_parquet_descriptors,
    resolve_analytical_source,
    resolve_pinned_source_for_share,
)
from app.services.dashboards.widget_compute import _compute_widget_payload
from app.services.permission_service import ActorIdentity, ProjectPermission
from app.storage.base import StorageBackend
from app.utils.duckdb_helpers import (
    duckdb_connection,
    materialized_storage_file,
)

_MAX_CACHE_ENTRIES = 128
_CACHE_LOCK = threading.Lock()
_WIDGET_DATA_CACHE: OrderedDict[str, dict[str, Any]] = OrderedDict()

_SEVERITY_RANK: dict[str, int] = {
    QualitySeverity.CRITICAL.value: 0,
    QualitySeverity.HIGH.value: 1,
    QualitySeverity.MEDIUM.value: 2,
    QualitySeverity.LOW.value: 3,
    QualitySeverity.INFO.value: 4,
}




def clear_widget_data_cache() -> None:
    """Clear the process-local widget response cache (used in tests)."""
    with _CACHE_LOCK:
        _WIDGET_DATA_CACHE.clear()

def _collect_filter_columns(group: FilterGroup, out: set[str]) -> None:
    for item in group.conditions:
        if isinstance(item, FilterGroup):
            _collect_filter_columns(item, out)
        else:
            out.add(item.column)

def _merge_widget_filters(
    *,
    widget_id: uuid.UUID | None,
    widget_filters_raw: dict[str, Any] | None,
    dashboard_default_filters: list[dict[str, Any]],
    dashboard_filter_overrides: dict[str, Any],
    runtime_filters: FilterGroup | None,
    allowed_filter_columns: list[str],
    dataset_id: uuid.UUID,
    descriptors_by_name: dict[str, ColumnDescriptor],
    settings: Settings,
) -> tuple[FilterGroup | None, dict[str, Any], list[str]]:
    """Combine widget filters, mapped dashboard filters, and validated runtime filters."""
    warnings: list[str] = []
    combined_conditions: list[FilterGroup | FilterRule] = []
    mapped_columns: set[str] = set()
    applied_dashboard_filters: list[dict[str, Any]] = []
    ignored_dashboard_filters: list[str] = []

    if widget_filters_raw is not None:
        combined_conditions.append(FilterGroup.model_validate(widget_filters_raw))

    ds_str = str(dataset_id)
    w_str = str(widget_id) if widget_id is not None else None
    for spec in dashboard_default_filters:
        filter_id = str(spec["filter_id"])
        target_wids = spec.get("target_widget_ids")
        if target_wids is not None and (
            w_str is None or w_str not in [str(x) for x in target_wids]
        ):
            ignored_dashboard_filters.append(filter_id)
            continue

        mappings = spec.get("mappings") or []
        match = next((m for m in mappings if str(m.get("dataset_id")) == ds_str), None)
        if match is None:
            ignored_dashboard_filters.append(filter_id)
            continue

        col_name = str(match["column"])
        if col_name not in descriptors_by_name:
            ignored_dashboard_filters.append(filter_id)
            warnings.append(
                f"Dashboard filter '{filter_id}' skipped: column '{col_name}' missing from "
                "widget dataset source."
            )
            continue

        mapped_columns.add(col_name)
        op = FilterOperator(spec["operator"])
        allowed_ops = [
            FilterOperator(item) for item in (spec.get("allowed_operators") or [op.value])
        ]
        val = spec.get("default_value")
        vals = spec.get("default_values")

        if filter_id in dashboard_filter_overrides:
            if not spec.get("allow_runtime_override", True):
                raise ValidationError(
                    f"Dashboard filter '{filter_id}' does not permit runtime overrides.",
                    details={"code": "RUNTIME_FILTER_OVERRIDE_FORBIDDEN", "filter_id": filter_id},
                )
            override_payload = dashboard_filter_overrides[filter_id]
            if isinstance(override_payload, dict) and (
                "value" in override_payload
                or "values" in override_payload
                or "operator" in override_payload
            ):
                if override_payload.get("operator"):
                    req_op = FilterOperator(str(override_payload["operator"]))
                    if req_op not in allowed_ops:
                        raise ValidationError(
                            f"Operator '{req_op.value}' is not permitted for dashboard filter "
                            f"'{filter_id}'.",
                            details={
                                "code": "INVALID_FILTER_MAPPING",
                                "filter_id": filter_id,
                            },
                        )
                    op = req_op
                if "value" in override_payload or "values" in override_payload:
                    val = override_payload.get("value")
                    vals = override_payload.get("values")
            elif isinstance(override_payload, list):
                vals = override_payload
                val = None
            else:
                val = override_payload
                vals = None

        if (
            val is None
            and not vals
            and op not in (FilterOperator.IS_NULL, FilterOperator.IS_NOT_NULL)
        ):
            continue

        rule = FilterRule(column=col_name, operator=op, value=val, values=vals)
        combined_conditions.append(rule)
        applied_dashboard_filters.append(
            {"filter_id": filter_id, "column": col_name, "operator": op.value}
        )

    if ignored_dashboard_filters:
        warnings.append(
            f"Dashboard filter(s) not mapped to this widget's dataset and ignored: "
            f"{', '.join(ignored_dashboard_filters)}."
        )

    if runtime_filters is not None:
        requested_cols: set[str] = set()
        _collect_filter_columns(runtime_filters, requested_cols)
        if len(requested_cols) > settings.DASHBOARD_MAX_RUNTIME_FILTERS:
            raise ValidationError(
                "Runtime filter references exceed maximum of "
                f"{settings.DASHBOARD_MAX_RUNTIME_FILTERS}.",
                details={"code": "TOO_MANY_RUNTIME_FILTERS"},
            )
        permitted = set(allowed_filter_columns) | mapped_columns
        disallowed = sorted(requested_cols - permitted)
        if disallowed:
            raise ValidationError(
                f"Column(s) not permitted for runtime filtering on this widget: "
                f"{', '.join(disallowed)}.",
                details={
                    "code": "RUNTIME_FILTER_COLUMN_NOT_ALLOWED",
                    "columns": disallowed,
                    "allowed_columns": sorted(permitted),
                },
            )
        combined_conditions.append(runtime_filters)

    if not combined_conditions:
        return (
            None,
            {
                "widget_filters_active": widget_filters_raw is not None,
                "dashboard_filters_applied": applied_dashboard_filters,
                "ignored_dashboard_filters": ignored_dashboard_filters,
                "runtime_filters_active": runtime_filters is not None,
            },
            warnings,
        )

    merged = (
        combined_conditions[0]
        if len(combined_conditions) == 1 and isinstance(combined_conditions[0], FilterGroup)
        else FilterGroup(logic="AND", conditions=combined_conditions)
    )
    return (
        merged,
        {
            "widget_filters_active": widget_filters_raw is not None,
            "dashboard_filters_applied": applied_dashboard_filters,
            "ignored_dashboard_filters": ignored_dashboard_filters,
            "runtime_filters_active": runtime_filters is not None,
        },
        warnings,
    )

def execute_widget_data(
    db: Session,
    actor: ActorIdentity | None,
    settings: Settings,
    storage: StorageBackend,
    *,
    dashboard_id: uuid.UUID | None,
    widget_id: uuid.UUID | None,
    project_id: uuid.UUID,
    workspace_id: uuid.UUID,
    title: str,
    widget_type: WidgetType,
    chart_type: ChartType | None,
    dataset_id: uuid.UUID | None,
    dataset_version_id: uuid.UUID | None,
    cleaning_run_id: uuid.UUID | None,
    expected_source_checksum: str | None,
    configuration: dict[str, Any],
    data_source_config: dict[str, Any],
    dashboard_default_filters: list[dict[str, Any]],
    dashboard_filter_overrides: dict[str, Any] | None = None,
    runtime_filters: FilterGroup | None = None,
    page: int = 1,
    page_size: int | None = None,
    use_cache: bool = True,
    verified_share_scope: tuple[uuid.UUID, uuid.UUID] | None = None,
) -> dict[str, Any]:
    """Resolve widget source, check freshness, compile filters, and compute Phase 5 data."""
    t0 = time.perf_counter()
    overrides = dashboard_filter_overrides or {}

    if widget_type == WidgetType.TEXT and dataset_id is None:
        return {
            "dashboard_id": dashboard_id,
            "widget_id": widget_id,
            "title": title,
            "widget_type": widget_type,
            "chart_type": None,
            "data_schema": {"fields": [{"name": "content", "type": "TEXT"}]},
            "labels": [],
            "series": [],
            "values": [],
            "rows": [],
            "metadata": {"content": configuration.get("content", ""), "summary_bindings": []},
            "source_info": {"source_kind": "static"},
            "applied_filters": {"dashboard_filters_applied": []},
            "warnings": [],
            "execution_metadata": {
                "cached": False,
                "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            },
        }

    if not (dataset_id is not None and dataset_version_id is not None):
        raise ValueError("dataset_id and dataset_version_id must be set")
    if verified_share_scope is not None:
        share_ws_id, share_proj_id = verified_share_scope
        if share_ws_id != workspace_id or share_proj_id != project_id:
            raise ForbiddenError("Share token does not permit access to this dashboard scope.")
        source = resolve_pinned_source_for_share(
            db,
            storage,
            expected_workspace_id=share_ws_id,
            expected_project_id=share_proj_id,
            dataset_id=dataset_id,
            version_id=dataset_version_id,
            cleaning_run_id=cleaning_run_id,
        )
    else:
        if actor is None:
            raise ValueError("Expected actor to be set")
        source = resolve_analytical_source(
            db,
            actor,
            storage,
            dataset_id=dataset_id,
            version_id=dataset_version_id,
            cleaning_run_id=cleaning_run_id,
            permission=ProjectPermission.INSPECT_DATA,
        )
    if source.project_id != project_id or source.workspace_id != workspace_id:
        raise ForbiddenError("Widget source dataset is outside the dashboard's project scope.")

    if expected_source_checksum and expected_source_checksum != source.source_checksum_sha256:
        raise ConflictError(
            "Underlying dataset source checksum changed since this widget was configured; "
            "review or update the widget source before reading data.",
            details={
                "code": "SOURCE_CHECKSUM_MISMATCH",
                "expected_checksum": expected_source_checksum,
                "actual_checksum": source.source_checksum_sha256,
            },
        )

    source_info: dict[str, Any] = {
        "dataset_id": str(source.dataset.id),
        "dataset_name": source.dataset.name,
        "dataset_status": source.dataset.status.value,
        "dataset_archived": source.dataset.status == DatasetStatus.ARCHIVED,
        "dataset_version_id": str(source.version.id),
        "version_number": source.version.version_number,
        "cleaning_run_id": str(source.cleaning_run.id) if source.cleaning_run else None,
        "source_kind": source.source_kind,
        "source_checksum_sha256": source.source_checksum_sha256,
    }
    extra_warnings: list[str] = []
    if source.dataset.status == DatasetStatus.ARCHIVED:
        extra_warnings.append(
            "Source dataset is archived; displaying snapshot from immutable historical artifacts."
        )

    # Quality widget reads Phase 4 DatasetProfile directly without scanning Parquet
    if widget_type == WidgetType.QUALITY:
        profile = ProfilingRepository.get_profile_by_version(
            db,
            workspace_id=source.workspace_id,
            project_id=source.project_id,
            dataset_id=source.dataset.id,
            version_id=source.version.id,
        )
        min_sev = str(configuration.get("min_severity", "INFO"))
        max_issues = int(configuration.get("max_issues", 10))
        min_rank = _SEVERITY_RANK.get(min_sev, 4)

        if profile is None:
            return {
                "dashboard_id": dashboard_id,
                "widget_id": widget_id,
                "title": title,
                "widget_type": widget_type,
                "chart_type": None,
                "data_schema": {"fields": []},
                "labels": [],
                "series": [],
                "values": [],
                "rows": [],
                "metadata": {"profile_available": False},
                "source_info": source_info,
                "applied_filters": {},
                "warnings": [
                    *extra_warnings,
                    "Data quality profile has not been computed for this dataset version yet.",
                ],
                "execution_metadata": {
                    "cached": False,
                    "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                },
            }

        filtered_issues = [
            i
            for i in (profile.quality_issues or [])
            if _SEVERITY_RANK.get(str(i.get("severity", "INFO")), 4) <= min_rank
        ][:max_issues]
        sev_counts: dict[str, int] = {}
        for issue in profile.quality_issues or []:
            s = str(issue.get("severity", "INFO"))
            sev_counts[s] = sev_counts.get(s, 0) + 1

        return {
            "dashboard_id": dashboard_id,
            "widget_id": widget_id,
            "title": title,
            "widget_type": widget_type,
            "chart_type": None,
            "data_schema": {
                "fields": [
                    {"name": "issue_code", "type": "TEXT"},
                    {"name": "severity", "type": "TEXT"},
                    {"name": "column_name", "type": "TEXT"},
                    {"name": "affected_row_count", "type": "INTEGER"},
                    {"name": "affected_percentage", "type": "DECIMAL"},
                ]
            },
            "labels": list(sev_counts.keys()),
            "series": [{"name": "issue_count", "data": list(sev_counts.values())}],
            "values": [profile.issue_count],
            "rows": filtered_issues,
            "metadata": {
                "profile_available": True,
                "profile_id": str(profile.id),
                "total_rows": profile.total_rows,
                "total_columns": profile.total_columns,
                "missing_percentage": profile.missing_percentage,
                "duplicate_rows": profile.duplicate_rows,
                "columns_with_issues": profile.columns_with_issues,
                "total_issues": profile.issue_count,
                "severity_counts": sev_counts,
            },
            "source_info": source_info,
            "applied_filters": {"min_severity": min_sev},
            "warnings": extra_warnings,
            "execution_metadata": {
                "cached": False,
                "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            },
        }

    # Check bounded cache key BEFORE opening Parquet when cacheable
    allowed_cols = list(data_source_config.get("allowed_filter_columns") or [])
    cache_payload = json.dumps(
        {
            "workspace_id": str(source.workspace_id),
            "project_id": str(source.project_id),
            "dashboard_id": str(dashboard_id) if dashboard_id else None,
            "widget_id": str(widget_id) if widget_id else None,
            "dataset_version_id": str(source.version.id),
            "cleaning_run_id": str(source.cleaning_run.id) if source.cleaning_run else None,
            "source_checksum": source.source_checksum_sha256,
            "dataset_status": source.dataset.status.value,
            "dataset_name": source.dataset.name,
            "widget_type": widget_type.value,
            "chart_type": chart_type.value if chart_type else None,
            "configuration": configuration,
            "default_filters": dashboard_default_filters,
            "overrides": overrides,
            "runtime_filters": runtime_filters.model_dump(mode="json") if runtime_filters else None,
            "page": page,
            "page_size": page_size,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    cache_key = hashlib.sha256(cache_payload).hexdigest()

    if use_cache:
        with _CACHE_LOCK:
            cached = _WIDGET_DATA_CACHE.get(cache_key)
            if cached is not None:
                _WIDGET_DATA_CACHE.move_to_end(cache_key)
                cloned = copy.deepcopy(cached)
                cloned["execution_metadata"] = {
                    **cloned["execution_metadata"],
                    "cached": True,
                }
                return cloned

    with (
        materialized_storage_file(storage, source.storage_key, settings.CSV_TEMP_DIR) as pq_path,
        duckdb_connection(settings.CSV_TEMP_DIR) as conn,
    ):
        descriptors, by_name = inspect_parquet_descriptors(conn, pq_path, source.schema_columns_raw)

        merged_filters, applied_info, filter_warnings = _merge_widget_filters(
            widget_id=widget_id,
            widget_filters_raw=configuration.get("filters"),
            dashboard_default_filters=dashboard_default_filters,
            dashboard_filter_overrides=overrides,
            runtime_filters=runtime_filters,
            allowed_filter_columns=allowed_cols,
            dataset_id=source.dataset.id,
            descriptors_by_name=by_name,
            settings=settings,
        )
        all_warnings = [*extra_warnings, *filter_warnings]

        result_payload = _compute_widget_payload(
            conn=conn,
            parquet_path=pq_path,
            descriptors=descriptors,
            by_name=by_name,
            widget_type=widget_type,
            chart_type=chart_type,
            configuration=configuration,
            merged_filters=merged_filters,
            page=page,
            page_size=page_size,
            settings=settings,
            extra_warnings=all_warnings,
        )

    full_response = {
        "dashboard_id": dashboard_id,
        "widget_id": widget_id,
        "title": title,
        "widget_type": widget_type,
        "chart_type": chart_type,
        "data_schema": result_payload["data_schema"],
        "labels": result_payload.get("labels", []),
        "series": result_payload.get("series", []),
        "values": result_payload.get("values", []),
        "rows": result_payload.get("rows", []),
        "metadata": result_payload.get("metadata", {}),
        "source_info": source_info,
        "applied_filters": applied_info,
        "warnings": result_payload.get("warnings", []),
        "execution_metadata": {
            "cached": False,
            "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        },
    }

    if use_cache:
        with _CACHE_LOCK:
            _WIDGET_DATA_CACHE[cache_key] = copy.deepcopy(full_response)
            _WIDGET_DATA_CACHE.move_to_end(cache_key)
            while len(_WIDGET_DATA_CACHE) > _MAX_CACHE_ENTRIES:
                _WIDGET_DATA_CACHE.popitem(last=False)

    return full_response
