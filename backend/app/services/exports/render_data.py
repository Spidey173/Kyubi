"""Orchestration for bounded dataset exports, dashboard exports, job queue & safety."""

from __future__ import annotations

import logging
import uuid
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.exceptions import (
    AppError,
    ConflictError,
    ForbiddenError,
    NotFoundError,
    StorageObjectNotFoundError,
)
from app.models.enums import (
    ChartType,
    ExportFormat,
    WidgetType,
)
from app.schemas.analytics import FilterGroup
from app.services.analytics_source import (
    ResolvedAnalyticalSource,
)
from app.services.dashboard_data_service import execute_widget_data
from app.services.export_chart_renderer import render_widget_chart_png
from app.services.permission_service import ActorIdentity
from app.storage.base import StorageBackend

logger = logging.getLogger(__name__)

_CONTENT_TYPES: dict[ExportFormat, str] = {
    ExportFormat.CSV: "text/csv; charset=utf-8",
    ExportFormat.XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ExportFormat.PDF: "application/pdf",
}


def _assert_source_checksums(storage: StorageBackend, source: ResolvedAnalyticalSource) -> None:
    """Verify raw & analytical artifacts still exist and match recorded SHA-256 digests."""
    if not storage.exists(source.version.raw_storage_key) or not storage.exists(source.storage_key):
        raise AppError(
            "Requested export source artifact is unavailable in storage.",
            code="EXPORT_SOURCE_UNAVAILABLE",
            status_code=409,
        )
    raw_meta = storage.get_metadata(source.version.raw_storage_key)
    if raw_meta.sha256 != source.version.checksum_sha256:
        raise AppError(
            "Raw dataset artifact failed SHA-256 integrity verification.",
            code="EXPORT_SOURCE_CHECKSUM_MISMATCH",
            status_code=409,
        )
    if source.cleaning_run is not None:
        clean_meta = storage.get_metadata(source.storage_key)
        if (
            source.cleaning_run.output_checksum_sha256
            and clean_meta.sha256 != source.cleaning_run.output_checksum_sha256
        ):
            raise AppError(
                "Cleaned artifact failed SHA-256 integrity verification.",
                code="EXPORT_SOURCE_CHECKSUM_MISMATCH",
                status_code=409,
            )

def _format_row_cap(fmt: ExportFormat, scope: str, settings: Settings) -> int:
    if fmt == ExportFormat.PDF:
        return settings.EXPORT_MAX_PDF_ROWS
    if fmt == ExportFormat.XLSX:
        return settings.EXPORT_MAX_XLSX_ROWS
    return settings.EXPORT_MAX_ROWS

def _build_dashboard_render_data(
    db: Session,
    actor: ActorIdentity | None,
    settings: Settings,
    storage: StorageBackend,
    *,
    dashboard_id: uuid.UUID,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID,
    dashboard_title: str,
    dashboard_description: str | None,
    snapshot_label: str,
    revision_id: uuid.UUID | None,
    revision_number: int | None,
    draft_version_number: int | None,
    default_filters: list[dict[str, Any]],
    widgets_snapshot: list[dict[str, Any]],
    export_format: ExportFormat,
    widget_ids: list[uuid.UUID] | None,
    dashboard_filter_overrides: dict[str, Any],
    runtime_filters: FilterGroup | None,
    include_descriptions: bool,
    strict_format_compatibility: bool,
    verified_share_scope: tuple[uuid.UUID, uuid.UUID] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[tuple[str, Any]], int, list[str]]:
    """Execute visible widgets via Phase 6 dashboard_data_service cleanly for export rendering."""
    visible_widgets = [w for w in widgets_snapshot if bool(w.get("is_visible", True))]
    if widget_ids is not None:
        requested = [str(wid) for wid in widget_ids]
        by_id = {str(w["id"]): w for w in visible_widgets}
        all_by_id = {str(w["id"]): w for w in widgets_snapshot}
        selected: list[dict[str, Any]] = []
        for wid_str in requested:
            if wid_str not in all_by_id:
                raise NotFoundError(f"Widget '{wid_str}' not found in selected dashboard snapshot.")
            if wid_str not in by_id:
                raise ForbiddenError(f"Hidden widget '{wid_str}' cannot be exported.")
            selected.append(by_id[wid_str])
    else:
        selected = visible_widgets

    if len(selected) > settings.EXPORT_MAX_DASHBOARD_WIDGETS:
        raise AppError(
            f"Dashboard export cannot exceed {settings.EXPORT_MAX_DASHBOARD_WIDGETS} widgets.",
            code="EXPORT_LIMIT_EXCEEDED",
            status_code=422,
        )

    warnings: list[str] = []
    if export_format == ExportFormat.CSV and strict_format_compatibility:
        has_chart = any(str(w.get("widget_type")) == WidgetType.CHART.value for w in selected)
        if has_chart:
            raise AppError(
                "Strict CSV format requested on dashboard containing chart visualizations; "
                "use PDF or XLSX or disable strict_format_compatibility.",
                code="EXPORT_FORMAT_UNSUPPORTED",
                status_code=422,
            )

    kpi_rows: list[list[Any]] = []
    quality_rows: list[list[Any]] = []
    text_insights: list[list[Any]] = []
    pdf_sections: list[dict[str, Any]] = []
    xlsx_sheets: list[dict[str, Any]] = []
    csv_sections: list[dict[str, Any]] = []
    total_data_rows = 0

    meta_pairs: list[tuple[str, Any]] = [
        ("Dashboard", dashboard_title),
        ("Snapshot Mode", snapshot_label),
        ("Revision Number", revision_number if revision_number is not None else "Draft"),
        ("Revision ID", str(revision_id) if revision_id else "N/A"),
        ("Draft Version", draft_version_number if draft_version_number is not None else "N/A"),
        ("Widgets Exported", len(selected)),
        ("Export Format", export_format.value.upper()),
    ]
    if include_descriptions and dashboard_description:
        meta_pairs.insert(1, ("Description", dashboard_description))

    for w in selected:
        w_type = WidgetType(w["widget_type"])
        c_type = ChartType(w["chart_type"]) if w.get("chart_type") else None
        ds_id = uuid.UUID(str(w["dataset_id"])) if w.get("dataset_id") else None
        ver_id = uuid.UUID(str(w["dataset_version_id"])) if w.get("dataset_version_id") else None
        cr_id = uuid.UUID(str(w["cleaning_run_id"])) if w.get("cleaning_run_id") else None

        try:
            data = execute_widget_data(
                db,
                actor,
                settings,
                storage,
                dashboard_id=dashboard_id,
                widget_id=uuid.UUID(str(w["id"])),
                project_id=project_id,
                workspace_id=workspace_id,
                title=str(w["title"]),
                widget_type=w_type,
                chart_type=c_type,
                dataset_id=ds_id,
                dataset_version_id=ver_id,
                cleaning_run_id=cr_id,
                expected_source_checksum=w.get("expected_source_checksum"),
                configuration=dict(w.get("configuration") or {}),
                data_source_config=dict(w.get("data_source_config") or {}),
                dashboard_default_filters=default_filters,
                dashboard_filter_overrides=dashboard_filter_overrides,
                runtime_filters=runtime_filters,
                page=1,
                page_size=min(settings.DASHBOARD_MAX_TABLE_ROWS, settings.EXPORT_MAX_PDF_ROWS),
                use_cache=False,
                verified_share_scope=verified_share_scope,
            )
        except ConflictError as exc:
            code = (exc.details or {}).get("code") if isinstance(exc.details, dict) else None
            if code == "SOURCE_CHECKSUM_MISMATCH":
                raise AppError(
                    "Widget dataset source checksum changed since dashboard configuration.",
                    code="EXPORT_SOURCE_CHECKSUM_MISMATCH",
                    status_code=409,
                ) from exc
            raise AppError(
                exc.message,
                code="EXPORT_SOURCE_UNAVAILABLE",
                status_code=409,
            ) from exc
        except StorageObjectNotFoundError as exc:
            raise AppError(
                "One or more underlying widget dataset artifacts could not be located.",
                code="EXPORT_SOURCE_UNAVAILABLE",
                status_code=409,
            ) from exc

        w_desc = w.get("description") if include_descriptions else None
        w_warns = list(data.get("warnings") or [])
        warnings.extend(w_warns)

        if w_type == WidgetType.KPI:
            val = data["values"][0] if data.get("values") else None
            meta = data.get("metadata") or {}
            kpi_rows.append(
                [
                    w["title"],
                    meta.get("column"),
                    meta.get("function"),
                    val,
                    meta.get("matched_rows"),
                ]
            )
            pdf_sections.append(
                {
                    "title": str(w["title"]),
                    "description": w_desc,
                    "kpi_label": (
                        f"{meta.get('function', 'Metric')} ({meta.get('column') or 'rows'})"
                    ),
                    "kpi_value": val if val is not None else "N/A",
                    "warnings": w_warns,
                }
            )
            csv_sections.append(
                {
                    "title": f"KPI: {w['title']}",
                    "headers": ["Title", "Column", "Function", "Value", "Matched Rows"],
                    "rows": [kpi_rows[-1]],
                }
            )
            total_data_rows += 1

        elif w_type == WidgetType.TEXT:
            txt = (data.get("metadata") or {}).get("content", "")
            text_insights.append([w["title"], txt])
            pdf_sections.append(
                {
                    "title": str(w["title"]),
                    "description": w_desc,
                    "text_body": txt or "(Empty text widget)",
                    "warnings": w_warns,
                }
            )
            csv_sections.append(
                {
                    "title": f"Insight: {w['title']}",
                    "headers": ["Title", "Content"],
                    "rows": [[w["title"], txt]],
                }
            )
            total_data_rows += 1

        elif w_type == WidgetType.QUALITY:
            issues = list(data.get("rows") or [])
            for iss in issues:
                quality_rows.append(
                    [
                        w["title"],
                        iss.get("issue_code"),
                        iss.get("severity"),
                        iss.get("column_name"),
                        iss.get("affected_row_count"),
                        iss.get("affected_percentage"),
                        iss.get("description"),
                    ]
                )
            hdrs = [
                "Issue Code",
                "Severity",
                "Column",
                "Affected Rows",
                "Affected %",
                "Description",
            ]
            q_rows = [
                [
                    i.get("issue_code"),
                    i.get("severity"),
                    i.get("column_name"),
                    i.get("affected_row_count"),
                    i.get("affected_percentage"),
                    i.get("description"),
                ]
                for i in issues
            ]
            pdf_sections.append(
                {
                    "title": f"Data Quality: {w['title']}",
                    "description": w_desc,
                    "headers": hdrs,
                    "rows": q_rows,
                    "warnings": w_warns,
                }
            )
            csv_sections.append(
                {"title": f"Quality: {w['title']}", "headers": hdrs, "rows": q_rows}
            )
            total_data_rows += max(1, len(q_rows))

        elif w_type == WidgetType.TABLE:
            fields = [
                str(f.get("name")) for f in ((data.get("data_schema") or {}).get("fields") or [])
            ]
            raw_rows = list(data.get("rows") or [])
            if not fields and raw_rows:
                fields = list(raw_rows[0].keys())
            t_rows = [[r.get(f) for f in fields] for r in raw_rows]
            pdf_rows = t_rows[: settings.EXPORT_MAX_PDF_ROWS]
            if len(t_rows) > len(pdf_rows):
                w_warns.append(f"PDF table truncated to {settings.EXPORT_MAX_PDF_ROWS} rows.")
            pdf_sections.append(
                {
                    "title": str(w["title"]),
                    "description": w_desc,
                    "headers": fields,
                    "rows": pdf_rows,
                    "warnings": w_warns,
                }
            )
            if fields:
                xlsx_sheets.append(
                    {"title": f"Table - {w['title']}", "headers": fields, "rows": t_rows}
                )
                csv_sections.append(
                    {"title": f"Table: {w['title']}", "headers": fields, "rows": t_rows}
                )
            total_data_rows += len(t_rows)

        else:
            # Chart widgets: bar, line, area, pie, donut, histogram, scatter, heatmap
            ct_str = c_type.value if c_type else "bar"
            png = (
                render_widget_chart_png(
                    title=str(w["title"]),
                    chart_type=ct_str,
                    widget_data=data,
                    max_points=settings.EXPORT_MAX_CHART_POINTS,
                )
                if export_format == ExportFormat.PDF
                else None
            )
            chart_headers, chart_rows = _tabularize_chart_data(
                ct_str, data, settings.EXPORT_MAX_CHART_POINTS
            )
            pdf_sections.append(
                {
                    "title": f"{w['title']} ({ct_str.title()} Chart)",
                    "description": w_desc,
                    "chart_png": png,
                    "headers": chart_headers if not png else [],
                    "rows": chart_rows[:40] if not png else [],
                    "warnings": w_warns,
                }
            )
            if chart_rows:
                xlsx_sheets.append(
                    {"title": f"Chart - {w['title']}", "headers": chart_headers, "rows": chart_rows}
                )
                csv_sections.append(
                    {
                        "title": f"Chart ({ct_str}): {w['title']}",
                        "headers": chart_headers,
                        "rows": chart_rows,
                    }
                )
            total_data_rows += max(1, len(chart_rows))

    # Prepend clean consolidated overview sheets for XLSX
    ordered_xlsx: list[dict[str, Any]] = []
    ordered_xlsx.append({"title": "Dashboard Summary", "key_values": meta_pairs})
    if kpi_rows:
        ordered_xlsx.append(
            {
                "title": "KPI Values",
                "headers": ["KPI Title", "Column", "Function", "Value", "Matched Rows"],
                "rows": kpi_rows,
            }
        )
    if text_insights:
        ordered_xlsx.append(
            {"title": "Text Insights", "headers": ["Title", "Content"], "rows": text_insights}
        )
    ordered_xlsx.extend(xlsx_sheets)
    if quality_rows:
        ordered_xlsx.append(
            {
                "title": "Data Quality",
                "headers": [
                    "Widget",
                    "Issue Code",
                    "Severity",
                    "Column",
                    "Affected Rows",
                    "Affected %",
                    "Description",
                ],
                "rows": quality_rows,
            }
        )
    if warnings:
        ordered_xlsx.append(
            {
                "title": "Report Metadata",
                "key_values": meta_pairs,
                "headers": ["Warning"],
                "rows": [[w] for w in dict.fromkeys(warnings)],
            }
        )

    if export_format == ExportFormat.CSV and any(
        str(w.get("widget_type")) == WidgetType.CHART.value for w in selected
    ):
        warnings.append("Dashboard charts were flattened to tabular series rows for CSV output.")

    return (
        pdf_sections,
        ordered_xlsx,
        meta_pairs,
        total_data_rows,
        warnings if export_format != ExportFormat.CSV else [*warnings, *[str(s) for s in []]],
    )

def _tabularize_chart_data(
    chart_type: str, data: dict[str, Any], max_points: int
) -> tuple[list[str], list[list[Any]]]:
    rows = list(data.get("rows") or [])
    if chart_type == "scatter":
        pts = rows[:max_points]
        return ["x", "y", "group"], [[p.get("x"), p.get("y"), p.get("group")] for p in pts]
    if chart_type == "heatmap":
        cells = rows[:max_points]
        return ["row", "column", "value"], [
            [c.get("row"), c.get("column"), c.get("value")] for c in cells
        ]

    labels = list(data.get("labels") or [])[:max_points]
    series = [s for s in (data.get("series") or []) if isinstance(s.get("data"), list)]
    headers = ["label", *[str(s.get("name", f"series_{i + 1}")) for i, s in enumerate(series)]]
    table_rows: list[list[Any]] = []
    for idx, lbl in enumerate(labels):
        row = [lbl]
        for s in series:
            sdata = s.get("data") or []
            row.append(sdata[idx] if idx < len(sdata) else None)
        table_rows.append(row)
    return headers, table_rows
