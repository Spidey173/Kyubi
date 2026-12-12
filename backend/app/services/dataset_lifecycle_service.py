"""Dataset lifecycle service facade (modularized under app/services/lifecycle/)."""

from __future__ import annotations

from app.services.lifecycle.dataset_ops import _LifecycleDatasetOpsMixin
from app.services.lifecycle.helpers import (
    _build_validation_report,
    _collect_dependencies_internal,
    _resolve_dataset_access,
)
from app.services.lifecycle.versioning import _LifecycleVersioningMixin


class DatasetLifecycleService(
    _LifecycleVersioningMixin,
    _LifecycleDatasetOpsMixin,
):
    """Dataset version promotion, rollback, lineage, retention, and source rebinding."""


__all__ = [
    "DatasetLifecycleService",
    "_build_validation_report",
    "_collect_dependencies_internal",
    "_resolve_dataset_access",
]
