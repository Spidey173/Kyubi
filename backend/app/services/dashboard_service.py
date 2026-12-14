"""Dashboard service facade (modularized under app/services/dashboards/)."""

from __future__ import annotations

from app.services.dashboards.customization import _DashboardCustomizationMixin
from app.services.dashboards.generation import _DashboardGenerationMixin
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
    _validate_all_widget_layouts,
)
from app.services.dashboards.widgets import _DashboardWidgetsMixin


class DashboardService(
    _DashboardGenerationMixin,
    _DashboardWidgetsMixin,
    _DashboardCustomizationMixin,
):
    """Multi-tenant dashboard generation, widget management, and customization service."""


__all__ = [
    "DashboardService",
    "_bump_dashboard_version_atomic",
    "_check_expected_version",
    "_commit_dashboard_transaction",
    "_create_revision_record",
    "_enrich_widget_dict",
    "_ensure_not_archived",
    "_normalize_dashboard_name",
    "_resolve_dashboard_access",
    "_snapshot_widget_dict",
    "_validate_all_widget_layouts",
]
