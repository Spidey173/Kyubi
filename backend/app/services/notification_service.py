"""Notification orchestration service for task workflow events and user inbox APIs."""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import UTC, datetime

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.core.exceptions import ForbiddenError, NotFoundError
from app.models.enums import (
    MembershipStatus,
    NotificationType,
    ProjectRole,
    UserStatus,
    WorkspaceRole,
    WorkspaceStatus,
)
from app.models.notification import Notification
from app.models.project_membership import ProjectMembership
from app.models.task import Task
from app.models.task_activity_event import TaskActivityEvent
from app.models.task_comment import TaskComment
from app.models.user import User
from app.models.workspace import Workspace
from app.models.workspace_membership import WorkspaceMembership
from app.repositories.notification_repository import NotificationRepository
from app.repositories.user_repository import UserRepository
from app.services.permission_service import ActorIdentity, WorkspacePermission
from app.services.scoping_service import resolve_workspace_access


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _truncate_text(text_val: str | None, max_len: int = 160) -> str:
    cleaned = " ".join((text_val or "").strip().split())
    if len(cleaned) <= max_len:
        return cleaned
    return f"{cleaned[: max_len - 3].rstrip()}..."


def _format_event_key(
    activity_event: TaskActivityEvent,
    notification_type: NotificationType,
    suffix: str | None = None,
) -> str:
    base = (
        f"task_event:{activity_event.task_id}:seq:{activity_event.sequence_number}:"
        f"{notification_type.value}"
    )
    if suffix:
        return f"{base}:{suffix}"
    return base


class NotificationService:
    """Service managing notification queries, read state mutations, and task event emissions."""

    @staticmethod
    def _filter_active_workspace_recipients(
        db: Session,
        *,
        workspace_id: uuid.UUID,
        candidate_user_ids: Iterable[uuid.UUID | None],
        exclude_user_ids: Iterable[uuid.UUID | None] = (),
    ) -> list[uuid.UUID]:
        excluded = {uid for uid in exclude_user_ids if uid is not None}
        candidates = sorted(
            {uid for uid in candidate_user_ids if uid is not None and uid not in excluded}
        )
        if not candidates:
            return []

        stmt = (
            select(User.id)
            .join(WorkspaceMembership, WorkspaceMembership.user_id == User.id)
            .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
            .where(
                WorkspaceMembership.workspace_id == workspace_id,
                WorkspaceMembership.status == MembershipStatus.ACTIVE,
                Workspace.status == WorkspaceStatus.ACTIVE,
                User.status == UserStatus.ACTIVE,
                User.id.in_(candidates),
            )
            .order_by(User.id.asc())
        )
        return list(db.scalars(stmt).all())

    @staticmethod
    def _filter_task_participant_recipients(
        db: Session,
        *,
        task: Task,
        candidate_user_ids: Iterable[uuid.UUID | None],
        exclude_user_ids: Iterable[uuid.UUID | None] = (),
    ) -> list[uuid.UUID]:
        """Keep only active workspace members who currently have visibility to the task."""
        active_ws_users = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=task.workspace_id,
            candidate_user_ids=candidate_user_ids,
            exclude_user_ids=exclude_user_ids,
        )
        if not active_ws_users:
            return []

        if task.project_id is None:
            # Workspace-level tasks are visible only to Workspace OWNERs or the task assignee.
            owner_stmt = select(WorkspaceMembership.user_id).where(
                WorkspaceMembership.workspace_id == task.workspace_id,
                WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                WorkspaceMembership.status == MembershipStatus.ACTIVE,
                WorkspaceMembership.user_id.in_(active_ws_users),
            )
            owners = set(db.scalars(owner_stmt).all())
            return [uid for uid in active_ws_users if uid in owners or uid == task.assignee_id]

        pm_join = and_(
            ProjectMembership.workspace_id == WorkspaceMembership.workspace_id,
            ProjectMembership.project_id == task.project_id,
            ProjectMembership.user_id == WorkspaceMembership.user_id,
        )
        proj_stmt = (
            select(WorkspaceMembership.user_id)
            .outerjoin(ProjectMembership, pm_join)
            .where(
                WorkspaceMembership.workspace_id == task.workspace_id,
                WorkspaceMembership.status == MembershipStatus.ACTIVE,
                WorkspaceMembership.user_id.in_(active_ws_users),
                or_(
                    WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                    and_(
                        ProjectMembership.id.is_not(None),
                        ProjectMembership.status == MembershipStatus.ACTIVE,
                    ),
                ),
            )
        )
        permitted = set(db.scalars(proj_stmt).all())
        return [uid for uid in active_ws_users if uid in permitted]

    @staticmethod
    def _resolve_reviewer_recipients(
        db: Session,
        *,
        task: Task,
        exclude_user_ids: Iterable[uuid.UUID | None],
    ) -> list[uuid.UUID]:
        """Resolve authorized active Workspace OWNERs and Project ADMINs able to review."""
        excluded = {uid for uid in exclude_user_ids if uid is not None}

        if task.project_id is None:
            stmt = (
                select(WorkspaceMembership.user_id)
                .join(User, User.id == WorkspaceMembership.user_id)
                .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
                .where(
                    WorkspaceMembership.workspace_id == task.workspace_id,
                    WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                    WorkspaceMembership.status == MembershipStatus.ACTIVE,
                    Workspace.status == WorkspaceStatus.ACTIVE,
                    User.status == UserStatus.ACTIVE,
                )
            )
        else:
            pm_join = and_(
                ProjectMembership.workspace_id == WorkspaceMembership.workspace_id,
                ProjectMembership.project_id == task.project_id,
                ProjectMembership.user_id == WorkspaceMembership.user_id,
            )
            stmt = (
                select(WorkspaceMembership.user_id)
                .join(User, User.id == WorkspaceMembership.user_id)
                .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
                .outerjoin(ProjectMembership, pm_join)
                .where(
                    WorkspaceMembership.workspace_id == task.workspace_id,
                    WorkspaceMembership.status == MembershipStatus.ACTIVE,
                    Workspace.status == WorkspaceStatus.ACTIVE,
                    User.status == UserStatus.ACTIVE,
                    or_(
                        WorkspaceMembership.workspace_role == WorkspaceRole.OWNER,
                        and_(
                            ProjectMembership.id.is_not(None),
                            ProjectMembership.status == MembershipStatus.ACTIVE,
                            ProjectMembership.role == ProjectRole.ADMIN,
                        ),
                    ),
                )
            )
        rows = sorted(set(db.scalars(stmt).all()) - excluded)
        return rows

    @staticmethod
    def notify_task_assigned_or_reassigned(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        previous_assignee_id: uuid.UUID | None,
        new_assignee_id: uuid.UUID | None,
        note: str | None = None,
    ) -> None:
        if previous_assignee_id == new_assignee_id:
            return

        if previous_assignee_id is None and new_assignee_id is not None:
            recipients = NotificationService._filter_active_workspace_recipients(
                db,
                workspace_id=task.workspace_id,
                candidate_user_ids=[new_assignee_id],
                exclude_user_ids=[actor.user_id],
            )
            for rid in recipients:
                msg = (
                    f'{actor.full_name} assigned you to "{task.title}" '
                    f"({task.priority.value} priority)."
                )
                if note:
                    msg = f"{msg} Note: {_truncate_text(note, 120)}"
                NotificationRepository.create_if_absent(
                    db,
                    recipient_user_id=rid,
                    workspace_id=task.workspace_id,
                    project_id=task.project_id,
                    task_id=task.id,
                    notification_type=NotificationType.TASK_ASSIGNED,
                    title=f"Task assigned: {task.title}",
                    message=msg,
                    metadata={
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "priority": task.priority.value,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                        "role": "assignee",
                    },
                    idempotency_key=_format_event_key(
                        activity_event, NotificationType.TASK_ASSIGNED
                    ),
                )
            return

        if previous_assignee_id is not None and new_assignee_id is None:
            recipients = NotificationService._filter_active_workspace_recipients(
                db,
                workspace_id=task.workspace_id,
                candidate_user_ids=[previous_assignee_id],
                exclude_user_ids=[actor.user_id],
            )
            for rid in recipients:
                msg = f'{actor.full_name} removed your assignment from "{task.title}".'
                if note:
                    msg = f"{msg} Note: {_truncate_text(note, 120)}"
                NotificationRepository.create_if_absent(
                    db,
                    recipient_user_id=rid,
                    workspace_id=task.workspace_id,
                    project_id=task.project_id,
                    task_id=task.id,
                    notification_type=NotificationType.TASK_UNASSIGNED,
                    title=f"Task unassigned: {task.title}",
                    message=msg,
                    metadata={
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                        "role": "previous_assignee",
                    },
                    idempotency_key=_format_event_key(
                        activity_event, NotificationType.TASK_UNASSIGNED
                    ),
                )
            return

        # Reassignment: previous_assignee_id -> new_assignee_id (both non-null)
        if new_assignee_id is None:
            raise ValueError("Expected new_assignee_id to be set")
        if previous_assignee_id is None:
            raise ValueError("Expected previous_assignee_id to be set")
        new_user = UserRepository.get_by_id(db, new_assignee_id)
        new_assignee_name = new_user.full_name if new_user else str(new_assignee_id)

        active_recipients = set(
            NotificationService._filter_active_workspace_recipients(
                db,
                workspace_id=task.workspace_id,
                candidate_user_ids=[new_assignee_id, previous_assignee_id],
                exclude_user_ids=[actor.user_id],
            )
        )
        items: list[dict[str, object]] = []
        if new_assignee_id in active_recipients:
            msg = (
                f'{actor.full_name} reassigned "{task.title}" to you '
                f"({task.priority.value} priority)."
            )
            if note:
                msg = f"{msg} Note: {_truncate_text(note, 120)}"
            items.append(
                {
                    "recipient_user_id": new_assignee_id,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_REASSIGNED,
                    "title": f"Task reassigned to you: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "previous_assignee_id": str(previous_assignee_id),
                        "new_assignee_id": str(new_assignee_id),
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                        "role": "new_assignee",
                    },
                    "idempotency_key": _format_event_key(
                        activity_event, NotificationType.TASK_REASSIGNED, "new"
                    ),
                }
            )
        if previous_assignee_id in active_recipients and previous_assignee_id != new_assignee_id:
            msg = f'{actor.full_name} reassigned "{task.title}" to {new_assignee_name}.'
            if note:
                msg = f"{msg} Note: {_truncate_text(note, 120)}"
            items.append(
                {
                    "recipient_user_id": previous_assignee_id,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_REASSIGNED,
                    "title": f"Task reassigned: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "previous_assignee_id": str(previous_assignee_id),
                        "new_assignee_id": str(new_assignee_id),
                        "new_assignee_name": new_assignee_name,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                        "role": "previous_assignee",
                    },
                    "idempotency_key": _format_event_key(
                        activity_event, NotificationType.TASK_REASSIGNED, "prev"
                    ),
                }
            )
        NotificationRepository.bulk_create_if_absent(db, items)

    @staticmethod
    def notify_task_submitted(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        submission_note: str | None = None,
    ) -> None:
        recipients = NotificationService._resolve_reviewer_recipients(
            db,
            task=task,
            exclude_user_ids=[actor.user_id, task.assignee_id, task.submitted_by],
        )
        msg = f'{actor.full_name} submitted "{task.title}" for review.'
        if submission_note:
            msg = f"{msg} Note: {_truncate_text(submission_note, 120)}"
        idem_key = _format_event_key(activity_event, NotificationType.TASK_SUBMITTED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_SUBMITTED,
                    "title": f"Submission ready for review: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "submitted_by": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def notify_task_approved(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        review_note: str | None = None,
    ) -> None:
        recipients = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=task.workspace_id,
            candidate_user_ids=[task.assignee_id, task.submitted_by],
            exclude_user_ids=[actor.user_id],
        )
        msg = f'{actor.full_name} approved your submission for "{task.title}".'
        if review_note:
            msg = f"{msg} Note: {_truncate_text(review_note, 120)}"
        idem_key = _format_event_key(activity_event, NotificationType.TASK_APPROVED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_APPROVED,
                    "title": f"Task approved: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "reviewer_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def notify_task_rejected(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        rejection_reason: str,
        review_note: str | None = None,
    ) -> None:
        recipients = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=task.workspace_id,
            candidate_user_ids=[task.assignee_id, task.submitted_by],
            exclude_user_ids=[actor.user_id],
        )
        msg = (
            f'{actor.full_name} rejected "{task.title}". '
            f"Reason: {_truncate_text(rejection_reason, 160)}"
        )
        if review_note:
            msg = f"{msg} Note: {_truncate_text(review_note, 80)}"
        idem_key = _format_event_key(activity_event, NotificationType.TASK_REJECTED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_REJECTED,
                    "title": f"Rework requested: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "reviewer_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                        "rejection_reason": _truncate_text(rejection_reason, 240),
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def notify_task_comment_added(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        comment_id: uuid.UUID,
        comment_body: str,
        progress_percent: int | None = None,
    ) -> None:
        prior_commenters = list(
            db.scalars(
                select(TaskComment.author_id).where(
                    TaskComment.workspace_id == task.workspace_id,
                    TaskComment.task_id == task.id,
                )
            ).all()
        )
        prior_actors = list(
            db.scalars(
                select(TaskActivityEvent.actor_id).where(
                    TaskActivityEvent.workspace_id == task.workspace_id,
                    TaskActivityEvent.task_id == task.id,
                )
            ).all()
        )
        recipients = NotificationService._filter_task_participant_recipients(
            db,
            task=task,
            candidate_user_ids=[
                task.assignee_id,
                task.created_by,
                task.submitted_by,
                task.reviewer_id,
                *prior_commenters,
                *prior_actors,
            ],
            exclude_user_ids=[actor.user_id],
        )
        excerpt = _truncate_text(comment_body, 140)
        idem_key = _format_event_key(activity_event, NotificationType.TASK_COMMENT_ADDED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_COMMENT_ADDED,
                    "title": f'New comment on "{task.title}"',
                    "message": f'{actor.full_name} commented: "{excerpt}"',
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "comment_id": str(comment_id),
                        "progress_percent": progress_percent,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def notify_task_deadline_changed(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        previous_due_at: datetime | None,
        new_due_at: datetime | None,
    ) -> None:
        if previous_due_at == new_due_at:
            return
        recipients = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=task.workspace_id,
            candidate_user_ids=[task.assignee_id],
            exclude_user_ids=[actor.user_id],
        )
        due_text = (
            new_due_at.astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC")
            if new_due_at is not None
            else "cleared"
        )
        msg = f'{actor.full_name} updated deadline for "{task.title}" to {due_text}.'
        idem_key = _format_event_key(activity_event, NotificationType.TASK_DEADLINE_CHANGED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_DEADLINE_CHANGED,
                    "title": f"Deadline updated: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "previous_due_at": previous_due_at.isoformat() if previous_due_at else None,
                        "new_due_at": new_due_at.isoformat() if new_due_at else None,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def notify_task_cancelled(
        db: Session,
        *,
        task: Task,
        actor: ActorIdentity,
        activity_event: TaskActivityEvent,
        reason: str | None = None,
    ) -> None:
        recipients = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=task.workspace_id,
            candidate_user_ids=[task.assignee_id, task.submitted_by],
            exclude_user_ids=[actor.user_id],
        )
        msg = f'{actor.full_name} cancelled "{task.title}".'
        if reason:
            msg = f"{msg} Reason: {_truncate_text(reason, 120)}"
        idem_key = _format_event_key(activity_event, NotificationType.TASK_CANCELLED)
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": task.workspace_id,
                    "project_id": task.project_id,
                    "task_id": task.id,
                    "notification_type": NotificationType.TASK_CANCELLED,
                    "title": f"Task cancelled: {task.title}",
                    "message": msg,
                    "metadata": {
                        "task_id": str(task.id),
                        "task_title": task.title,
                        "reason": _truncate_text(reason, 200) if reason else None,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": idem_key,
                }
                for rid in recipients
            ],
        )

    @staticmethod
    def list_notifications(
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID | None = None,
        is_read: bool | None = None,
        notification_type: NotificationType | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[Notification], int, int]:
        if workspace_id is not None:
            resolve_workspace_access(
                db,
                actor,
                workspace_id,
                permission=WorkspacePermission.VIEW_WORKSPACE,
            )
        return NotificationRepository.list_notifications(
            db,
            recipient_user_id=actor.user_id,
            workspace_id=workspace_id,
            is_read=is_read,
            notification_type=notification_type,
            limit=limit,
            offset=offset,
        )

    @staticmethod
    def get_unread_count(
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID | None = None,
    ) -> int:
        if workspace_id is not None:
            resolve_workspace_access(
                db,
                actor,
                workspace_id,
                permission=WorkspacePermission.VIEW_WORKSPACE,
            )
        return NotificationRepository.get_unread_count(
            db,
            recipient_user_id=actor.user_id,
            workspace_id=workspace_id,
        )

    @staticmethod
    def mark_as_read(
        db: Session,
        actor: ActorIdentity,
        notification_id: uuid.UUID,
    ) -> Notification:
        notification = NotificationRepository.get_by_id(db, notification_id, for_update=True)
        if notification is None:
            raise NotFoundError("Notification not found.")
        if notification.recipient_user_id != actor.user_id:
            raise ForbiddenError(
                "Users cannot inspect or modify another employee's notifications.",
                details={"notification_id": str(notification_id)},
            )
        resolve_workspace_access(
            db,
            actor,
            notification.workspace_id,
            permission=WorkspacePermission.VIEW_WORKSPACE,
        )
        if not notification.is_read:
            NotificationRepository.mark_as_read(db, notification, read_at=_utc_now())
            db.commit()
            db.refresh(notification)
        return notification

    @staticmethod
    def mark_all_as_read(
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID | None = None,
        notification_type: NotificationType | None = None,
    ) -> tuple[int, datetime]:
        if workspace_id is not None:
            resolve_workspace_access(
                db,
                actor,
                workspace_id,
                permission=WorkspacePermission.VIEW_WORKSPACE,
            )
        now = _utc_now()
        marked_count = NotificationRepository.mark_all_as_read(
            db,
            recipient_user_id=actor.user_id,
            read_at=now,
            workspace_id=workspace_id,
            notification_type=notification_type,
        )
        db.commit()
        return marked_count, now

    @staticmethod
    def send_custom_notification(
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID,
        recipient_user_ids: list[uuid.UUID],
        title: str,
        message: str,
        project_id: uuid.UUID | None = None,
        task_id: uuid.UUID | None = None,
    ) -> list[uuid.UUID]:
        """Allow Workspace Owners or Project Admins to send direct notifications to members."""
        from app.services.permission_service import ProjectPermission
        from app.services.scoping_service import resolve_project_access

        try:
            resolve_workspace_access(
                db,
                actor,
                workspace_id,
                permission=WorkspacePermission.MANAGE_WORKSPACE,
            )
        except ForbiddenError:
            if project_id is None:
                raise
            resolve_project_access(
                db,
                actor,
                project_id,
                permission=ProjectPermission.MANAGE_PROJECT,
            )

        recipients = NotificationService._filter_active_workspace_recipients(
            db,
            workspace_id=workspace_id,
            candidate_user_ids=recipient_user_ids,
        )
        batch_id = uuid.uuid4().hex
        clean_title = title.strip()
        clean_message = message.strip()
        NotificationRepository.bulk_create_if_absent(
            db,
            [
                {
                    "recipient_user_id": rid,
                    "workspace_id": workspace_id,
                    "project_id": project_id,
                    "task_id": task_id,
                    "notification_type": NotificationType.TASK_ASSIGNED,
                    "title": clean_title,
                    "message": clean_message,
                    "metadata": {
                        "custom_admin_message": True,
                        "actor_id": str(actor.user_id),
                        "actor_name": actor.full_name,
                    },
                    "idempotency_key": f"admin_custom:{batch_id}:{rid}",
                }
                for rid in recipients
            ],
        )
        db.commit()
        return list(recipients)
