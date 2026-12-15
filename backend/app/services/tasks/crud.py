"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy.orm import Session

from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.enums import (
    TaskEventType,
    TaskPriority,
    TaskResourceType,
    TaskStatus,
    TaskType,
    WorkspaceRole,
)
from app.models.task import Task
from app.repositories.project_repository import ProjectRepository
from app.repositories.task_repository import TaskRepository
from app.repositories.workspace_repository import WorkspaceRepository
from app.services.notification_service import NotificationService
from app.services.permission_service import (
    ActorIdentity,
    ProjectPermission,
    WorkspacePermission,
    evaluate_project_permission,
)
from app.services.scoping_service import resolve_project_access, resolve_workspace_access
from app.services.tasks.helpers import (
    _validate_date_ranges,
    as_utc,
    utc_now,
)

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)




class _TaskCrudMixin:
    @classmethod
    def create_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID | None,
        project_id: uuid.UUID | None,
        title: str,
        description: str | None,
        task_type: TaskType,
        priority: TaskPriority,
        assignee_id: uuid.UUID | None,
        due_at: datetime | None,
        resource_type: TaskResourceType | None,
        resource_id: uuid.UUID | None,
    ) -> Task:
        if project_id is not None:
            proj_ctx = cls._resolve_scope(
                db,
                actor,
                workspace_id=workspace_id,
                project_id=project_id,
                require_manage=True,
            )
            resolved_workspace_id = proj_ctx.workspace.id
        else:
            if task_type == TaskType.ANALYTICS:
                raise ValidationError("ANALYTICS tasks must belong to a specific project.")
            ws_ctx = cls._resolve_scope(
                db,
                actor,
                workspace_id=workspace_id,
                project_id=None,
                require_manage=True,
            )
            resolved_workspace_id = ws_ctx.workspace.id

        cls._validate_assignee(
            db,
            workspace_id=resolved_workspace_id,
            project_id=project_id,
            assignee_id=assignee_id,
        )
        dataset_id, dataset_version_id, dashboard_id, export_job_id, resource_meta = (
            cls._resolve_resource_binding(
                db,
                workspace_id=resolved_workspace_id,
                project_id=project_id,
                task_type=task_type,
                resource_type=resource_type,
                resource_id=resource_id,
            )
        )

        task = Task(
            workspace_id=resolved_workspace_id,
            project_id=project_id,
            title=title,
            description=description,
            task_type=task_type,
            priority=priority,
            status=TaskStatus.PENDING,
            progress_percent=0,
            version_number=1,
            assignee_id=assignee_id,
            created_by=actor.user_id,
            due_at=due_at,
            resource_type=resource_type,
            resource_id=resource_id,
            dataset_id=dataset_id,
            dataset_version_id=dataset_version_id,
            dashboard_id=dashboard_id,
            export_job_id=export_job_id,
            resource_metadata=resource_meta,
        )
        TaskRepository.create_task(db, task)
        created_event = TaskRepository.add_activity_event(
            db,
            workspace_id=resolved_workspace_id,
            project_id=project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_CREATED,
            from_status=None,
            to_status=TaskStatus.PENDING,
            details={
                "task_type": task_type.value,
                "priority": priority.value,
                "assignee_id": str(assignee_id) if assignee_id else None,
                "due_at": due_at.isoformat() if due_at else None,
                "resource_type": resource_type.value if resource_type else None,
                "resource_id": str(resource_id) if resource_id else None,
            },
        )
        if assignee_id is not None:
            NotificationService.notify_task_assigned_or_reassigned(
                db,
                task=task,
                actor=actor,
                activity_event=created_event,
                previous_assignee_id=None,
                new_assignee_id=assignee_id,
            )
        db.commit()
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def list_workspace_tasks(
        cls,
        db: Session,
        actor: ActorIdentity,
        workspace_id: uuid.UUID,
        *,
        project_id: uuid.UUID | None = None,
        assignee_id: uuid.UUID | None = None,
        created_by: uuid.UUID | None = None,
        status: TaskStatus | None = None,
        priority: TaskPriority | None = None,
        task_type: TaskType | None = None,
        due_before: datetime | None = None,
        due_after: datetime | None = None,
        created_before: datetime | None = None,
        created_after: datetime | None = None,
        overdue_only: bool = False,
        due_soon_only: bool = False,
        due_soon_hours: int = 48,
        active_only: bool = False,
        search: str | None = None,
        sort_by: str = "created_at",
        sort_order: str = "desc",
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Task], int]:
        _validate_date_ranges(
            due_after=due_after,
            due_before=due_before,
            created_after=created_after,
            created_before=created_before,
        )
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
            return TaskRepository.list_tasks(
                db,
                workspace_id=proj_ctx.workspace.id,
                project_id=proj_ctx.project.id,
                assignee_id=assignee_id,
                created_by=created_by,
                status=status,
                priority=priority,
                task_type=task_type,
                due_before=due_before,
                due_after=due_after,
                created_before=created_before,
                created_after=created_after,
                overdue_only=overdue_only,
                due_soon_only=due_soon_only,
                active_only=active_only,
                now_utc=now,
                due_soon_cutoff_utc=due_soon_cutoff,
                search=search,
                sort_by=sort_by,
                sort_order=sort_order,
                limit=limit,
                offset=offset,
            )

        restrict_assignee: uuid.UUID | None = None
        permitted_projects: list[uuid.UUID] | None = None
        if not ws_ctx.is_workspace_owner:
            restrict_assignee = actor.user_id
            permitted_projects = cls._list_actor_project_ids(
                db, workspace_id, actor.user_id
            )

        return TaskRepository.list_tasks(
            db,
            workspace_id=workspace_id,
            assignee_id=assignee_id,
            created_by=created_by,
            restrict_workspace_only_assignee_id=restrict_assignee,
            permitted_project_ids=permitted_projects,
            status=status,
            priority=priority,
            task_type=task_type,
            due_before=due_before,
            due_after=due_after,
            created_before=created_before,
            created_after=created_after,
            overdue_only=overdue_only,
            due_soon_only=due_soon_only,
            active_only=active_only,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
            search=search,
            sort_by=sort_by,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def list_project_tasks(
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None = None,
        created_by: uuid.UUID | None = None,
        status: TaskStatus | None = None,
        priority: TaskPriority | None = None,
        task_type: TaskType | None = None,
        due_before: datetime | None = None,
        due_after: datetime | None = None,
        created_before: datetime | None = None,
        created_after: datetime | None = None,
        overdue_only: bool = False,
        due_soon_only: bool = False,
        due_soon_hours: int = 48,
        active_only: bool = False,
        search: str | None = None,
        sort_by: str = "created_at",
        sort_order: str = "desc",
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Task], int]:
        _validate_date_ranges(
            due_after=due_after,
            due_before=due_before,
            created_after=created_after,
            created_before=created_before,
        )
        now = utc_now()
        due_soon_cutoff = now + timedelta(hours=due_soon_hours)
        proj_ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.VIEW_PROJECT,
        )
        return TaskRepository.list_tasks(
            db,
            workspace_id=proj_ctx.workspace.id,
            project_id=proj_ctx.project.id,
            assignee_id=assignee_id,
            created_by=created_by,
            status=status,
            priority=priority,
            task_type=task_type,
            due_before=due_before,
            due_after=due_after,
            created_before=created_before,
            created_after=created_after,
            overdue_only=overdue_only,
            due_soon_only=due_soon_only,
            active_only=active_only,
            now_utc=now,
            due_soon_cutoff_utc=due_soon_cutoff,
            search=search,
            sort_by=sort_by,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def list_member_tasks_in_workspace(
        db: Session,
        actor: ActorIdentity,
        workspace_id: uuid.UUID,
        target_user_id: uuid.UUID,
        *,
        status: TaskStatus | None = None,
        priority: TaskPriority | None = None,
        task_type: TaskType | None = None,
        overdue_only: bool = False,
        due_soon_only: bool = False,
        due_soon_hours: int = 48,
        active_only: bool = False,
        sort_by: str = "created_at",
        sort_order: str = "desc",
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Task], int]:
        ws_ctx = resolve_workspace_access(
            db,
            actor,
            workspace_id,
            permission=WorkspacePermission.VIEW_WORKSPACE,
        )
        if not ws_ctx.is_workspace_owner and target_user_id != actor.user_id:
            raise ForbiddenError(
                "Only workspace owners or the member themselves may inspect member task queues.",
                details={"user_id": str(target_user_id)},
            )
        membership = WorkspaceRepository.get_membership(db, workspace_id, target_user_id)
        if membership is None:
            raise NotFoundError(
                "Workspace member not found.",
                details={"workspace_id": str(workspace_id), "user_id": str(target_user_id)},
            )

        now = utc_now()
        return TaskRepository.list_tasks(
            db,
            workspace_id=workspace_id,
            assignee_id=target_user_id,
            status=status,
            priority=priority,
            task_type=task_type,
            overdue_only=overdue_only,
            due_soon_only=due_soon_only,
            active_only=active_only,
            now_utc=now,
            due_soon_cutoff_utc=now + timedelta(hours=due_soon_hours),
            sort_by=sort_by,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def list_member_tasks_in_project(
        db: Session,
        actor: ActorIdentity,
        project_id: uuid.UUID,
        target_user_id: uuid.UUID,
        *,
        status: TaskStatus | None = None,
        priority: TaskPriority | None = None,
        task_type: TaskType | None = None,
        overdue_only: bool = False,
        due_soon_only: bool = False,
        due_soon_hours: int = 48,
        active_only: bool = False,
        sort_by: str = "created_at",
        sort_order: str = "desc",
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Task], int]:
        proj_ctx = resolve_project_access(
            db,
            actor,
            project_id,
            permission=ProjectPermission.VIEW_PROJECT,
        )
        is_manager = evaluate_project_permission(proj_ctx, ProjectPermission.MANAGE_TASKS).allowed
        if not is_manager and target_user_id != actor.user_id:
            raise ForbiddenError(
                "Only project administrators or the member themselves may query member task queues.",  # noqa: E501
                details={"project_id": str(project_id), "user_id": str(target_user_id)},
            )

        ws_member = WorkspaceRepository.get_membership(db, proj_ctx.workspace.id, target_user_id)
        proj_member = ProjectRepository.get_membership(
            db, proj_ctx.workspace.id, proj_ctx.project.id, target_user_id
        )
        is_ws_owner = ws_member is not None and ws_member.workspace_role == WorkspaceRole.OWNER
        if proj_member is None and not is_ws_owner:
            raise NotFoundError(
                "Project member not found.",
                details={"project_id": str(project_id), "user_id": str(target_user_id)},
            )

        now = utc_now()
        return TaskRepository.list_tasks(
            db,
            workspace_id=proj_ctx.workspace.id,
            project_id=proj_ctx.project.id,
            assignee_id=target_user_id,
            status=status,
            priority=priority,
            task_type=task_type,
            overdue_only=overdue_only,
            due_soon_only=due_soon_only,
            active_only=active_only,
            now_utc=now,
            due_soon_cutoff_utc=now + timedelta(hours=due_soon_hours),
            sort_by=sort_by,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )

    @classmethod
    def get_task(cls, db: Session, actor: ActorIdentity, task_id: uuid.UUID) -> Task:
        task = TaskRepository.get_task_by_id(db, task_id)
        if task is None:
            raise NotFoundError("Task not found.")
        cls._ensure_task_readable(db, actor, task)
        return task

    @classmethod
    def update_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        fields_set: set[str],
        title: str | None = None,
        description: str | None = None,
        task_type: TaskType | None = None,
        priority: TaskPriority | None = None,
        due_at: datetime | None = None,
        assignee_id: uuid.UUID | None = None,
        resource_type: TaskResourceType | None = None,
        resource_id: uuid.UUID | None = None,
        expected_version: int | None = None,
    ) -> Task:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        changed: dict[str, Any] = {}
        new_title = task.title
        new_description = task.description
        new_priority = task.priority
        new_due = task.due_at
        new_assignee_id = task.assignee_id
        new_task_type = task.task_type
        new_resource_type = task.resource_type
        new_resource_id = task.resource_id
        new_ds_id = task.dataset_id
        new_ver_id = task.dataset_version_id
        new_dash_id = task.dashboard_id
        new_exp_id = task.export_job_id
        new_res_meta = task.resource_metadata

        if "title" in fields_set and title is not None and title != task.title:
            changed["title"] = {"from": task.title, "to": title}
            new_title = title
        if "description" in fields_set and description != task.description:
            changed["description_updated"] = True
            new_description = description
        if "priority" in fields_set and priority is not None and priority != task.priority:
            changed["priority"] = {"from": task.priority.value, "to": priority.value}
            new_priority = priority
        if "due_at" in fields_set:
            old_due = as_utc(task.due_at)
            if due_at != old_due:
                changed["due_at"] = {
                    "from": old_due.isoformat() if old_due else None,
                    "to": due_at.isoformat() if due_at else None,
                }
                new_due = due_at
        if "assignee_id" in fields_set and assignee_id != task.assignee_id:
            if task.status == TaskStatus.SUBMITTED and assignee_id is None:
                raise ConflictError("Cannot unassign a task that is awaiting review.")
            if (
                assignee_id is not None
                and task.reviewer_id == assignee_id
                and task.status == TaskStatus.REJECTED
            ):
                raise ConflictError(
                    "Cannot reassign a rejected task to its reviewer before rework begins."
                )
            cls._validate_assignee(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                assignee_id=assignee_id,
            )
            changed["assignee_id"] = {
                "from": str(task.assignee_id) if task.assignee_id else None,
                "to": str(assignee_id) if assignee_id else None,
            }
            new_assignee_id = assignee_id

        target_type = (
            task_type if ("task_type" in fields_set and task_type is not None) else task.task_type
        )
        target_res_type = resource_type if "resource_type" in fields_set else task.resource_type
        target_res_id = resource_id if "resource_id" in fields_set else task.resource_id

        if (
            "task_type" in fields_set
            or "resource_type" in fields_set
            or "resource_id" in fields_set
        ):
            if target_type == TaskType.ANALYTICS and task.project_id is None:
                raise ValidationError("ANALYTICS tasks must belong to a project.")
            ds_id, ver_id, dash_id, exp_id, res_meta = cls._resolve_resource_binding(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_type=target_type,
                resource_type=target_res_type,
                resource_id=target_res_id,
            )
            if (
                target_type != task.task_type
                or target_res_type != task.resource_type
                or target_res_id != task.resource_id
            ):
                changed["resource"] = {
                    "task_type": target_type.value,
                    "resource_type": target_res_type.value if target_res_type else None,
                    "resource_id": str(target_res_id) if target_res_id else None,
                }
                new_task_type = target_type
                new_resource_type = target_res_type
                new_resource_id = target_res_id
                new_ds_id = ds_id
                new_ver_id = ver_id
                new_dash_id = dash_id
                new_exp_id = exp_id
                new_res_meta = res_meta

        if changed:
            previous_assignee_id = task.assignee_id
            previous_due_utc = as_utc(task.due_at)
            cls._acquire_version_bump(db, task)
            task.title = new_title
            task.description = new_description
            task.priority = new_priority
            task.due_at = new_due
            task.assignee_id = new_assignee_id
            task.task_type = new_task_type
            task.resource_type = new_resource_type
            task.resource_id = new_resource_id
            task.dataset_id = new_ds_id
            task.dataset_version_id = new_ver_id
            task.dashboard_id = new_dash_id
            task.export_job_id = new_exp_id
            task.resource_metadata = new_res_meta
            update_event = TaskRepository.add_activity_event(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_id=task.id,
                actor_id=actor.user_id,
                event_type=TaskEventType.TASK_UPDATED,
                from_status=task.status,
                to_status=task.status,
                details=changed,
            )
            if "assignee_id" in changed:
                NotificationService.notify_task_assigned_or_reassigned(
                    db,
                    task=task,
                    actor=actor,
                    activity_event=update_event,
                    previous_assignee_id=previous_assignee_id,
                    new_assignee_id=new_assignee_id,
                )
            if "due_at" in changed:
                NotificationService.notify_task_deadline_changed(
                    db,
                    task=task,
                    actor=actor,
                    activity_event=update_event,
                    previous_due_at=previous_due_utc,
                    new_due_at=new_due,
                )
            cls._commit_mutation(db, task.id)

        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def assign_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None,
        note: str | None = None,
        expected_version: int | None = None,
    ) -> Task:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        if task.status == TaskStatus.SUBMITTED and assignee_id is None:
            raise ConflictError("Cannot clear assignee while a task submission is pending review.")
        if (
            assignee_id is not None
            and task.reviewer_id == assignee_id
            and task.status == TaskStatus.REJECTED
        ):
            raise ConflictError(
                "Cannot reassign a rejected task to its reviewer before rework begins."
            )

        cls._validate_assignee(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            assignee_id=assignee_id,
        )
        previous_assignee_id = task.assignee_id
        if previous_assignee_id != assignee_id:
            cls._acquire_version_bump(db, task)
            task.assignee_id = assignee_id
            assign_event = TaskRepository.add_activity_event(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_id=task.id,
                actor_id=actor.user_id,
                event_type=TaskEventType.TASK_ASSIGNED,
                from_status=task.status,
                to_status=task.status,
                details={
                    "from_assignee_id": str(previous_assignee_id) if previous_assignee_id else None,
                    "to_assignee_id": str(assignee_id) if assignee_id else None,
                    "note": note,
                },
            )
            NotificationService.notify_task_assigned_or_reassigned(
                db,
                task=task,
                actor=actor,
                activity_event=assign_event,
                previous_assignee_id=previous_assignee_id,
                new_assignee_id=assignee_id,
                note=note,
            )
            cls._commit_mutation(db, task.id)

        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def change_priority(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        priority: TaskPriority,
        expected_version: int | None = None,
    ) -> Task:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        previous = task.priority
        if previous != priority:
            cls._acquire_version_bump(db, task)
            task.priority = priority
            TaskRepository.add_activity_event(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_id=task.id,
                actor_id=actor.user_id,
                event_type=TaskEventType.TASK_PRIORITY_CHANGED,
                from_status=task.status,
                to_status=task.status,
                details={"from_priority": previous.value, "to_priority": priority.value},
            )
            cls._commit_mutation(db, task.id)

        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def change_deadline(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        due_at: datetime | None,
        expected_version: int | None = None,
    ) -> Task:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        previous_due = as_utc(task.due_at)
        if previous_due != due_at:
            cls._acquire_version_bump(db, task)
            task.due_at = due_at
            deadline_event = TaskRepository.add_activity_event(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_id=task.id,
                actor_id=actor.user_id,
                event_type=TaskEventType.TASK_DEADLINE_CHANGED,
                from_status=task.status,
                to_status=task.status,
                details={
                    "from_due_at": previous_due.isoformat() if previous_due else None,
                    "to_due_at": due_at.isoformat() if due_at else None,
                },
            )
            NotificationService.notify_task_deadline_changed(
                db,
                task=task,
                actor=actor,
                activity_event=deadline_event,
                previous_due_at=previous_due,
                new_due_at=due_at,
            )
            cls._commit_mutation(db, task.id)

        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded
