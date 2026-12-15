"""Add composite and single-column indexes for search and sort columns."""

from __future__ import annotations

from alembic import op

revision = "0013_search_and_sort_indexes"
down_revision = "0012_user_auth_credentials"
branch_labels = None
depends_on = None

_INDEXES: tuple[tuple[str, str, list[str]], ...] = (
    # workspaces: status/created_at & name sorts/searches
    ("ix_workspaces_status_created", "workspaces", ["status", "created_at"]),
    ("ix_workspaces_name", "workspaces", ["name"]),
    # projects: workspace-scoped updated_at & name sorts/searches
    ("ix_projects_workspace_updated", "projects", ["workspace_id", "updated_at"]),
    ("ix_projects_workspace_name", "projects", ["workspace_id", "name"]),
    # datasets: project-scoped updated_at sort
    ("ix_datasets_project_updated", "datasets", ["workspace_id", "project_id", "updated_at"]),
    # dataset_versions: latest completed version lookup & sort
    (
        "ix_dataset_versions_dataset_proc_ver",
        "dataset_versions",
        ["dataset_id", "processing_status", "version_number"],
    ),
    # dashboards: project-scoped created_at & published_at sorts
    ("ix_dashboards_project_created", "dashboards", ["project_id", "created_at"]),
    ("ix_dashboards_project_published", "dashboards", ["project_id", "published_at"]),
    # dashboard_revisions: published revisions per project sorted by published_at
    (
        "ix_dashboard_revisions_project_published_at",
        "dashboard_revisions",
        ["project_id", "is_published_snapshot", "published_at"],
    ),
    # tasks: workspace-scoped updated_at, priority/due_at, task_type/created_at, title
    ("ix_tasks_ws_updated_at", "tasks", ["workspace_id", "updated_at"]),
    ("ix_tasks_ws_priority_due", "tasks", ["workspace_id", "priority", "due_at"]),
    ("ix_tasks_ws_task_type_created", "tasks", ["workspace_id", "task_type", "created_at"]),
    ("ix_tasks_ws_title", "tasks", ["workspace_id", "title"]),
    # memberships: created_at sort in list_memberships
    ("ix_workspace_memberships_ws_created", "workspace_memberships", ["workspace_id", "created_at"]),
    ("ix_project_memberships_proj_created", "project_memberships", ["project_id", "created_at"]),
    # report_audit_events: dashboard_id & dataset_id filter + created_at sort
    ("ix_report_audit_dashboard_created", "report_audit_events", ["dashboard_id", "created_at"]),
    ("ix_report_audit_dataset_created", "report_audit_events", ["dataset_id", "created_at"]),
)


def upgrade() -> None:
    for index_name, table_name, columns in _INDEXES:
        op.create_index(index_name, table_name, columns, unique=False)


def downgrade() -> None:
    for index_name, table_name, _columns in reversed(_INDEXES):
        op.drop_index(index_name, table_name=table_name)
