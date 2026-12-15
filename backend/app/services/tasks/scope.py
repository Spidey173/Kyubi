"""Business logic service for Team & Task Management workflows, concurrency, and workloads."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.core.exceptions import ConflictError, ForbiddenError, NotFoundError, ValidationError
from app.models.dataset_version import DatasetVersion
from app.models.enums import (
    DashboardStatus,
    DatasetStatus,
    MembershipStatus,
    ProjectStatus,
    TaskResourceType,
    TaskStatus,
    TaskType,
    UserStatus,
    VersionLifecycleStatus,
    WorkspaceRole,
)
from app.models.project_membership import ProjectMembership
from app.models.task import Task
from app.models.user import User
from app.repositories.dashboard_repository import DashboardRepository
from app.repositories.dataset_repository import DatasetRepository
from app.repositories.export_repository import ExportRepository
from app.repositories.project_repository import ProjectRepository
from app.repositories.task_repository import TaskRepository
from app.repositories.user_repository import UserRepository
from app.repositories.workspace_repository import WorkspaceRepository
from app.services.permission_service import (
    ActorIdentity,
    ProjectAccessContext,
    ProjectPermission,
    WorkspaceAccessContext,
    WorkspacePermission,
    require_project_permission,
    require_workspace_permission,
)
from app.services.scoping_service import resolve_project_access, resolve_workspace_access

_TERMINAL_TASK_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.APPROVED, TaskStatus.CANCELLED}
)



class _TaskScopeMixin:
    @staticmethod
    def _ensure_active_task(task: Task) -> None:
        if task.status in _TERMINAL_TASK_STATUSES:
            raise ConflictError(
                f"Task is already {task.status.value} and can no longer be modified.",
                details={"task_id": str(task.id), "status": task.status.value},
            )

    @staticmethod
    def _check_expected_version(task: Task, expected_version: int | None) -> None:
        if expected_version is not None and task.version_number != expected_version:
            raise ConflictError(
                "Task was modified concurrently; refresh to obtain the latest version_number.",
                details={
                    "code": "OPTIMISTIC_LOCK_CONFLICT",
                    "task_id": str(task.id),
                    "expected_version": expected_version,
                    "current_version": task.version_number,
                },
            )

    @staticmethod
    def _acquire_version_bump(
        db: Session,
        task: Task,
        *,
        expected_status: TaskStatus | None = None,
    ) -> int:
        prev_version = int(task.version_number)
        new_version = prev_version + 1
        try:
            rowcount = TaskRepository.compare_and_bump_version(
                db,
                task_id=task.id,
                expected_version=prev_version,
                new_version=new_version,
                expected_status=expected_status,
            )
        except (IntegrityError, OperationalError) as exc:
            db.rollback()
            raise ConflictError(
                "Task was modified concurrently; refresh to obtain the latest version_number.",
                details={"code": "OPTIMISTIC_LOCK_CONFLICT", "task_id": str(task.id)},
            ) from exc

        if rowcount != 1:
            db.rollback()
            raise ConflictError(
                "Task was modified concurrently; refresh to obtain the latest version_number.",
                details={"code": "OPTIMISTIC_LOCK_CONFLICT", "task_id": str(task.id)},
            )

        task.version_number = new_version
        return new_version

    @staticmethod
    def _commit_mutation(db: Session, task_id: uuid.UUID) -> None:
        try:
            db.commit()
        except (IntegrityError, OperationalError) as exc:
            db.rollback()
            raise ConflictError(
                "Task update conflicted with another concurrent modification.",
                details={"code": "OPTIMISTIC_LOCK_CONFLICT", "task_id": str(task_id)},
            ) from exc

    @staticmethod
    def _resolve_scope(
        db: Session,
        actor: ActorIdentity,
        *,
        workspace_id: uuid.UUID | None,
        project_id: uuid.UUID | None,
        require_manage: bool = False,
        require_active_project_for_mutation: bool = False,
    ) -> WorkspaceAccessContext | ProjectAccessContext:
        if project_id is not None:
            proj_ctx = resolve_project_access(
                db,
                actor,
                project_id,
                expected_workspace_id=workspace_id,
                permission=ProjectPermission.VIEW_PROJECT,
            )
            if require_manage:
                require_project_permission(proj_ctx, ProjectPermission.MANAGE_TASKS)
            elif (
                require_active_project_for_mutation
                and proj_ctx.project.status == ProjectStatus.ARCHIVED
            ):
                raise ForbiddenError(
                    "Project is archived; task mutations are disabled.",
                    details={"project_id": str(project_id)},
                )
            return proj_ctx

        if workspace_id is None:
            raise ValueError("Expected workspace_id to be set")
        ws_ctx = resolve_workspace_access(
            db,
            actor,
            workspace_id,
            permission=WorkspacePermission.VIEW_WORKSPACE,
        )
        if require_manage:
            require_workspace_permission(ws_ctx, WorkspacePermission.MANAGE_TASKS)
        return ws_ctx

    @classmethod
    def _ensure_task_readable(
        cls,
        db: Session,
        actor: ActorIdentity,
        task: Task,
    ) -> WorkspaceAccessContext | ProjectAccessContext:
        ctx = cls._resolve_scope(
            db,
            actor,
            workspace_id=task.workspace_id,
            project_id=task.project_id,
            require_manage=False,
        )
        if isinstance(ctx, WorkspaceAccessContext) and not ctx.is_workspace_owner:
            if task.assignee_id != actor.user_id:
                raise ForbiddenError(
                    "You do not have permission to access this workspace task.",
                    details={"task_id": str(task.id)},
                )
        return ctx

    @staticmethod
    def _validate_assignee(
        db: Session,
        *,
        workspace_id: uuid.UUID,
        project_id: uuid.UUID | None,
        assignee_id: uuid.UUID | None,
    ) -> User | None:
        if assignee_id is None:
            return None

        target_user = UserRepository.get_by_id(db, assignee_id)
        if target_user is None:
            raise NotFoundError(
                "Target assignee user was not found.",
                details={"assignee_id": str(assignee_id)},
            )
        if target_user.status != UserStatus.ACTIVE:
            raise ValidationError(
                "Cannot assign a task to an inactive or suspended user.",
                details={"assignee_id": str(assignee_id), "status": target_user.status.value},
            )

        ws_member = WorkspaceRepository.get_membership(db, workspace_id, assignee_id)
        if ws_member is None or ws_member.status != MembershipStatus.ACTIVE:
            raise ValidationError(
                "Task assignee must hold an active membership in this workspace.",
                details={"workspace_id": str(workspace_id), "assignee_id": str(assignee_id)},
            )

        if project_id is not None:
            proj_member = ProjectRepository.get_membership(
                db, workspace_id, project_id, assignee_id
            )
            if proj_member is not None:
                if proj_member.status != MembershipStatus.ACTIVE:
                    raise ValidationError(
                        "Task assignee's project membership is inactive or suspended.",
                        details={"project_id": str(project_id), "assignee_id": str(assignee_id)},
                    )
            elif ws_member.workspace_role != WorkspaceRole.OWNER:
                raise ValidationError(
                    "Task assignee must hold an active membership in this project.",
                    details={"project_id": str(project_id), "assignee_id": str(assignee_id)},
                )

        return target_user

    @staticmethod
    def _resolve_resource_binding(
        db: Session,
        *,
        workspace_id: uuid.UUID,
        project_id: uuid.UUID | None,
        task_type: TaskType,
        resource_type: TaskResourceType | None,
        resource_id: uuid.UUID | None,
    ) -> tuple[
        uuid.UUID | None,
        uuid.UUID | None,
        uuid.UUID | None,
        uuid.UUID | None,
        dict[str, Any],
    ]:
        if (resource_type is None) != (resource_id is None):
            raise ValidationError("resource_type and resource_id must both be provided together.")

        if task_type == TaskType.ANALYTICS and (resource_type is None or resource_id is None):
            raise ValidationError(
                "ANALYTICS tasks require both resource_type and resource_id.",
                details={"task_type": task_type.value},
            )

        if resource_type is None or resource_id is None:
            return None, None, None, None, {}

        if project_id is None:
            raise ValidationError(
                "Resource-linked tasks must belong to a project within the workspace.",
                details={"resource_type": resource_type.value},
            )

        if resource_type == TaskResourceType.DATASET:
            dataset = DatasetRepository.get_dataset_in_project(
                db,
                workspace_id=workspace_id,
                project_id=project_id,
                dataset_id=resource_id,
            )
            if dataset is None:
                raise NotFoundError(
                    "Referenced dataset was not found in this project.",
                    details={"resource_id": str(resource_id)},
                )
            if dataset.status == DatasetStatus.ARCHIVED:
                raise ConflictError(
                    "Cannot link a task to an archived dataset.",
                    details={"dataset_id": str(dataset.id)},
                )
            return (
                dataset.id,
                None,
                None,
                None,
                {
                    "resource_type": resource_type.value,
                    "resource_name": dataset.name,
                    "status": dataset.status.value,
                },
            )

        if resource_type == TaskResourceType.DATASET_VERSION:
            stmt = select(DatasetVersion).where(
                DatasetVersion.workspace_id == workspace_id,
                DatasetVersion.project_id == project_id,
                DatasetVersion.id == resource_id,
            )
            version = db.scalar(stmt)
            if version is None:
                raise NotFoundError(
                    "Referenced dataset version was not found in this project.",
                    details={"resource_id": str(resource_id)},
                )
            parent_ds = DatasetRepository.get_dataset_in_project(
                db,
                workspace_id=workspace_id,
                project_id=project_id,
                dataset_id=version.dataset_id,
            )
            if (
                parent_ds is None
                or parent_ds.status == DatasetStatus.ARCHIVED
                or version.lifecycle_status == VersionLifecycleStatus.ARCHIVED
            ):
                raise ConflictError(
                    "Cannot link a task to an archived dataset or dataset version.",
                    details={"dataset_version_id": str(version.id)},
                )
            return (
                version.dataset_id,
                version.id,
                None,
                None,
                {
                    "resource_type": resource_type.value,
                    "dataset_id": str(version.dataset_id),
                    "version_number": version.version_number,
                    "original_filename": version.original_filename,
                    "processing_status": version.processing_status.value,
                    "lifecycle_status": version.lifecycle_status.value,
                },
            )

        if resource_type == TaskResourceType.DASHBOARD:
            dashboard = DashboardRepository.get_dashboard_by_id(db, resource_id)
            if (
                dashboard is None
                or dashboard.workspace_id != workspace_id
                or dashboard.project_id != project_id
            ):
                raise NotFoundError(
                    "Referenced dashboard was not found in this project.",
                    details={"resource_id": str(resource_id)},
                )
            if dashboard.status == DashboardStatus.ARCHIVED:
                raise ConflictError(
                    "Cannot link a task to an archived dashboard.",
                    details={"dashboard_id": str(dashboard.id)},
                )
            return (
                None,
                None,
                dashboard.id,
                None,
                {
                    "resource_type": resource_type.value,
                    "resource_name": dashboard.name,
                    "status": dashboard.status.value,
                },
            )

        if resource_type == TaskResourceType.REPORT:
            export_job = ExportRepository.get_job_by_id(db, resource_id)
            if (
                export_job is None
                or export_job.workspace_id != workspace_id
                or export_job.project_id != project_id
            ):
                raise NotFoundError(
                    "Referenced report export was not found in this project.",
                    details={"resource_id": str(resource_id)},
                )
            return (
                None,
                None,
                None,
                export_job.id,
                {
                    "resource_type": resource_type.value,
                    "report_title": export_job.report_title or export_job.output_filename,
                    "export_type": export_job.export_type.value,
                    "export_format": export_job.export_format.value,
                    "status": export_job.status.value,
                },
            )

        raise ValidationError("Unsupported task resource_type.")

    @staticmethod
    def _ensure_not_self_review(task: Task, reviewer_actor: ActorIdentity) -> None:
        if (
            task.assignee_id == reviewer_actor.user_id
            or task.submitted_by == reviewer_actor.user_id
        ):
            raise ForbiddenError(
                "Users cannot review, approve, or reject their own assigned tasks or submissions.",
                details={"task_id": str(task.id)},
            )

    @staticmethod
    def _list_actor_project_ids(
        db: Session, workspace_id: uuid.UUID, user_id: uuid.UUID
    ) -> list[uuid.UUID]:
        stmt = select(ProjectMembership.project_id).where(
            ProjectMembership.workspace_id == workspace_id,
            ProjectMembership.user_id == user_id,
            ProjectMembership.status == MembershipStatus.ACTIVE,
        )
        return list(db.scalars(stmt).all())
