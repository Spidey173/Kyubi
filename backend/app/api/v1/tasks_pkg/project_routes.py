"""API v1 routes for Team & Task Management workflows, workload analytics, comments & events."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_actor, get_db
from app.api.v1.tasks_pkg.serializers import (
    _normalize_query_datetime,
    _to_task_list_response,
    _to_task_response,
    _to_workload_response,
)
from app.core.exceptions import ValidationError
from app.models.enums import TaskPriority, TaskStatus, TaskType
from app.schemas.task import (
    EmployeeWorkloadItem,
    ProjectTaskSummaryResponse,
    TaskCreateRequest,
    TaskListResponse,
    TaskResponse,
    WorkloadSummaryResponse,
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


@router.post(
    "/projects/{project_id}/tasks",
    response_model=TaskResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create task in project",
)
def create_project_task(
    project_id: uuid.UUID,
    payload: TaskCreateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    if payload.project_id is not None and payload.project_id != project_id:
        raise ValidationError("Request body project_id must match route project_id.")
    task = TaskService.create_task(
        db,
        actor,
        workspace_id=None,
        project_id=project_id,
        title=payload.title,
        description=payload.description,
        task_type=payload.task_type,
        priority=payload.priority,
        assignee_id=payload.assignee_id,
        due_at=payload.due_at,
        resource_type=payload.resource_type,
        resource_id=payload.resource_id,
    )
    return _to_task_response(task)

@router.get(
    "/projects/{project_id}/tasks",
    response_model=TaskListResponse,
    summary="List tasks in project",
)
def list_project_tasks(
    project_id: uuid.UUID,
    assignee_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    task_status: TaskStatus | None = Query(default=None, alias="status"),
    priority: TaskPriority | None = None,
    task_type: TaskType | None = None,
    due_before: datetime | None = None,
    due_after: datetime | None = None,
    created_before: datetime | None = None,
    created_after: datetime | None = None,
    overdue_only: bool = False,
    due_soon_only: bool = False,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    active_only: bool = False,
    search: str | None = None,
    sort_by: SortField = "created_at",
    sort_order: Literal["asc", "desc"] = "desc",
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskListResponse:
    items, total = TaskService.list_project_tasks(
        db,
        actor,
        project_id,
        assignee_id=assignee_id,
        created_by=created_by,
        status=task_status,
        priority=priority,
        task_type=task_type,
        due_before=_normalize_query_datetime(due_before, field_name="due_before"),
        due_after=_normalize_query_datetime(due_after, field_name="due_after"),
        created_before=_normalize_query_datetime(created_before, field_name="created_before"),
        created_after=_normalize_query_datetime(created_after, field_name="created_after"),
        overdue_only=overdue_only,
        due_soon_only=due_soon_only,
        due_soon_hours=due_soon_hours,
        active_only=active_only,
        search=search,
        sort_by=sort_by,
        sort_order=sort_order,
        limit=limit,
        offset=offset,
    )
    return _to_task_list_response(items, total, limit, offset)

@router.get(
    "/projects/{project_id}/tasks/overdue",
    response_model=TaskListResponse,
    summary="List overdue tasks in project",
)
def list_project_overdue_tasks(
    project_id: uuid.UUID,
    assignee_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    priority: TaskPriority | None = None,
    task_type: TaskType | None = None,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskListResponse:
    items, total = TaskService.list_project_tasks(
        db,
        actor,
        project_id,
        assignee_id=assignee_id,
        created_by=created_by,
        priority=priority,
        task_type=task_type,
        overdue_only=True,
        sort_by="due_at",
        sort_order="asc",
        limit=limit,
        offset=offset,
    )
    return _to_task_list_response(items, total, limit, offset)

@router.get(
    "/projects/{project_id}/tasks/summary",
    response_model=ProjectTaskSummaryResponse,
    summary="Retrieve project-level task summary metrics",
)
def get_project_task_summary(
    project_id: uuid.UUID,
    assignee_id: uuid.UUID | None = None,
    task_type: TaskType | None = None,
    priority: TaskPriority | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> ProjectTaskSummaryResponse:
    summary = TaskService.get_project_task_summary(
        db,
        actor,
        project_id,
        assignee_id=assignee_id,
        task_type=task_type,
        priority=priority,
        due_soon_hours=due_soon_hours,
    )
    return ProjectTaskSummaryResponse.model_validate(summary)

@router.get(
    "/projects/{project_id}/tasks/workload",
    response_model=WorkloadSummaryResponse,
    summary="Retrieve employee workload summaries in project",
)
def get_project_workload(
    project_id: uuid.UUID,
    assignee_id: uuid.UUID | None = None,
    task_type: TaskType | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> WorkloadSummaryResponse:
    payload = TaskService.get_project_workload(
        db,
        actor,
        project_id,
        assignee_id=assignee_id,
        task_type=task_type,
        due_soon_hours=due_soon_hours,
        limit=limit,
        offset=offset,
    )
    return _to_workload_response(payload, limit=limit, offset=offset)

@router.get(
    "/projects/{project_id}/members/{user_id}/tasks",
    response_model=TaskListResponse,
    summary="List tasks assigned to a project member",
)
def list_project_member_tasks(
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    task_status: TaskStatus | None = Query(default=None, alias="status"),
    priority: TaskPriority | None = None,
    task_type: TaskType | None = None,
    overdue_only: bool = False,
    due_soon_only: bool = False,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    active_only: bool = False,
    sort_by: SortField = "created_at",
    sort_order: Literal["asc", "desc"] = "desc",
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskListResponse:
    items, total = TaskService.list_member_tasks_in_project(
        db,
        actor,
        project_id,
        user_id,
        status=task_status,
        priority=priority,
        task_type=task_type,
        overdue_only=overdue_only,
        due_soon_only=due_soon_only,
        due_soon_hours=due_soon_hours,
        active_only=active_only,
        sort_by=sort_by,
        sort_order=sort_order,
        limit=limit,
        offset=offset,
    )
    return _to_task_list_response(items, total, limit, offset)

@router.get(
    "/projects/{project_id}/members/{user_id}/workload",
    response_model=EmployeeWorkloadItem,
    summary="Retrieve workload metrics for a project member",
)
def get_project_member_workload(
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    task_type: TaskType | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> EmployeeWorkloadItem:
    item = TaskService.get_member_workload_in_project(
        db,
        actor,
        project_id,
        user_id,
        task_type=task_type,
        due_soon_hours=due_soon_hours,
    )
    return EmployeeWorkloadItem.model_validate(item)
