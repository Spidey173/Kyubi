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
from app.models.enums import TaskPriority, TaskStatus, TaskType
from app.schemas.task import (
    EmployeeWorkloadItem,
    TaskCreateRequest,
    TaskListResponse,
    TaskResponse,
    WorkloadSummaryResponse,
    WorkspaceTaskSummaryResponse,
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
    "/workspaces/{workspace_id}/tasks",
    response_model=TaskResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create task in workspace",
    description=(
        "Create a workspace-level GENERAL task or a project-scoped GENERAL/ANALYTICS task. "
        "Requires workspace owner or project ADMIN permissions."
    ),
)
def create_workspace_task(
    workspace_id: uuid.UUID,
    payload: TaskCreateRequest,
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskResponse:
    task = TaskService.create_task(
        db,
        actor,
        workspace_id=workspace_id,
        project_id=payload.project_id,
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
    "/workspaces/{workspace_id}/tasks",
    response_model=TaskListResponse,
    summary="List tasks in workspace",
    description=(
        "List tenant-isolated tasks in a workspace with assignee, creator, status, priority, "
        "type, project, deadline/creation date ranges, overdue/due-soon filtering, and stable "
        "sorting."
    ),
)
def list_workspace_tasks(
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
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
    items, total = TaskService.list_workspace_tasks(
        db,
        actor,
        workspace_id,
        project_id=project_id,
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
    "/workspaces/{workspace_id}/tasks/overdue",
    response_model=TaskListResponse,
    summary="List overdue tasks in workspace",
)
def list_workspace_overdue_tasks(
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    assignee_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    priority: TaskPriority | None = None,
    task_type: TaskType | None = None,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> TaskListResponse:
    items, total = TaskService.list_workspace_tasks(
        db,
        actor,
        workspace_id,
        project_id=project_id,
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
    "/workspaces/{workspace_id}/tasks/summary",
    response_model=WorkspaceTaskSummaryResponse,
    summary="Retrieve workspace-level task summary metrics",
    description=(
        "Return status totals, active/overdue/due-soon counts, and non-cancelled completion "
        "percentage for the workspace (or a single project within it)."
    ),
)
def get_workspace_task_summary(
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    assignee_id: uuid.UUID | None = None,
    task_type: TaskType | None = None,
    priority: TaskPriority | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> WorkspaceTaskSummaryResponse:
    summary = TaskService.get_workspace_task_summary(
        db,
        actor,
        workspace_id,
        project_id=project_id,
        assignee_id=assignee_id,
        task_type=task_type,
        priority=priority,
        due_soon_hours=due_soon_hours,
    )
    return WorkspaceTaskSummaryResponse.model_validate(summary)

@router.get(
    "/workspaces/{workspace_id}/tasks/workload",
    response_model=WorkloadSummaryResponse,
    summary="Retrieve employee workload summaries in workspace",
    description=(
        "Return paginated employee-wise task counts, overdue/due-soon metrics, and completion "
        "percentages across a workspace. Workspace OWNER sees all members; MEMBER sees own row."
    ),
)
def get_workspace_workload(
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    assignee_id: uuid.UUID | None = None,
    task_type: TaskType | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> WorkloadSummaryResponse:
    payload = TaskService.get_workspace_workload(
        db,
        actor,
        workspace_id,
        project_id=project_id,
        assignee_id=assignee_id,
        task_type=task_type,
        due_soon_hours=due_soon_hours,
        limit=limit,
        offset=offset,
    )
    return _to_workload_response(payload, limit=limit, offset=offset)

@router.get(
    "/workspaces/{workspace_id}/members/{user_id}/tasks",
    response_model=TaskListResponse,
    summary="List tasks assigned to a workspace member",
)
def list_workspace_member_tasks(
    workspace_id: uuid.UUID,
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
    items, total = TaskService.list_member_tasks_in_workspace(
        db,
        actor,
        workspace_id,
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
    "/workspaces/{workspace_id}/members/{user_id}/workload",
    response_model=EmployeeWorkloadItem,
    summary="Retrieve workload metrics for a workspace member",
)
def get_workspace_member_workload(
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    task_type: TaskType | None = None,
    due_soon_hours: int = Query(default=48, ge=1, le=720),
    db: Session = Depends(get_db),
    actor: ActorIdentity = Depends(get_current_actor),
) -> EmployeeWorkloadItem:
    item = TaskService.get_member_workload_in_workspace(
        db,
        actor,
        workspace_id,
        user_id,
        task_type=task_type,
        due_soon_hours=due_soon_hours,
    )
    return EmployeeWorkloadItem.model_validate(item)
