"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

from datetime import UTC, datetime

from app.core.exceptions import ValidationError
from app.models.enums import (
    TaskStatus,
)
from app.models.task import Task

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)


def utc_now() -> datetime:
    """Return timezone-aware current UTC timestamp."""
    return datetime.now(UTC)

def as_utc(dt: datetime | None) -> datetime | None:
    """Normalize persisted datetimes (naive on SQLite, tz-aware on Postgres) to UTC."""
    if dt is None:
        return None
    if dt.tzinfo is None or dt.tzinfo.utcoffset(dt) is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)

def is_task_active(task: Task) -> bool:
    """Return True when the task is neither APPROVED nor CANCELLED."""
    return task.status not in _TERMINAL_TASK_STATUSES

def is_task_overdue(task: Task, *, now: datetime | None = None) -> bool:
    """Evaluate overdue status using timezone-aware UTC comparison on active tasks only."""
    if not is_task_active(task):
        return False
    due_utc = as_utc(task.due_at)
    if due_utc is None:
        return False
    reference_now = as_utc(now) if now is not None else utc_now()
    if reference_now is None:
        raise ValueError("Expected reference_now to be set")
    return due_utc < reference_now

def _compute_completion_percentage(
    *,
    approved_tasks: int,
    total_tasks: int,
    cancelled_tasks: int,
) -> float:
    """Compute completion percentage while excluding cancelled tasks from the denominator."""
    eligible = total_tasks - cancelled_tasks
    if eligible <= 0:
        return 0.0
    return round((approved_tasks / eligible) * 100.0, 2)

def _validate_date_ranges(
    *,
    due_after: datetime | None = None,
    due_before: datetime | None = None,
    created_after: datetime | None = None,
    created_before: datetime | None = None,
) -> None:
    if due_after is not None and due_before is not None and due_after > due_before:
        raise ValidationError("due_after cannot be later than due_before.")
    if created_after is not None and created_before is not None and created_after > created_before:
        raise ValidationError("created_after cannot be later than created_before.")
