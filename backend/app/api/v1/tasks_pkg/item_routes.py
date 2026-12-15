"""API v1 routes for Team & Task Management workflows, workload analytics, comments & events."""

from __future__ import annotations

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_actor, get_db
from app.api.v1.tasks_pkg.serializers import (
    _to_activity_response,
    _to_comment_response,
    _to_task_response,
)
from app.models.enums import TaskEventType
from app.schemas.common import PaginationMeta
from app.schemas.task import (
    TaskActivityListResponse,
    TaskApproveRequest,
    TaskAssignRequest,
    TaskCancelRequest,
    TaskCommentCreateRequest,
    TaskCommentListResponse,
    TaskCommentResponse,
    TaskCommentUpdateRequest,
    TaskDeadlineUpdateRequest,
    TaskPriorityUpdateRequest,
    TaskProgressUpdateRequest,
    TaskRejectRequest,
    TaskResponse,
    TaskReviewRequest,
    TaskStatusUpdateRequest,
    TaskSubmitRequest,
    TaskUpdateRequest,
)
from app.services.permission_service import ActorIdentity
from app.services.task_service import (
    TaskService,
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




router = APIRouter(tags=["tasks"])


@router.get(
    "/tasks/{task_id}",
    response_model=TaskResponse,
    summary="Retrieve task details",
)
def get_task_detail(
    task_id: uuid.UUID,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.get_task(db, actor, task_id)
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}",
    response_model=TaskResponse,
    summary="Update task details",
)
def update_task(
    task_id: uuid.UUID,
    payload: TaskUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.update_task(
        db,
        actor,
        task_id,
        fields_set=set(payload.model_fields_set),
        title=payload.title,
        description=payload.description,
        task_type=payload.task_type,
        priority=payload.priority,
        due_at=payload.due_at,
        assignee_id=payload.assignee_id,
        resource_type=payload.resource_type,
        resource_id=payload.resource_id,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}/assign",
    response_model=TaskResponse,
    summary="Assign or reassign a task",
)
def assign_task(
    task_id: uuid.UUID,
    payload: TaskAssignRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.assign_task(
        db,
        actor,
        task_id,
        assignee_id=payload.assignee_id,
        note=payload.note,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}/priority",
    response_model=TaskResponse,
    summary="Update task priority",
)
def update_task_priority(
    task_id: uuid.UUID,
    payload: TaskPriorityUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.change_priority(
        db,
        actor,
        task_id,
        priority=payload.priority,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}/deadline",
    response_model=TaskResponse,
    summary="Update or clear task deadline",
)
def update_task_deadline(
    task_id: uuid.UUID,
    payload: TaskDeadlineUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.change_deadline(
        db,
        actor,
        task_id,
        due_at=payload.due_at,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}/progress",
    response_model=TaskResponse,
    summary="Update assignee task completion percentage",
    description=(
        "Allows the assigned active employee to update completion progress (0-100%) on an "
        "IN_PROGRESS task with optional optimistic concurrency check."
    ),
)
def update_task_progress(
    task_id: uuid.UUID,
    payload: TaskProgressUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.update_progress(
        db,
        actor,
        task_id,
        progress_percent=payload.progress_percent,
        note=payload.note,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.patch(
    "/tasks/{task_id}/status",
    response_model=TaskResponse,
    summary="Update task workflow status",
)
def update_task_status(
    task_id: uuid.UUID,
    payload: TaskStatusUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.update_status(
        db,
        actor,
        task_id,
        target_status=payload.status,
        progress_percent=payload.progress_percent,
        note=payload.note,
        rejection_reason=payload.rejection_reason,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/submit",
    response_model=TaskResponse,
    summary="Submit completed task work for review",
)
def submit_task(
    task_id: uuid.UUID,
    payload: TaskSubmitRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.submit_task(
        db,
        actor,
        task_id,
        submission_note=payload.submission_note,
        progress_percent=payload.progress_percent,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/review",
    response_model=TaskResponse,
    summary="Review a task submission (approve or reject)",
)
def review_task_submission(
    task_id: uuid.UUID,
    payload: TaskReviewRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    if payload.decision == "APPROVED":
        task = TaskService.approve_task(
            db,
            actor,
            task_id,
            review_note=payload.review_note,
            expected_version=payload.expected_version,
        )
    else:
        if payload.rejection_reason is None:
            raise ValueError("Expected payload.rejection_reason to be set")
        task = TaskService.reject_task(
            db,
            actor,
            task_id,
            rejection_reason=payload.rejection_reason,
            review_note=payload.review_note,
            expected_version=payload.expected_version,
        )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/approve",
    response_model=TaskResponse,
    summary="Approve a submitted task",
)
def approve_task(
    task_id: uuid.UUID,
    payload: TaskApproveRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.approve_task(
        db,
        actor,
        task_id,
        review_note=payload.review_note,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/reject",
    response_model=TaskResponse,
    summary="Reject a submitted task with a mandatory reason",
)
def reject_task(
    task_id: uuid.UUID,
    payload: TaskRejectRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.reject_task(
        db,
        actor,
        task_id,
        rejection_reason=payload.rejection_reason,
        review_note=payload.review_note,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/cancel",
    response_model=TaskResponse,
    summary="Cancel an active task",
)
def cancel_task(
    task_id: uuid.UUID,
    payload: TaskCancelRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.cancel_task(
        db,
        actor,
        task_id,
        reason=payload.reason,
        expected_version=payload.expected_version,
    )
    return _to_task_response(task)

@router.post(
    "/tasks/{task_id}/comments",
    response_model=TaskCommentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Add comment or progress update to a task",
)
def add_task_comment(
    task_id: uuid.UUID,
    payload: TaskCommentCreateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskCommentResponse:
    comment = TaskService.add_comment(
        db,
        actor,
        task_id,
        body=payload.body,
        progress_percent=payload.progress_percent,
    )
    return _to_comment_response(comment)

@router.get(
    "/tasks/{task_id}/comments",
    response_model=TaskCommentListResponse,
    summary="List task comments in chronological order",
)
def list_task_comments(
    task_id: uuid.UUID,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskCommentListResponse:
    items, total = TaskService.list_comments(
        db,
        actor,
        task_id,
        limit=limit,
        offset=offset,
    )
    return TaskCommentListResponse(
        items=[_to_comment_response(item) for item in items],
        meta=PaginationMeta(total=total, limit=limit, offset=offset),
    )

@router.patch(
    "/tasks/{task_id}/comments/{comment_id}",
    response_model=TaskCommentResponse,
    summary="Update own task comment",
)
def update_task_comment(
    task_id: uuid.UUID,
    comment_id: uuid.UUID,
    payload: TaskCommentUpdateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskCommentResponse:
    comment = TaskService.update_comment(
        db,
        actor,
        task_id,
        comment_id,
        fields_set=set(payload.model_fields_set),
        body=payload.body,
        progress_percent=payload.progress_percent,
    )
    return _to_comment_response(comment)

@router.get(
    "/tasks/{task_id}/activity",
    response_model=TaskActivityListResponse,
    summary="List immutable activity and audit history for a task",
)
def list_task_activity(
    task_id: uuid.UUID,
    event_type: TaskEventType | None = None,
    sort_order: Literal["asc", "desc"] = "desc",
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskActivityListResponse:
    items, total = TaskService.list_activity_events(
        db,
        actor,
        task_id,
        event_type=event_type,
        sort_order=sort_order,
        limit=limit,
        offset=offset,
    )
    return TaskActivityListResponse(
        items=[_to_activity_response(item) for item in items],
        meta=PaginationMeta(total=total, limit=limit, offset=offset),
    )
