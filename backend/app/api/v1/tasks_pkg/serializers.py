"""API v1 routes for Team & Task Management workflows, workload analytics, comments & events."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from app.core.exceptions import ValidationError
from app.models.task import Task
from app.models.task_activity_event import TaskActivityEvent
from app.models.task_comment import TaskComment
from app.models.user import User
from app.schemas.common import PaginationMeta
from app.schemas.task import (
    EmployeeWorkloadItem,
    TaskActivityEventResponse,
    TaskActorSummary,
    TaskCommentResponse,
    TaskListResponse,
    TaskResponse,
    TaskSummaryMetrics,
    WorkloadSummaryResponse,
)
from app.services.task_service import (
    as_utc,
    is_task_active,
    is_task_overdue,
    utc_now,
)

SortField = Literal[
    "created_at",
    "updated_at",
    "due_at",
    "priority",
    "status",
    "progress",
    "title",
]



def _to_actor_summary(user: User | None) -> TaskActorSummary | None:
    if user is None:
        return None
    return TaskActorSummary(
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        status=user.status,
    )

def _to_task_response(task: Task, *, now: datetime | None = None) -> TaskResponse:
    created_at = as_utc(task.created_at)
    updated_at = as_utc(task.updated_at)
    if created_at is None:
        raise ValueError("Expected created_at to be set")
    if updated_at is None:
        raise ValueError("Expected updated_at to be set")
    return TaskResponse(
        id=task.id,
        workspace_id=task.workspace_id,
        project_id=task.project_id,
        title=task.title,
        description=task.description,
        task_type=task.task_type,
        priority=task.priority,
        status=task.status,
        progress_percent=task.progress_percent,
        version_number=task.version_number,
        is_active=is_task_active(task),
        is_overdue=is_task_overdue(task, now=now),
        assignee_id=task.assignee_id,
        assignee=_to_actor_summary(task.assignee),
        created_by=task.created_by,
        creator=_to_actor_summary(task.creator),
        submitted_by=task.submitted_by,
        submitter=_to_actor_summary(task.submitter),
        reviewer_id=task.reviewer_id,
        reviewer=_to_actor_summary(task.reviewer),
        cancelled_by=task.cancelled_by,
        due_at=as_utc(task.due_at),
        started_at=as_utc(task.started_at),
        submitted_at=as_utc(task.submitted_at),
        submission_note=task.submission_note,
        reviewed_at=as_utc(task.reviewed_at),
        review_note=task.review_note,
        rejection_reason=task.rejection_reason,
        cancelled_at=as_utc(task.cancelled_at),
        cancellation_reason=task.cancellation_reason,
        resource_type=task.resource_type,
        resource_id=task.resource_id,
        resource_metadata=task.resource_metadata,
        created_at=created_at,
        updated_at=updated_at,
    )

def _to_comment_response(comment: TaskComment) -> TaskCommentResponse:
    created_at = as_utc(comment.created_at)
    updated_at = as_utc(comment.updated_at)
    if created_at is None:
        raise ValueError("Expected created_at to be set")
    if updated_at is None:
        raise ValueError("Expected updated_at to be set")
    return TaskCommentResponse(
        id=comment.id,
        workspace_id=comment.workspace_id,
        task_id=comment.task_id,
        author_id=comment.author_id,
        author=_to_actor_summary(comment.author),
        body=comment.body,
        progress_percent=comment.progress_percent,
        edited_at=as_utc(comment.edited_at),
        created_at=created_at,
        updated_at=updated_at,
    )

def _to_activity_response(event: TaskActivityEvent) -> TaskActivityEventResponse:
    created_at = as_utc(event.created_at)
    if created_at is None:
        raise ValueError("Expected created_at to be set")
    return TaskActivityEventResponse(
        id=event.id,
        workspace_id=event.workspace_id,
        project_id=event.project_id,
        task_id=event.task_id,
        sequence_number=event.sequence_number,
        actor_id=event.actor_id,
        actor=_to_actor_summary(event.actor),
        event_type=event.event_type,
        from_status=event.from_status,
        to_status=event.to_status,
        details=event.details,
        created_at=created_at,
    )

def _normalize_query_datetime(dt: datetime | None, *, field_name: str) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None or dt.tzinfo.utcoffset(dt) is None:
        raise ValidationError(f"{field_name} filter must include a timezone offset or 'Z' (UTC).")
    return as_utc(dt)

def _to_task_list_response(
    items: list[Task], total: int, limit: int, offset: int
) -> TaskListResponse:
    now = utc_now()
    return TaskListResponse(
        items=[_to_task_response(item, now=now) for item in items],
        meta=PaginationMeta(total=total, limit=limit, offset=offset),
    )

def _to_workload_response(payload: dict, *, limit: int, offset: int) -> WorkloadSummaryResponse:
    return WorkloadSummaryResponse(
        items=[EmployeeWorkloadItem.model_validate(row) for row in payload["items"]],
        meta=PaginationMeta(total=payload["total"], limit=limit, offset=offset),
        workspace_id=payload["workspace_id"],
        project_id=payload["project_id"],
        scope=payload["scope"],
        summary=TaskSummaryMetrics.model_validate(payload["summary"]),
        due_soon_window_hours=payload["due_soon_window_hours"],
        as_of=payload["as_of"],
    )
