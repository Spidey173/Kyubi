"""Regression tests asserting O(1) SQL query counts for fixed N+1 hotspots."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

from app.core.config import Settings
from app.models.dataset import Dataset
from app.models.enums import (
    DatasetStatus,
    MembershipStatus,
    ProjectRole,
    ProjectStatus,
    TaskPriority,
    TaskStatus,
    UserStatus,
    WorkspaceRole,
    WorkspaceStatus,
)
from app.models.project import Project
from app.models.project_membership import ProjectMembership
from app.models.task import Task
from app.models.user import User
from app.models.workspace import Workspace
from app.models.workspace_membership import WorkspaceMembership
from app.repositories.project_repository import ProjectRepository
from app.schemas.analytics import FilterOperator
from app.schemas.dashboard import DashboardFilterMapping, DashboardFilterSpec
from app.services.auth_service import ensure_demo_accounts
from app.services.notification_service import NotificationService
from app.services.permission_service import ActorIdentity
from app.services.task_reminder_service import TaskReminderService
from app.services.widget_validation_service import validate_dashboard_filters
from sqlalchemy import event
from sqlalchemy.orm import Session


@contextmanager
def count_sql_queries(db: Session) -> Iterator[list[str]]:
    """Record every SQL statement executed against the session's engine."""
    statements: list[str] = []
    engine = db.get_bind()

    def _before_cursor_execute(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)


def _create_workspace_and_owner(db: Session) -> tuple[Workspace, User]:
    owner = User(
        email=f"owner-{uuid.uuid4().hex[:8]}@example.com",
        full_name="Workspace Owner",
        status=UserStatus.ACTIVE,
        password_hash="not-used-in-unit-test",
    )
    ws = Workspace(
        name="Perf Workspace",
        slug=f"perf-ws-{uuid.uuid4().hex[:8]}",
        status=WorkspaceStatus.ACTIVE,
    )
    db.add_all([owner, ws])
    db.flush()
    db.add(
        WorkspaceMembership(
            workspace_id=ws.id,
            user_id=owner.id,
            workspace_role=WorkspaceRole.OWNER,
            status=MembershipStatus.ACTIVE,
        )
    )
    db.flush()
    return ws, owner


def test_sole_admin_projects_runs_single_query(db_session: Session) -> None:
    ws, admin_a = _create_workspace_and_owner(db_session)
    admin_b = User(
        email=f"admin-b-{uuid.uuid4().hex[:8]}@example.com",
        full_name="Second Admin",
        status=UserStatus.ACTIVE,
        password_hash="x",
    )
    db_session.add(admin_b)
    db_session.flush()
    db_session.add(
        WorkspaceMembership(
            workspace_id=ws.id,
            user_id=admin_b.id,
            workspace_role=WorkspaceRole.MEMBER,
            status=MembershipStatus.ACTIVE,
        )
    )

    expected_sole: set[uuid.UUID] = set()
    for idx in range(10):
        proj = Project(
            workspace_id=ws.id,
            name=f"Project {idx}",
            slug=f"proj-{idx}-{uuid.uuid4().hex[:6]}",
            status=ProjectStatus.ACTIVE,
            created_by=admin_a.id,
        )
        db_session.add(proj)
        db_session.flush()
        db_session.add(
            ProjectMembership(
                workspace_id=ws.id,
                project_id=proj.id,
                user_id=admin_a.id,
                role=ProjectRole.ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )
        if idx % 2 == 0:
            expected_sole.add(proj.id)
        else:
            db_session.add(
                ProjectMembership(
                    workspace_id=ws.id,
                    project_id=proj.id,
                    user_id=admin_b.id,
                    role=ProjectRole.ADMIN,
                    status=MembershipStatus.ACTIVE,
                )
            )
    db_session.commit()

    with count_sql_queries(db_session) as queries:
        result = ProjectRepository.list_active_project_ids_where_user_is_sole_admin(
            db_session, ws.id, admin_a.id
        )

    assert set(result) == expected_sole
    assert len(queries) == 1, f"Expected 1 grouped query, got {len(queries)}: {queries}"


def test_send_custom_notification_batches_inserts(db_session: Session) -> None:
    ws, owner = _create_workspace_and_owner(db_session)
    recipient_ids: list[uuid.UUID] = []
    for idx in range(15):
        member = User(
            email=f"member-{idx}-{uuid.uuid4().hex[:6]}@example.com",
            full_name=f"Member {idx}",
            status=UserStatus.ACTIVE,
            password_hash="x",
        )
        db_session.add(member)
        db_session.flush()
        db_session.add(
            WorkspaceMembership(
                workspace_id=ws.id,
                user_id=member.id,
                workspace_role=WorkspaceRole.MEMBER,
                status=MembershipStatus.ACTIVE,
            )
        )
        recipient_ids.append(member.id)
    db_session.commit()

    actor = ActorIdentity(
        user_id=owner.id,
        email=owner.email,
        full_name=owner.full_name,
        status=owner.status,
        auth_mode="jwt",
    )

    with count_sql_queries(db_session) as queries:
        sent = NotificationService.send_custom_notification(
            db_session,
            actor,
            workspace_id=ws.id,
            recipient_user_ids=recipient_ids,
            title="Release Notice",
            message="Pipeline schema lock updated.",
        )

    assert len(sent) == 15
    insert_queries = [q for q in queries if q.lstrip().upper().startswith("INSERT")]
    assert len(insert_queries) == 1, f"Expected 1 bulk INSERT, got {len(insert_queries)}"
    assert len(queries) <= 5, f"Expected O(1) queries, got {len(queries)}"


def test_task_reminder_cycle_batches_notifications_and_deduplicates(db_session: Session) -> None:
    ws, owner = _create_workspace_and_owner(db_session)
    now = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)

    for idx in range(10):
        db_session.add(
            Task(
                workspace_id=ws.id,
                project_id=None,
                title=f"Overdue task {idx}",
                status=TaskStatus.IN_PROGRESS,
                priority=TaskPriority.HIGH,
                assignee_id=owner.id,
                created_by=owner.id,
                due_at=now - timedelta(hours=idx + 1),
            )
        )
        db_session.add(
            Task(
                workspace_id=ws.id,
                project_id=None,
                title=f"Upcoming task {idx}",
                status=TaskStatus.IN_PROGRESS,
                priority=TaskPriority.MEDIUM,
                assignee_id=owner.id,
                created_by=owner.id,
                due_at=now + timedelta(hours=2),
            )
        )
    db_session.commit()

    with count_sql_queries(db_session) as queries_first:
        summary_first = TaskReminderService.run_reminder_cycle(
            db_session,
            now=now,
            upcoming_windows_hours=[24],
            overdue_enabled=True,
            batch_size=100,
        )

    assert summary_first["scanned"] == 20
    assert summary_first["overdue_created"] == 10
    assert summary_first["upcoming_created"] == 10
    assert summary_first["duplicates_skipped"] == 0
    # 1 SELECT batch + 1 bulk INSERT overdue + 1 bulk INSERT upcoming = 3 statements (vs 41 before).
    assert len(queries_first) <= 4, f"Expected O(1) queries per batch, got {len(queries_first)}"

    with count_sql_queries(db_session) as queries_second:
        summary_second = TaskReminderService.run_reminder_cycle(
            db_session,
            now=now,
            upcoming_windows_hours=[24],
            overdue_enabled=True,
            batch_size=100,
        )

    assert summary_second["overdue_created"] == 0
    assert summary_second["upcoming_created"] == 0
    assert summary_second["duplicates_skipped"] == 20
    assert len(queries_second) <= 4, f"Expected O(1) queries on rerun, got {len(queries_second)}"


def test_validate_dashboard_filters_batches_dataset_lookups(
    db_session: Session, test_settings: Settings
) -> None:
    ws, owner = _create_workspace_and_owner(db_session)
    proj = Project(
        workspace_id=ws.id,
        name="Filter Project",
        slug=f"filter-proj-{uuid.uuid4().hex[:6]}",
        status=ProjectStatus.ACTIVE,
        created_by=owner.id,
    )
    db_session.add(proj)
    db_session.flush()

    dataset_ids: list[uuid.UUID] = []
    for idx in range(8):
        ds = Dataset(
            workspace_id=ws.id,
            project_id=proj.id,
            name=f"Dataset {idx}",
            status=DatasetStatus.ACTIVE,
            created_by=owner.id,
        )
        db_session.add(ds)
        db_session.flush()
        dataset_ids.append(ds.id)
    db_session.commit()

    filters = [
        DashboardFilterSpec(
            filter_id="region_filter",
            label="Region",
            operator=FilterOperator.EQUALS,
            mappings=[
                DashboardFilterMapping(dataset_id=ds_id, column="region")
                for ds_id in dataset_ids
            ],
        )
    ]

    with count_sql_queries(db_session) as queries:
        normalized, _compat, _warnings = validate_dashboard_filters(
            db_session,
            actor=None,
            storage=None,
            workspace_id=ws.id,
            project_id=proj.id,
            filters=filters,
            settings=test_settings,
        )

    assert len(normalized) == 1
    assert len(queries) == 1, f"Expected 1 batched dataset query, got {len(queries)}"


def test_ensure_demo_accounts_uses_batched_queries(db_session: Session) -> None:
    # First call seeds demo accounts; second call verifies idempotent O(1) lookups.
    ensure_demo_accounts(db_session)

    with count_sql_queries(db_session) as queries:
        ensure_demo_accounts(db_session)

    # 1 users IN + 1 workspace + 1 ws_memberships IN + 1 project + 1 proj_memberships IN = 5.
    assert len(queries) <= 5, f"Expected <= 5 batched queries on rerun, got {len(queries)}"
