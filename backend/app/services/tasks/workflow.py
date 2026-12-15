"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

import uuid

from sqlalchemy.orm import Session

from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.enums import (
    TaskEventType,
    TaskStatus,
)
from app.models.task import Task
from app.repositories.task_repository import TaskRepository
from app.services.notification_service import NotificationService
from app.services.permission_service import (
    ActorIdentity,
)
from app.services.tasks.helpers import (
    utc_now,
)

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)




class _TaskWorkflowMixin:
    @staticmethod
    def _ensure_assignee_caller(task: Task, actor: ActorIdentity) -> None:
        if task.assignee_id is None:
            raise ValidationError(
                "Task must be assigned to a member before work can start or be submitted.",
                details={"task_id": str(task.id)},
            )
        if task.assignee_id != actor.user_id:
            raise ForbiddenError(
                "Employees can only update progress or status on tasks assigned to them.",
                details={"task_id": str(task.id)},
            )

    @classmethod
    def _transition_to_in_progress(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
        *,
        progress_percent: int | None,
        note: str | None,
    ) -> None:
        cls._ensure_assignee_caller(task, actor)
        if task.status not in {TaskStatus.PENDING, TaskStatus.REJECTED}:
            raise ValidationError(
                f"Cannot transition task from {task.status.value} to IN_PROGRESS.",
                details={
                    "from_status": task.status.value,
                    "to_status": TaskStatus.IN_PROGRESS.value,
                },
            )

        from_status = task.status
        cls._acquire_version_bump(db, task, expected_status=from_status)
        task.status = TaskStatus.IN_PROGRESS
        if task.started_at is None:
            task.started_at = utc_now()
        if from_status == TaskStatus.REJECTED:
            task.reviewer_id = None
            task.reviewed_at = None
            task.review_note = None
            task.rejection_reason = None
        if progress_percent is not None:
            task.progress_percent = progress_percent

        TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_STATUS_CHANGED,
            from_status=from_status,
            to_status=TaskStatus.IN_PROGRESS,
            details={"note": note, "progress_percent": task.progress_percent},
        )

    @classmethod
    def _transition_to_submitted(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
        *,
        submission_note: str | None,
        progress_percent: int,
    ) -> None:
        cls._ensure_assignee_caller(task, actor)
        if task.status == TaskStatus.SUBMITTED:
            raise ConflictError(
                "Task has already been submitted and is awaiting review.",
                details={
                    "code": "TASK_ALREADY_SUBMITTED",
                    "task_id": str(task.id),
                    "status": task.status.value,
                },
            )
        if task.status != TaskStatus.IN_PROGRESS:
            raise ValidationError(
                f"Task must be IN_PROGRESS before submission "
                f"(current status: {task.status.value}).",
                details={"from_status": task.status.value, "to_status": TaskStatus.SUBMITTED.value},
            )

        from_status = task.status
        cls._acquire_version_bump(db, task, expected_status=TaskStatus.IN_PROGRESS)
        task.status = TaskStatus.SUBMITTED
        task.submitted_at = utc_now()
        task.submitted_by = actor.user_id
        task.submission_note = submission_note
        task.progress_percent = progress_percent
        task.reviewer_id = None
        task.reviewed_at = None
        task.review_note = None
        task.rejection_reason = None

        submit_event = TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_SUBMITTED,
            from_status=from_status,
            to_status=TaskStatus.SUBMITTED,
            details={"submission_note": submission_note, "progress_percent": task.progress_percent},
        )
        NotificationService.notify_task_submitted(
            db,
            task=task,
            actor=actor,
            activity_event=submit_event,
            submission_note=submission_note,
        )

    @classmethod
    def _transition_to_approved(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
        *,
        review_note: str | None,
    ) -> None:
        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_not_self_review(task, actor)
        cls._ensure_active_task(task)
        if task.status != TaskStatus.SUBMITTED:
            raise ValidationError(
                f"Only SUBMITTED tasks can be approved (current status: {task.status.value}).",
                details={"from_status": task.status.value, "to_status": TaskStatus.APPROVED.value},
            )

        from_status = task.status
        cls._acquire_version_bump(db, task, expected_status=TaskStatus.SUBMITTED)
        task.status = TaskStatus.APPROVED
        task.reviewer_id = actor.user_id
        task.reviewed_at = utc_now()
        task.review_note = review_note
        task.rejection_reason = None
        task.progress_percent = 100

        approve_event = TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_APPROVED,
            from_status=from_status,
            to_status=TaskStatus.APPROVED,
            details={"review_note": review_note},
        )
        NotificationService.notify_task_approved(
            db,
            task=task,
            actor=actor,
            activity_event=approve_event,
            review_note=review_note,
        )

    @classmethod
    def _transition_to_rejected(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
        *,
        rejection_reason: str | None,
        review_note: str | None,
    ) -> None:
        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_not_self_review(task, actor)
        cls._ensure_active_task(task)
        if task.status == TaskStatus.REJECTED:
            raise ConflictError(
                "Task submission has already been rejected.",
                details={
                    "code": "TASK_ALREADY_REVIEWED",
                    "task_id": str(task.id),
                    "status": task.status.value,
                },
            )
        if task.status != TaskStatus.SUBMITTED:
            raise ValidationError(
                f"Only SUBMITTED tasks can be rejected (current status: {task.status.value}).",
                details={"from_status": task.status.value, "to_status": TaskStatus.REJECTED.value},
            )
        reason = (rejection_reason or "").strip()
        if len(reason) < 3:
            raise ValidationError(
                "A rejection_reason (at least 3 characters) is required when rejecting "
                "a submission."
            )

        from_status = task.status
        cls._acquire_version_bump(db, task, expected_status=TaskStatus.SUBMITTED)
        task.status = TaskStatus.REJECTED
        task.reviewer_id = actor.user_id
        task.reviewed_at = utc_now()
        task.review_note = review_note
        task.rejection_reason = reason

        reject_event = TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_REJECTED,
            from_status=from_status,
            to_status=TaskStatus.REJECTED,
            details={"rejection_reason": reason, "review_note": review_note},
        )
        NotificationService.notify_task_rejected(
            db,
            task=task,
            actor=actor,
            activity_event=reject_event,
            rejection_reason=reason,
            review_note=review_note,
        )

    @classmethod
    def _transition_to_cancelled(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
        *,
        reason: str | None,
    ) -> None:
        cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=True,
        )
        cls._ensure_active_task(task)

        from_status = task.status
        cls._acquire_version_bump(db, task, expected_status=from_status)
        task.status = TaskStatus.CANCELLED
        task.cancelled_at = utc_now()
        task.cancelled_by = actor.user_id
        task.cancellation_reason = reason

        cancel_event = TaskRepository.add_activity_event(
            db,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            task_id=task.id,
            actor_id=actor.user_id,
            event_type=TaskEventType.TASK_CANCELLED,
            from_status=from_status,
            to_status=TaskStatus.CANCELLED,
            details={"reason": reason},
        )
        NotificationService.notify_task_cancelled(
            db,
            task=task,
            actor=actor,
            activity_event=cancel_event,
            reason=reason,
        )

    @classmethod
    def update_status(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        target_status: TaskStatus,
        progress_percent: int | None = None,
        note: str | None = None,
        rejection_reason: str | None = None,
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
        if target_status in {TaskStatus.IN_PROGRESS, TaskStatus.SUBMITTED}:
            cls._ensure_assignee_caller(task, actor)
        elif target_status in {TaskStatus.APPROVED, TaskStatus.REJECTED, TaskStatus.CANCELLED}:
            cls._resolve_scope(
                db,
                actor,
                workspace_id=task.workspace_id,
                project_id=task.project_id,
                require_manage=True,
            )
            if target_status in {TaskStatus.APPROVED, TaskStatus.REJECTED}:
                cls._ensure_not_self_review(task, actor)

        cls._ensure_active_task(task)
        cls._check_expected_version(task, expected_version)

        if target_status == task.status:
            if target_status == TaskStatus.SUBMITTED:
                raise ConflictError(
                    "Task has already been submitted and is awaiting review.",
                    details={"code": "TASK_ALREADY_SUBMITTED", "status": task.status.value},
                )
            raise ValidationError(
                f"Task is already in status {target_status.value}.",
                details={"status": target_status.value},
            )

        if target_status == TaskStatus.IN_PROGRESS:
            cls._transition_to_in_progress(
                db,
                actor,
                task,
                progress_percent=progress_percent,
                note=note,
            )
        elif target_status == TaskStatus.SUBMITTED:
            cls._transition_to_submitted(
                db,
                actor,
                task,
                submission_note=note,
                progress_percent=progress_percent if progress_percent is not None else 100,
            )
        elif target_status == TaskStatus.APPROVED:
            cls._transition_to_approved(db, actor, task, review_note=note)
        elif target_status == TaskStatus.REJECTED:
            cls._transition_to_rejected(
                db,
                actor,
                task,
                rejection_reason=rejection_reason,
                review_note=note,
            )
        elif target_status == TaskStatus.CANCELLED:
            cls._transition_to_cancelled(db, actor, task, reason=note)
        else:
            raise ValidationError(
                f"Direct transition to {target_status.value} is not permitted.",
                details={"from_status": task.status.value, "to_status": target_status.value},
            )

        cls._commit_mutation(db, task.id)
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def submit_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        submission_note: str | None = None,
        progress_percent: int = 100,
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
        cls._transition_to_submitted(
            db,
            actor,
            task,
            submission_note=submission_note,
            progress_percent=progress_percent,
        )
        cls._commit_mutation(db, task.id)
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def approve_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        review_note: str | None = None,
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
        cls._ensure_not_self_review(task, actor)
        cls._check_expected_version(task, expected_version)
        cls._transition_to_approved(db, actor, task, review_note=review_note)
        cls._commit_mutation(db, task.id)
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def reject_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        rejection_reason: str,
        review_note: str | None = None,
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
        cls._ensure_not_self_review(task, actor)
        cls._check_expected_version(task, expected_version)
        cls._transition_to_rejected(
            db,
            actor,
            task,
            rejection_reason=rejection_reason,
            review_note=review_note,
        )
        cls._commit_mutation(db, task.id)
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded

    @classmethod
    def cancel_task(
        cls,
        db: Session,
        actor: ActorIdentity,
        task_id: uuid.UUID,
        *,
        reason: str | None = None,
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
        cls._check_expected_version(task, expected_version)
        cls._transition_to_cancelled(db, actor, task, reason=reason)
        cls._commit_mutation(db, task.id)
        loaded = TaskRepository.get_task_by_id(db, task.id)
        if loaded is None:
            raise ValueError("Expected loaded to be set")
        return loaded
