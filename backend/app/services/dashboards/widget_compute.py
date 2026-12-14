"""Widget data execution engine delegating to Phase 5 analytical services."""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any

from app.core.config import Settings
from app.models.enums import ChartType, QualitySeverity, WidgetType
from app.schemas.analytics import (
    AggregationMetricSpec,
    CorrelationAnalysisRequest,
    DistributionAnalysisRequest,
    FilterGroup,
    GroupedAggregationRequest,
    TrendAnalysisRequest,
    TrendMeasureSpec,
)
from app.services.aggregation_service import _build_metric_sql, run_grouped_aggregation
from app.services.analytics_source import (
    ColumnDescriptor,
)
from app.services.correlation_service import run_correlation_analysis
from app.services.distribution_service import run_distribution_analysis
from app.services.filter_service import compile_filter_group
from app.services.trend_service import run_trend_analysis
from app.utils.duckdb_helpers import (
    execute_duckdb_fetchall,
    quote_ident,
    to_json_scalar,
    validate_columns_exist,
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


def _compute_widget_payload(
    *,
    conn: Any,
    parquet_path: Any,
    descriptors: list[ColumnDescriptor],
    by_name: dict[str, ColumnDescriptor],
    widget_type: WidgetType,
    chart_type: ChartType | None,
    configuration: dict[str, Any],
    merged_filters: FilterGroup | None,
    page: int,
    page_size: int | None,
    settings: Settings,
    extra_warnings: list[str],
) -> dict[str, Any]:
    pq_arg = str(parquet_path)
    timeout = settings.ANALYTICS_QUERY_TIMEOUT_SECONDS
    where_sql, filter_params, _ = compile_filter_group(merged_filters, by_name, settings)

    if widget_type == WidgetType.KPI:
        metric = AggregationMetricSpec.model_validate(configuration["metric"])
        expr, _ = _build_metric_sql(metric.function, metric.column, by_name)
        alias = metric.alias or f"{metric.function.value.lower()}_{metric.column or 'rows'}"
        row = execute_duckdb_fetchall(
            conn,
            f"SELECT COUNT(*), {expr} FROM read_parquet(?) WHERE {where_sql}",  # noqa: S608
            [pq_arg, *filter_params],
            timeout_seconds=timeout,
        )[0]
        matched_rows = int(row[0] or 0)
        kpi_val = to_json_scalar(row[1])
        comp_meta: dict[str, Any] | None = None
        comp_cfg = configuration.get("comparison")
        if comp_cfg and kpi_val is not None and isinstance(kpi_val, int | float):
            if comp_cfg.get("mode") == "fixed_target" and comp_cfg.get("target_value") is not None:
                target = float(comp_cfg["target_value"])
                delta = round(float(kpi_val) - target, 6)
                pct_delta = round((delta / target) * 100.0, 2) if target != 0 else None
                comp_meta = {
                    "mode": "fixed_target",
                    "target_value": target,
                    "delta": delta,
                    "percentage_delta": pct_delta,
                }
            elif comp_cfg.get("mode") == "previous_period" and comp_cfg.get("date_column"):
                fn_trend = (
                    metric.function.value
                    if metric.function.value
                    in ("COUNT", "COUNT_DISTINCT", "SUM", "AVG", "MIN", "MAX", "MEDIAN")
                    else "COUNT"
                )
                tr = run_trend_analysis(
                    conn,
                    parquet_path,
                    by_name,
                    TrendAnalysisRequest(
                        date_column=comp_cfg["date_column"],
                        granularity=comp_cfg.get("granularity", "month"),
                        measures=[
                            TrendMeasureSpec(column=metric.column, function=fn_trend, alias=alias)
                        ],
                        filters=merged_filters,
                    ),
                    settings,
                )
                pts = tr["points"]
                if len(pts) >= 2:
                    cur_v = pts[-1].get(alias)
                    prev_v = pts[-2].get(alias)
                    if isinstance(cur_v, int | float) and isinstance(prev_v, int | float):
                        delta = round(float(cur_v) - float(prev_v), 6)
                        pct_delta = round((delta / prev_v) * 100.0, 2) if prev_v != 0 else None
                        comp_meta = {
                            "mode": "previous_period",
                            "current_period": pts[-1]["period"],
                            "previous_period": pts[-2]["period"],
                            "current_value": cur_v,
                            "previous_value": prev_v,
                            "delta": delta,
                            "percentage_delta": pct_delta,
                        }

        return {
            "data_schema": {"fields": [{"name": alias, "type": "DECIMAL"}]},
            "labels": [alias],
            "values": [kpi_val],
            "series": [{"name": alias, "data": [kpi_val]}],
            "metadata": {
                "matched_rows": matched_rows,
                "function": metric.function.value,
                "column": metric.column,
                "number_format": configuration.get("number_format", "number"),
                "comparison": comp_meta,
            },
            "warnings": extra_warnings,
        }

    if widget_type == WidgetType.TABLE:
        cols: list[str] = list(configuration["columns"])
        validate_columns_exist(cols, by_name.keys())
        eff_page_size = min(
            int(page_size or configuration.get("page_size", 20)),
            settings.DASHBOARD_MAX_TABLE_ROWS,
        )
        eff_page = max(1, page)
        offset = (eff_page - 1) * eff_page_size

        sort_by = configuration.get("sort_by")
        sort_order = "DESC" if configuration.get("sort_order") == "desc" else "ASC"
        order_clause = ""
        if sort_by and sort_by in by_name:
            order_clause = f" ORDER BY {quote_ident(sort_by)} {sort_order} NULLS LAST"

        cnt_row = execute_duckdb_fetchall(
            conn,
            f"SELECT COUNT(*) FROM read_parquet(?) WHERE {where_sql}",  # noqa: S608
            [pq_arg, *filter_params],
            timeout_seconds=timeout,
        )[0]
        total_rows = int(cnt_row[0] or 0)

        cols_sql = ", ".join(quote_ident(c) for c in cols)
        raw_rows = execute_duckdb_fetchall(
            conn,
            f"SELECT {cols_sql} FROM read_parquet(?) WHERE {where_sql}"  # noqa: S608
            f"{order_clause} LIMIT ? OFFSET ?",
            [pq_arg, *filter_params, eff_page_size, offset],
            timeout_seconds=timeout,
        )
        formatted_rows = [
            {cols[idx]: to_json_scalar(r[idx]) for idx in range(len(cols))} for r in raw_rows
        ]
        schema_fields = [{"name": c, "type": by_name[c].inferred_type} for c in cols]
        return {
            "data_schema": {"fields": schema_fields},
            "rows": formatted_rows,
            "metadata": {
                "page": eff_page,
                "page_size": eff_page_size,
                "total_rows": total_rows,
                "sort_by": sort_by,
                "sort_order": sort_order.lower(),
            },
            "warnings": extra_warnings,
        }

    if widget_type == WidgetType.TEXT:
        bindings_out: list[dict[str, Any]] = []
        for b in configuration.get("summary_bindings", []):
            expr, _ = _build_metric_sql(b["function"], b.get("column"), by_name)
            row = execute_duckdb_fetchall(
                conn,
                f"SELECT {expr} FROM read_parquet(?) WHERE {where_sql}",  # noqa: S608
                [pq_arg, *filter_params],
                timeout_seconds=timeout,
            )[0]
            bindings_out.append({"label": b["label"], "value": to_json_scalar(row[0])})
        return {
            "data_schema": {"fields": [{"name": "content", "type": "TEXT"}]},
            "metadata": {
                "content": configuration.get("content", ""),
                "summary_bindings": bindings_out,
            },
            "warnings": extra_warnings,
        }

    # Chart widgets
    if chart_type == ChartType.BAR:
        dim = configuration["dimension_column"]
        series_col = configuration.get("series_column")
        group_cols = [dim, series_col] if series_col else [dim]
        measures = [AggregationMetricSpec.model_validate(m) for m in configuration["measures"]]
        agg = run_grouped_aggregation(
            conn,
            parquet_path,
            by_name,
            GroupedAggregationRequest(
                group_by=group_cols,
                metrics=measures,
                filters=merged_filters,
                sort_by=configuration.get("sort_by"),
                sort_order=configuration.get("sort_order", "desc"),
                limit=int(configuration.get("limit", 15)),
            ),
            settings,
        )
        metric_aliases = [m["alias"] for m in agg["metrics"]]
        if series_col:
            # Pivot grouped rows cleanly into labels + per-series aligned data
            x_labels = list(dict.fromkeys(str(r[dim]) for r in agg["rows"]))
            series_names = list(dict.fromkeys(str(r[series_col]) for r in agg["rows"]))
            primary = metric_aliases[0]
            lookup = {(str(r[dim]), str(r[series_col])): r.get(primary) for r in agg["rows"]}
            series_out = [
                {"name": s_name, "data": [lookup.get((xl, s_name), 0) for xl in x_labels]}
                for s_name in series_names
            ]
        else:
            x_labels = [str(r[dim]) for r in agg["rows"]]
            series_out = [
                {"name": alias, "data": [r.get(alias) for r in agg["rows"]]}
                for alias in metric_aliases
            ]
        return {
            "data_schema": {
                "dimension": dim,
                "series_column": series_col,
                "metrics": agg["metrics"],
            },
            "labels": x_labels,
            "series": series_out,
            "values": series_out[0]["data"] if series_out else [],
            "rows": agg["rows"],
            "metadata": {
                "variant": configuration.get("variant", "vertical"),
                "matched_rows": agg["matched_rows"],
                "total_groups": agg["total_groups"],
                "truncated": agg["truncated"],
            },
            "warnings": [*extra_warnings, *agg["warnings"]],
        }

    if chart_type in (ChartType.LINE, ChartType.AREA):
        if configuration.get("mode", "time_series") == "time_series":
            t_measures = [
                TrendMeasureSpec(
                    column=m.get("column"),
                    function=m["function"],
                    alias=m.get("alias"),
                )
                for m in configuration["measures"]
            ]
            tr = run_trend_analysis(
                conn,
                parquet_path,
                by_name,
                TrendAnalysisRequest(
                    date_column=configuration["date_column"],
                    granularity=configuration.get("granularity", "month"),
                    measures=t_measures,
                    group_by_column=configuration.get("group_by_column"),
                    missing_periods=configuration.get("missing_periods", "omit"),
                    filters=merged_filters,
                ),
                settings,
            )
            aliases = [m["alias"] for m in tr["measures"]]
            if tr.get("group_by_column"):
                labels = list(dict.fromkeys(p["period"] for p in tr["points"]))
                groups = list(dict.fromkeys(p["series_group"] for p in tr["points"]))
                primary = aliases[0]
                lookup = {(p["period"], p["series_group"]): p.get(primary) for p in tr["points"]}
                series_out = [
                    {"name": g, "data": [lookup.get((lb, g)) for lb in labels]} for g in groups
                ]
            else:
                labels = [p["period"] for p in tr["points"]]
                series_out = [
                    {"name": alias, "data": [p.get(alias) for p in tr["points"]]}
                    for alias in aliases
                ]
            return {
                "data_schema": {
                    "mode": "time_series",
                    "date_column": tr["date_column"],
                    "granularity": tr["granularity"],
                    "measures": tr["measures"],
                },
                "labels": labels,
                "series": series_out,
                "values": series_out[0]["data"] if series_out else [],
                "rows": tr["points"],
                "metadata": {
                    "timezone_assumption": tr["timezone_assumption"],
                    "matched_rows": tr["matched_rows"],
                    "valid_date_count": tr["valid_date_count"],
                    "invalid_date_count": tr["invalid_date_count"],
                },
                "warnings": [*extra_warnings, *tr["warnings"]],
            }

        dim = configuration["dimension_column"]
        measures = [AggregationMetricSpec.model_validate(m) for m in configuration["measures"]]
        agg = run_grouped_aggregation(
            conn,
            parquet_path,
            by_name,
            GroupedAggregationRequest(
                group_by=[dim],
                metrics=measures,
                filters=merged_filters,
                sort_by=dim,
                sort_order="asc",
                limit=int(configuration.get("limit", 50)),
            ),
            settings,
        )
        labels = [str(r[dim]) for r in agg["rows"]]
        aliases = [m["alias"] for m in agg["metrics"]]
        series_out = [
            {"name": alias, "data": [r.get(alias) for r in agg["rows"]]} for alias in aliases
        ]
        return {
            "data_schema": {"mode": "category", "dimension": dim, "metrics": agg["metrics"]},
            "labels": labels,
            "series": series_out,
            "values": series_out[0]["data"] if series_out else [],
            "rows": agg["rows"],
            "metadata": {"matched_rows": agg["matched_rows"], "total_groups": agg["total_groups"]},
            "warnings": [*extra_warnings, *agg["warnings"]],
        }

    if chart_type in (ChartType.PIE, ChartType.DONUT):
        dim = configuration["dimension_column"]
        measure = AggregationMetricSpec.model_validate(configuration["measure"])
        max_slices = int(configuration.get("max_slices", 8))
        agg = run_grouped_aggregation(
            conn,
            parquet_path,
            by_name,
            GroupedAggregationRequest(
                group_by=[dim],
                metrics=[measure],
                filters=merged_filters,
                sort_order="desc",
                limit=max_slices + 20,
            ),
            settings,
        )
        alias = agg["metrics"][0]["alias"]
        top_rows = agg["rows"][:max_slices]
        other_rows = agg["rows"][max_slices:]
        labels = [str(r[dim]) for r in top_rows]
        vals = [r.get(alias) for r in top_rows]
        if other_rows and configuration.get("group_other_slices", True):
            other_sum = sum(float(r.get(alias) or 0) for r in other_rows)
            labels.append("Other")
            vals.append(round(other_sum, 6))
        return {
            "data_schema": {"dimension": dim, "measure": agg["metrics"][0]},
            "labels": labels,
            "series": [{"name": alias, "data": vals}],
            "values": vals,
            "rows": agg["rows"][:max_slices],
            "metadata": {"matched_rows": agg["matched_rows"], "total_groups": agg["total_groups"]},
            "warnings": [*extra_warnings, *agg["warnings"]],
        }

    if chart_type == ChartType.HISTOGRAM:
        dist = run_distribution_analysis(
            conn,
            parquet_path,
            descriptors,
            by_name,
            DistributionAnalysisRequest(
                column=configuration["column"],
                bins=int(configuration.get("bins", 10)),
                filters=merged_filters,
            ),
            settings,
        )
        num_info = dist["numeric"] or {"bins": []}
        bins_list = num_info.get("bins", [])
        labels = [f"{b['lower_bound']}–{b['upper_bound']}" for b in bins_list]
        counts = [b["count"] for b in bins_list]
        return {
            "data_schema": {"column": configuration["column"], "kind": "histogram"},
            "labels": labels,
            "series": [{"name": "count", "data": counts}],
            "values": counts,
            "rows": bins_list,
            "metadata": {
                "valid_count": num_info.get("valid_count", 0),
                "min": num_info.get("min"),
                "max": num_info.get("max"),
                "mean": num_info.get("mean"),
                "median": num_info.get("median"),
                "quantiles": num_info.get("quantiles", {}),
            },
            "warnings": [*extra_warnings, *dist["warnings"]],
        }

    if chart_type == ChartType.SCATTER:
        xc = configuration["x_column"]
        yc = configuration["y_column"]
        cc = configuration.get("color_by_column")
        limit = min(int(configuration.get("limit", 250)), settings.DASHBOARD_MAX_SCATTER_POINTS)
        x_expr = by_name[xc].numeric_expr()
        y_expr = by_name[yc].numeric_expr()

        corr_row = execute_duckdb_fetchall(
            conn,
            f"SELECT COUNT(*), CORR(vx, vy) FROM ("  # noqa: S608
            f"SELECT {x_expr} AS vx, {y_expr} AS vy FROM read_parquet(?) "
            f"WHERE {where_sql}) sub WHERE vx IS NOT NULL AND vy IS NOT NULL",
            [pq_arg, *filter_params],
            timeout_seconds=timeout,
        )[0]
        total_valid = int(corr_row[0] or 0)
        pear_r = to_json_scalar(corr_row[1])

        if cc:
            c_sql = f", CAST({quote_ident(cc)} AS VARCHAR) AS grp"
        else:
            c_sql = ""
        pt_rows = execute_duckdb_fetchall(
            conn,
            f"SELECT {x_expr} AS vx, {y_expr} AS vy{c_sql} "  # noqa: S608
            f"FROM read_parquet(?) "
            f"WHERE {where_sql} AND ({x_expr}) IS NOT NULL AND ({y_expr}) IS NOT NULL "
            f"LIMIT ?",
            [pq_arg, *filter_params, limit],
            timeout_seconds=timeout,
        )
        points = []
        for r in pt_rows:
            pt: dict[str, Any] = {"x": to_json_scalar(r[0]), "y": to_json_scalar(r[1])}
            if cc:
                pt["group"] = None if r[2] is None else str(r[2])
            points.append(pt)

        scatter_warnings = list(extra_warnings)
        if total_valid > limit:
            scatter_warnings.append(
                f"Scatter points bounded to {limit} of {total_valid} valid observations."
            )
        return {
            "data_schema": {"x_column": xc, "y_column": yc, "color_by_column": cc},
            "labels": [],
            "series": [{"name": f"{yc} vs {xc}", "data": points}],
            "values": [],
            "rows": points,
            "metadata": {
                "total_valid_points": total_valid,
                "returned_points": len(points),
                "pearson_r": round(float(pear_r), 6) if isinstance(pear_r, int | float) else None,
            },
            "warnings": scatter_warnings,
        }

    # ChartType.HEATMAP
    if configuration.get("mode", "grouped_matrix") == "correlation_matrix":
        corr_method = configuration.get("correlation_method", "pearson")
        corr_res = run_correlation_analysis(
            conn,
            parquet_path,
            descriptors,
            by_name,
            CorrelationAnalysisRequest(
                columns=configuration["columns"],
                method=corr_method,
                filters=merged_filters,
            ),
            settings,
        )
        matrix = (
            corr_res["pearson_matrix"] if corr_method == "pearson" else corr_res["spearman_matrix"]
        )
        cols_list = corr_res["columns"]
        cells = []
        for a in cols_list:
            for b in cols_list:
                cells.append({"row": a, "column": b, "value": matrix.get(a, {}).get(b)})
        return {
            "data_schema": {
                "mode": "correlation_matrix",
                "method": corr_method,
                "columns": cols_list,
            },
            "labels": cols_list,
            "series": [{"name": corr_method, "data": matrix}],
            "rows": cells,
            "metadata": {"constant_columns": corr_res["constant_columns"]},
            "warnings": [*extra_warnings, *corr_res["warnings"]],
        }

    row_col = configuration["row_column"]
    col_col = configuration["column_column"]
    measure = AggregationMetricSpec.model_validate(configuration["measure"])
    agg = run_grouped_aggregation(
        conn,
        parquet_path,
        by_name,
        GroupedAggregationRequest(
            group_by=[row_col, col_col],
            metrics=[measure],
            filters=merged_filters,
            limit=int(configuration.get("limit", 100)),
        ),
        settings,
    )
    row_labels = list(dict.fromkeys(str(r[row_col]) for r in agg["rows"]))
    col_labels = list(dict.fromkeys(str(r[col_col]) for r in agg["rows"]))
    return {
        "data_schema": {
            "mode": "grouped_matrix",
            "row_column": row_col,
            "column_column": col_col,
            "measure": agg["metrics"][0],
        },
        "labels": row_labels,
        "series": [{"name": col_col, "columns": col_labels}],
        "rows": agg["rows"],
        "metadata": {"matched_rows": agg["matched_rows"], "total_cells": agg["total_groups"]},
        "warnings": [*extra_warnings, *agg["warnings"]],
    }
