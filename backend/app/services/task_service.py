"""Task management service facade (modularized under app/services/tasks/)."""

from __future__ import annotations

from app.services.tasks.analytics import _TaskAnalyticsMixin
from app.services.tasks.comments import _TaskCommentsMixin
from app.services.tasks.crud import _TaskCrudMixin
from app.services.tasks.helpers import (
    _compute_completion_percentage,
    _validate_date_ranges,
    as_utc,
    is_task_active,
    is_task_overdue,
    utc_now,
)
from app.services.tasks.scope import _TaskScopeMixin
from app.services.tasks.workflow import _TaskWorkflowMixin


class TaskService(
    _TaskScopeMixin,
    _TaskCrudMixin,
    _TaskAnalyticsMixin,
    _TaskWorkflowMixin,
    _TaskCommentsMixin,
):
    """Workspace- and project-scoped task management, review workflow, and analytics."""


__all__ = [
    "TaskService",
    "_compute_completion_percentage",
    "_validate_date_ranges",
    "as_utc",
    "is_task_active",
    "is_task_overdue",
    "utc_now",
]
