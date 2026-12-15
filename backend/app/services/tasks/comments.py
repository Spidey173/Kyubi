"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

import uuid

from sqlalchemy.orm import Session

from app.core.exceptions import ForbiddenError, NotFoundError, ValidationError
from app.models.enums import (
    ProjectStatus,
    TaskEventType,
    TaskStatus,
)
from app.models.task import Task
from app.models.task_activity_event import TaskActivityEvent
from app.models.task_comment import TaskComment
from app.repositories.task_repository import TaskRepository
from app.services.notification_service import NotificationService
from app.services.permission_service import (
    ActorIdentity,
    ProjectAccessContext,
)
from app.services.tasks.helpers import (
    utc_now,
)

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)




class _TaskCommentsMixin:
    @classmethod
    def add_comment(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        body: str,
        progress_percent: int | None = None,
    ) -> TaskComment:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        ctx = cls._ensure_task_readable(db, actor, task)
        if isinstance(ctx, ProjectAccessContext) and ctx.project.status == ProjectStatus.ARCHIVED:
            raise ForbiddenError(
                "Project is archived; task comments are read-only.",
                details={"project_id": str(ctx.project.id)},
            )

        if progress_percent is not None:
            cls._ensure_active_task(task)
            if task.assignee_id != actor.user_id:
                raise ForbiddenError(
                    "Only the task assignee may update progress percentage via progress updates.",
                    details={"task_id": str(task.id)},
                )
            cls._acquire_version_bump(db, task)
            task.progress_percent = progress_percent

        comment = TaskComment(
            workspace_id=task.workspace_id,
            task_id=task.id,
            author_id=actor.user_id,
            body=body,
            progress_percent=progress_percent,
        )
        TaskRepository.create_comment(db, comment)
        comment_event = TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.COMMENT_ADDED,
            from_status=task.status,
            to_status=task.status,
            details={
                "comment_id": str(comment.id),
                "progress_percent": progress_percent,
            },
        )
        NotificationService.notify_task_comment_added(
            db,
            task=task,
            actor=actor,
            activity_event=comment_event,
            comment_id=comment.id,
            comment_body=body,
            progress_percent=progress_percent,
        )
        db.commit()
        loaded = TaskRepository.get_comment_by_id(db, comment.id, task_id=task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def list_comments(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[TaskComment], int]:
        task = TaskRepository.get_task_by_id(db, task_id, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")
        cls._ensure_task_readable(db, actor, task)
        return TaskRepository.list_comments(
            db,
            workspace_id=task.workspace_id,
            task_id=task.id,
            limit=limit,
            offset=offset,
        )

    @classmethod
    def update_comment(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        comment_id: uuid.UUID,
        *,
        fields_set: set[str],
        body: str | None = None,
        progress_percent: int | None = None,
    ) -> TaskComment:
        task = TaskRepository.get_task_by_id(db, task_id, for_update=True, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")

        ctx = cls._ensure_task_readable(db, actor, task)
        if isinstance(ctx, ProjectAccessContext) and ctx.project.status == ProjectStatus.ARCHIVED:
            raise ForbiddenError(
                "Project is archived; task comments are read-only.",
                details={"project_id": str(ctx.project.id)},
            )

        comment = TaskRepository.get_comment_by_id(db, comment_id, task_id=task.id, for_update=True)
        if comment is None:
            raise NotFoundError("Task comment not found.")

        if comment.author_id != actor.user_id:
            raise ForbiddenError(
                "Users cannot modify another employee's task comment.",
                details={"comment_id": str(comment.id)},
            )

        if "progress_percent" in fields_set:
            if progress_percent is not None:
                cls._ensure_active_task(task)
                if task.assignee_id != actor.user_id:
                    raise ForbiddenError(
                        "Only the task assignee may set a progress percentage.",
                        details={"task_id": str(task.id)},
                    )
                cls._acquire_version_bump(db, task)
                task.progress_percent = progress_percent
            comment.progress_percent = progress_percent

        if "body" in fields_set and body is not None:
            comment.body = body

        comment.edited_at = utc_now()
        TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.COMMENT_UPDATED,
            from_status=task.status,
            to_status=task.status,
            details={"comment_id": str(comment.id)},
        )
        db.commit()
        loaded = TaskRepository.get_comment_by_id(db, comment.id, task_id=task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def update_progress(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        progress_percent: int,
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
            require_manage=False,
            require_active_project_for_mutation=True,
        )
        cls._ensure_assignee_caller(task, actor)
        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        if task.status != TaskStatus.IN_PROGRESS:
            raise ValidationError(
                f"Progress can only be updated while task is IN_PROGRESS "
                f"(current status: {task.status.value}).",
                details={"status": task.status.value},
            )

        previous_progress = task.progress_percent
        if previous_progress != progress_percent or note is not None:
            cls._acquire_version_bump(db, task, expected_status=TaskStatus.IN_PROGRESS)
            task.progress_percent = progress_percent
            TaskRepository.add_activity_event(
                db,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                task_id=task.id,
                actor_id=actor.user_id,
                event_type=TaskEventType.TASK_UPDATED,
                from_status=task.status,
                to_status=task.status,
                details={
                    "progress_percent": {"from": previous_progress, "to": progress_percent},
                    "note": note,
                },
            )
            cls._commit_mutation(db, task.id)

        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def list_activity_events(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        event_type: TaskEventType | None = None,
        sort_order: str = "desc",
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[TaskActivityEvent], int]:
        task = TaskRepository.get_task_by_id(db, task_id, load_actors=False)
        if task is None:
            raise NotFoundError("Task not found.")
        cls._ensure_task_readable(db, actor, task)
        return TaskRepository.list_activity_events(
            db,
            workspace_id=task.workspace_id,
            task_id=task.id,
            event_type=event_type,
            sort_order=sort_order,
            limit=limit,
            offset=offset,
        )
