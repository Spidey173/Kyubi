"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.core.exceptions import ForbiddenError, NotFoundError
from app.models.enums import (
    MembershipStatus,
    TaskPriority,
    TaskStatus,
    TaskType,
    UserStatus,
    WorkspaceRole,
)
from app.models.project_membership import ProjectMembership
from app.models.user import User
from app.models.workspace_membership import WorkspaceMembership
from app.repositories.task_repository import TaskRepository
from app.services.permission_service import (
    ActorIdentity,
    ProjectPermission,
    WorkspacePermission,
    evaluate_project_permission,
)
from app.services.scoping_service import resolve_project_access, resolve_workspace_access
from app.services.tasks.helpers import (
    _compute_completion_percentage,
    utc_now,
)

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)




class _TaskAnalyticsMixin:
    @staticmethod
    def _build_summary_dict(
        counts: dict[str, int],
        *,
        due_soon_hours: int,
        as_of: datetime,
    ) -> dict[str, Any]:
        total = counts["total_tasks"]
        approved = counts["approved_tasks"]
        cancelled = counts["cancelled_tasks"]
        active = total - approved - cancelled
        return {
            **counts,
            "active_tasks": active,
            "due_soon_window_hours": due_soon_hours,
            "completion_percentage": _compute_completion_percentage(
                approved_tasks=approved,
                total_tasks=total,
                cancelled_tasks=cancelled,
            ),
            "as_of": as_of,
        }

    @staticmethod
    def _build_workload_item(
        *,
        user: User,
        ws_membership: WorkspaceMembership,
        proj_membership: ProjectMembership | None,
        counts: dict[str, int],
    ) -> dict[str, Any]:
        total = counts["total_tasks"]
        approved = counts["approved_tasks"]
        cancelled = counts["cancelled_tasks"]
        return {
            "user_id": user.id,
            "email": user.email,
            "full_name": user.full_name,
            "user_status": user.status,
            "workspace_role": ws_membership.workspace_role,
            "workspace_membership_status": ws_membership.status,
            "project_role": proj_membership.role if proj_membership is not None else None,
            "project_membership_status": (
                proj_membership.status if proj_membership is not None else None
            ),
            "total_assigned_tasks": total,
            "pending_tasks": counts["pending_tasks"],
            "in_progress_tasks": counts["in_progress_tasks"],
            "submitted_tasks": counts["submitted_tasks"],
            "approved_tasks": approved,
            "rejected_tasks": counts["rejected_tasks"],
            "cancelled_tasks": cancelled,
            "active_tasks": total - approved - cancelled,
            "overdue_tasks": counts["overdue_tasks"],
            "due_soon_tasks": counts["due_soon_tasks"],
            "completion_percentage": _compute_completion_percentage(
                approved_tasks=approved,
                total_tasks=total,
                cancelled_tasks=cancelled,
            ),
        }

    @classmethod
    def get_workspace_task_summary(
        cls,
        db: Session,
        actor: ActorIdentity,
        workspace_id: uuid.UUID,
        *,
        project_id: uuid.UUID | None = None,
        assignee_id: uuid.UUID | None = None,
        task_type: TaskType | None = None,
        priority: TaskPriority | None = None,
        due_soon_hours: int = 48,
    ) -> dict[str, Any]:
        now = utc_now()
        due_soon_cutoff = now + timedelta(hours=due_soon_hours)
        ws_ctx = resolve_workspace_access(
            db,
            actor,
            workspace_id,
            permission=WorkspacePermission.VIEW_WORKSPACE,
        )

        if project_id is not None:
            proj_ctx = resolve_project_access(
                db,
                actor,
                project_id,
                expected_workspace_id=workspace_id,
                permission=ProjectPermission.VIEW_PROJECT,
            )
            is_manager = evaluate_project_permission(
                proj_ctx, ProjectPermission.MANAGE_TASKS
            ).allowed
            if not is_manager and assignee_id is not None and assignee_id != actor.user_id:
                raise ForbiddenError(
                    "Only project administrators may inspect another member's task summary.",
                    details={"project_id": str(project_id), "assignee_id": str(assignee_id)},
                )
            counts = TaskRepository.get_summary_counts(
                db,
                workspace_id=proj_ctx.workspace.id,
                project_id=proj_ctx.project.id,
                assignee_id=assignee_id,
                task_type=task_type,
                priority=priority,
                now_utc=now,
                due_soon_cutoff_utc=due_soon_cutoff,
            )
            return {
                "workspace_id": proj_ctx.workspace.id,
                "project_id": proj_ctx.project.id,
                "scope": "project",
                **cls._build_summary_dict(counts, due_soon_hours=due_soon_hours, as_of=now),
            }

        restrict_assignee: uuid.UUID | None = None
        permitted_projects: list[uuid.UUID] | None = None
        scope = "workspace"
        if not ws_ctx.is_workspace_owner:
            if assignee_id is not None and assignee_id != actor.user_id:
                raise ForbiddenError(
                    "Only workspace owners may inspect another member's workspace summary.",
                    details={"workspace_id": str(workspace_id), "assignee_id": str(assignee_id)},
                )
            restrict_assignee = actor.user_id
            permitted_projects = cls._list_actor_project_ids(
                db, workspace_id, actor.user_id
            )
            scope = "workspace_member_self"

        counts = TaskRepository.get_summary_counts(
            db,
            workspace_id=workspace_id,
            assignee_id=assignee_id,
            restrict_workspace_only_assignee_id=restrict_assignee,
            permitted_project_ids=permitted_projects,
            task_type=task_type,
            priority=priority,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )
        return {
            "workspace_id": workspace_id,
            "project_id": None,
            "scope": scope,
            **cls._build_summary_dict(counts, due_soon_hours=due_soon_hours, as_of=now),
        }

    @classmethod
    def get_project_task_summary(
        cls,
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None = None,
        task_type: TaskType | None = None,
        priority: TaskPriority | None = None,
        due_soon_hours: int = 48,
    ) -> dict[str, Any]:
        now = utc_now()
        due_soon_cutoff = now + timedelta(hours=due_soon_hours)
        proj_ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.VIEW_PROJECT,
        )
        is_manager = evaluate_project_permission(proj_ctx, ProjectPermission.MANAGE_TASKS).allowed
        if not is_manager and assignee_id is not None and assignee_id != actor.user_id:
            raise ForbiddenError(
                "Only project administrators may inspect another member's task summary.",
                details={"project_id": str(project_id), "assignee_id": str(assignee_id)},
            )
        counts = TaskRepository.get_summary_counts(
            db,
            workspace_id=proj_ctx.workspace.id,
            project_id=proj_ctx.project.id,
            assignee_id=assignee_id,
            task_type=task_type,
            priority=priority,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )
        return {
            "workspace_id": proj_ctx.workspace.id,
            "project_id": proj_ctx.project.id,
            **cls._build_summary_dict(counts, due_soon_hours=due_soon_hours, as_of=now),
        }

    @classmethod
    def get_workspace_workload(
        cls,
        db: Session,
        actor: ActorIdentity,
        workspace_id: uuid.UUID,
        *,
        project_id: uuid.UUID | None = None,
        assignee_id: uuid.UUID | None = None,
        task_type: TaskType | None = None,
        due_soon_hours: int = 48,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        if project_id is not None:
            resolve_project_access(
                db,
                actor,
                project_id,
                expected_workspace_id=workspace_id,
                permission=ProjectPermission.VIEW_PROJECT,
            )
            return cls.get_project_workload(
                db,
                actor,
                project_id,
                assignee_id=assignee_id,
                task_type=task_type,
                due_soon_hours=due_soon_hours,
                limit=limit,
                offset=offset,
            )

        now = utc_now()
        due_soon_cutoff = now + timedelta(hours=due_soon_hours)
        ws_ctx = resolve_workspace_access(
            db,
            actor,
            workspace_id,
            permission=WorkspacePermission.VIEW_WORKSPACE,
        )

        scope = "workspace"
        target_member_id = assignee_id
        summary_assignee_filter = assignee_id
        if not ws_ctx.is_workspace_owner:
            if assignee_id is not None and assignee_id != actor.user_id:
                raise ForbiddenError(
                    "Only workspace owners may inspect other members' workload breakdowns.",
                    details={"workspace_id": str(workspace_id), "assignee_id": str(assignee_id)},
                )
            scope = "workspace_member_self"
            target_member_id = actor.user_id
            summary_assignee_filter = actor.user_id

        roster_stmt = (
            select(WorkspaceMembership, User)
            .join(User, User.id == WorkspaceMembership.user_id)
            .where(WorkspaceMembership.workspace_id == workspace_id)
        )
        if target_member_id is not None:
            roster_stmt = roster_stmt.where(WorkspaceMembership.user_id == target_member_id)
        else:
            roster_stmt = roster_stmt.where(
                WorkspaceMembership.status == MembershipStatus.ACTIVE,
                User.status == UserStatus.ACTIVE,
            )

        total_members = int(
            db.scalar(select(func.count()).select_from(roster_stmt.subquery())) or 0
        )
        if target_member_id is not None and total_members == 0:
            raise NotFoundError(
                "Workspace member not found.",
                details={"workspace_id": str(workspace_id), "user_id": str(target_member_id)},
            )

        paged_roster = db.execute(
            roster_stmt.order_by(User.full_name.asc(), User.id.asc()).limit(limit).offset(offset)
        ).all()
        paged_user_ids = [user.id for _, user in paged_roster]

        workload_map = TaskRepository.get_employee_workload_map(
            db,
            workspace_id=workspace_id,
            assignee_id=target_member_id,
            assignee_ids=paged_user_ids,
            task_type=task_type,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )
        summary_counts = TaskRepository.get_summary_counts(
            db,
            workspace_id=workspace_id,
            assignee_id=summary_assignee_filter,
            task_type=task_type,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )

        empty_counts = {
            "total_tasks": 0,
            "assigned_tasks": 0,
            "unassigned_tasks": 0,
            "pending_tasks": 0,
            "in_progress_tasks": 0,
            "submitted_tasks": 0,
            "approved_tasks": 0,
            "rejected_tasks": 0,
            "cancelled_tasks": 0,
            "overdue_tasks": 0,
            "due_soon_tasks": 0,
        }
        items = [
            cls._build_workload_item(
                user=user,
                ws_membership=ws_member,
                proj_membership=None,
                counts=workload_map.get(user.id, empty_counts),
            )
            for ws_member, user in paged_roster
        ]
        return {
            "items": items,
            "total": total_members,
            "workspace_id": workspace_id,
            "project_id": None,
            "scope": scope,
            "summary": cls._build_summary_dict(
                summary_counts, due_soon_hours=due_soon_hours, as_of=now
            ),
            "due_soon_window_hours": due_soon_hours,
            "as_of": now,
        }

    @classmethod
    def get_project_workload(
        cls,
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None = None,
        task_type: TaskType | None = None,
        due_soon_hours: int = 48,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        now = utc_now()
        due_soon_cutoff = now + timedelta(hours=due_soon_hours)
        proj_ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.VIEW_PROJECT,
        )
        workspace_id = proj_ctx.workspace.id
        is_manager = evaluate_project_permission(proj_ctx, ProjectPermission.MANAGE_TASKS).allowed

        scope = "project"
        target_member_id = assignee_id
        summary_assignee_filter = assignee_id
        if not is_manager:
            if assignee_id is not None and assignee_id != actor.user_id:
                raise ForbiddenError(
                    "Only project administrators may inspect other members' workload breakdowns.",
                    details={"project_id": str(project_id), "assignee_id": str(assignee_id)},
                )
            scope = "project_member_self"
            target_member_id = actor.user_id
            summary_assignee_filter = actor.user_id

        # Join active workspace members with optional ProjectMembership in SQL (zero N+1).
        pm_join = and_(
            ProjectMembership.workspace_id == WorkspaceMembership.workspace_id,
            ProjectMembership.project_id == project_id,
            ProjectMembership.user_id == WorkspaceMembership.user_id,
        )
        roster_stmt = (
            select(WorkspaceMembership, User, ProjectMembership)
            .join(User, User.id == WorkspaceMembership.user_id)
            .outerjoin(ProjectMembership, pm_join)
            .where(WorkspaceMembership.workspace_id == workspace_id)
        )
        if target_member_id is not None:
            roster_stmt = roster_stmt.where(
                WorkspaceMembership.user_id == target_member_id,
                or_(
                    ProjectMembership.id.is_not(None),
                    WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                ),
            )
        else:
            roster_stmt = roster_stmt.where(
                WorkspaceMembership.status == MembershipStatus.ACTIVE,
                User.status == UserStatus.ACTIVE,
                or_(
                    and_(
                        ProjectMembership.id.is_not(None),
                        ProjectMembership.status == MembershipStatus.ACTIVE,
                    ),
                    and_(
                        ProjectMembership.id.is_(None),
                        WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                    ),
                ),
            )

        total_members = int(
            db.scalar(select(func.count()).select_from(roster_stmt.subquery())) or 0
        )
        if target_member_id is not None and total_members == 0:
            raise NotFoundError(
                "Project member not found.",
                details={"project_id": str(project_id), "user_id": str(target_member_id)},
            )

        paged_roster = db.execute(
            roster_stmt.order_by(User.full_name.asc(), User.id.asc()).limit(limit).offset(offset)
        ).all()
        paged_user_ids = [user.id for _, user, _ in paged_roster]

        workload_map = TaskRepository.get_employee_workload_map(
            db,
            workspace_id=workspace_id,
            project_id=project_id,
            assignee_id=target_member_id,
            assignee_ids=paged_user_ids,
            task_type=task_type,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )
        summary_counts = TaskRepository.get_summary_counts(
            db,
            workspace_id=workspace_id,
            project_id=project_id,
            assignee_id=summary_assignee_filter,
            task_type=task_type,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
        )

        empty_counts = {
            "total_tasks": 0,
            "assigned_tasks": 0,
            "unassigned_tasks": 0,
            "pending_tasks": 0,
            "in_progress_tasks": 0,
            "submitted_tasks": 0,
            "approved_tasks": 0,
            "rejected_tasks": 0,
            "cancelled_tasks": 0,
            "overdue_tasks": 0,
            "due_soon_tasks": 0,
        }
        items = [
            cls._build_workload_item(
                user=user,
                ws_membership=ws_member,
                proj_membership=pm,
                counts=workload_map.get(user.id, empty_counts),
            )
            for ws_member, user, pm in paged_roster
        ]
        return {
            "items": items,
            "total": total_members,
            "workspace_id": workspace_id,
            "project_id": project_id,
            "scope": scope,
            "summary": cls._build_summary_dict(
                summary_counts, due_soon_hours=due_soon_hours, as_of=now
            ),
            "due_soon_window_hours": due_soon_hours,
            "as_of": now,
        }

    @classmethod
    def get_member_workload_in_workspace(
        cls,
        db: Session,
        actor: ActorIdentity,
        workspace_id: uuid.UUID,
        target_user_id: uuid.UUID,
        *,
        task_type: TaskType | None = None,
        due_soon_hours: int = 48,
    ) -> dict[str, Any]:
        payload = cls.get_workspace_workload(
            db,
            actor,
            workspace_id,
            assignee_id=target_user_id,
            task_type=task_type,
            due_soon_hours=due_soon_hours,
            limit=1,
            offset=0,
        )
        return payload["items"][0]

    @classmethod
    def get_member_workload_in_project(
        cls,
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        target_user_id: uuid.UUID,
        *,
        task_type: TaskType | None = None,
        due_soon_hours: int = 48,
    ) -> dict[str, Any]:
        payload = cls.get_project_workload(
            db,
            actor,
            project_id,
            assignee_id=target_user_id,
            task_type=task_type,
            due_soon_hours=due_soon_hours,
            limit=1,
            offset=0,
        )
        return payload["items"][0]
