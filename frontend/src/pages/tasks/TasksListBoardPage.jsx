import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getProject, listProjectMembers } from '../../api/projectsApi';
import { listProjectTasks, listWorkspaceTasks } from '../../api/tasksApi';
import { listWorkspaceMembers, listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { TaskAssignModal } from '../../components/tasks/TaskAssignModal';
import { TaskCreateModal } from '../../components/tasks/TaskCreateModal';
import { TaskKanbanBoard } from '../../components/tasks/TaskKanbanBoard';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useWorkspaceSwitchReset } from '../../hooks/useWorkspaceSwitchReset';
import { formatDateTime } from '../../utils/formatters';
import {
  formatTaskStatusLabel,
  isTaskDueSoon,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_TYPES,
  toUtcIsoFromLocalInput,
} from '../../utils/taskHelpers';

const PAGE_LIMIT = 25;

export function TasksListBoardPage() {
  const { projectId: routeProjectId } = useParams();
  const [searchParams] = useSearchParams();
  const { workspaces, activeWorkspaceId, activeWorkspace, selectWorkspace, workspaceEpoch } =
    useWorkspaceContext();

  const [projectRecord, setProjectRecord] = useState(null);
  const [projects, setProjects] = useState([]);
  const [members, setMembers] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);

  const [viewMode, setViewMode] = useState('board');
  const [search, setSearch] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [taskTypeFilter, setTaskTypeFilter] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState(searchParams.get('assignee_id') || '');
  const [dueBeforeLocal, setDueBeforeLocal] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(searchParams.get('overdue_only') === 'true');
  const [dueSoonOnly, setDueSoonOnly] = useState(searchParams.get('due_soon_only') === 'true');
  const [sortBy, setSortBy] = useState('updated_at');
  const [sortOrder, setSortOrder] = useState('desc');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [assignModalTask, setAssignModalTask] = useState(null);

  const { begin } = useLatestRequest();
  const { begin: beginMeta } = useLatestRequest();
  const isWorkspaceResetting = useWorkspaceSwitchReset(routeProjectId ? '' : activeWorkspaceId, () => {
    setSearch('');
    setProjectFilter('');
    setStatusFilter('');
    setPriorityFilter('');
    setTaskTypeFilter('');
    setAssigneeFilter('');
    setDueBeforeLocal('');
    setOverdueOnly(false);
    setDueSoonOnly(false);
    setOffset(0);
    setTasks([]);
  });

  const effectiveWorkspaceId = routeProjectId
    ? projectRecord?.workspace_id || activeWorkspaceId
    : activeWorkspaceId;

  const projectNameById = useMemo(() => {
    const map = {};
    projects.forEach((p) => {
      map[p.id] = p.name;
    });
    if (projectRecord) {
      map[projectRecord.id] = projectRecord.name;
    }
    return map;
  }, [projectRecord, projects]);

  const loadMetadata = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!routeProjectId && !activeWorkspaceId) {
        return;
      }
      const { signal, isCurrent, cleanup } = beginMeta(externalSignal);
      try {
        if (routeProjectId) {
          const [proj, memRes] = await Promise.all([
            getProject(routeProjectId, { signal }),
            listProjectMembers(routeProjectId, { limit: 100, offset: 0 }, { signal }),
          ]);
          if (!isCurrent()) {
            return;
          }
          setProjectRecord(proj);
          setProjects([proj]);
          setMembers(memRes.items || []);
          if (proj.workspace_id && proj.workspace_id !== activeWorkspaceId) {
            selectWorkspace(proj.workspace_id);
          }
        } else {
          setProjectRecord(null);
          const [projRes, memRes] = await Promise.all([
            listWorkspaceProjects(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
            listWorkspaceMembers(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
          ]);
          if (!isCurrent()) {
            return;
          }
          setProjects(projRes.items || []);
          setMembers(memRes.items || []);
        }
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    },
    [activeWorkspaceId, beginMeta, routeProjectId, selectWorkspace],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadMetadata({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadMetadata, workspaceEpoch]);

  const loadTasks = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!routeProjectId && !activeWorkspaceId) {
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoading(true);
      setError(null);

      const queryParams = {
        limit: PAGE_LIMIT,
        offset,
        search: search.trim() || undefined,
        status: statusFilter || undefined,
        priority: priorityFilter || undefined,
        task_type: taskTypeFilter || undefined,
        assignee_id: assigneeFilter || undefined,
        due_before: dueBeforeLocal ? toUtcIsoFromLocalInput(dueBeforeLocal) || undefined : undefined,
        overdue_only: overdueOnly || undefined,
        due_soon_only: dueSoonOnly || undefined,
        sort_by: sortBy,
        sort_order: sortOrder,
      };
      if (!routeProjectId && projectFilter) {
        queryParams.project_id = projectFilter;
      }

      try {
        const res = routeProjectId
          ? await listProjectTasks(routeProjectId, queryParams, { signal })
          : await listWorkspaceTasks(activeWorkspaceId, queryParams, { signal });
        if (!isCurrent()) {
          return;
        }
        setTasks(res.items || []);
        setTotal(res.meta?.total ?? 0);
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [
      activeWorkspaceId,
      assigneeFilter,
      begin,
      dueBeforeLocal,
      dueSoonOnly,
      offset,
      overdueOnly,
      priorityFilter,
      projectFilter,
      routeProjectId,
      search,
      sortBy,
      sortOrder,
      statusFilter,
      taskTypeFilter,
    ],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadTasks({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadTasks, workspaceEpoch]);

  const handleSort = (colKey) => {
    if (sortBy === colKey) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(colKey);
      setSortOrder(colKey === 'due_at' ? 'asc' : 'desc');
    }
    setOffset(0);
  };

  const resetFilters = () => {
    setSearch('');
    setProjectFilter('');
    setStatusFilter('');
    setPriorityFilter('');
    setTaskTypeFilter('');
    setAssigneeFilter('');
    setDueBeforeLocal('');
    setOverdueOnly(false);
    setDueSoonOnly(false);
    setSortBy('updated_at');
    setSortOrder('desc');
    setOffset(0);
  };

  const tableColumns = [
    {
      key: 'title',
      label: 'Task',
      sortKey: 'title',
      render: (row) => (
        <div>
          <Link to={`/tasks/${row.id}`} className="fw-semibold text-decoration-none">
            {row.title}
          </Link>
          <div className="text-muted" style={{ fontSize: '0.76rem' }}>
            {row.project_id ? projectNameById[row.project_id] || 'Project Task' : 'Workspace Task'} ·{' '}
            {row.task_type}
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      sortKey: 'status',
      render: (row) => <StatusBadge status={row.status} label={formatTaskStatusLabel(row.status)} />,
    },
    {
      key: 'priority',
      label: 'Priority',
      sortKey: 'priority',
      render: (row) => <StatusBadge status={row.priority} label={row.priority} />,
    },
    {
      key: 'assignee',
      label: 'Assignee',
      render: (row) => (
        <div className="d-flex align-items-center gap-2">
          {row.assignee ? (
            <span>{row.assignee.full_name}</span>
          ) : (
            <StatusBadge status={row.is_active ? 'warning' : 'neutral'} label="Unassigned" />
          )}
          {row.is_active && (
            <button
              type="button"
              className="btn btn-link btn-sm p-0 text-decoration-none"
              onClick={() => setAssignModalTask(row)}
            >
              {row.assignee_id ? 'Reassign' : 'Assign'}
            </button>
          )}
        </div>
      ),
    },
    {
      key: 'progress_percent',
      label: 'Progress',
      sortKey: 'progress',
      render: (row) => `${row.progress_percent}%`,
    },
    {
      key: 'due_at',
      label: 'Deadline',
      sortKey: 'due_at',
      render: (row) => {
        if (!row.due_at) {
          return <span className="text-muted">None</span>;
        }
        return (
          <div className="d-flex flex-column gap-1">
            <span>{formatDateTime(row.due_at)}</span>
            {row.is_overdue ? (
              <StatusBadge status="error" label="Overdue" />
            ) : isTaskDueSoon(row) ? (
              <StatusBadge status="warning" label="Due Soon" />
            ) : null}
          </div>
        );
      },
    },
    {
      key: 'updated_at',
      label: 'Updated',
      sortKey: 'updated_at',
      render: (row) => <span className="text-secondary">{formatDateTime(row.updated_at)}</span>,
    },
  ];

  const memberOptions = useMemo(() => {
    const seen = new Set();
    const list = [];
    members.forEach((m) => {
      const uid = m.user_id || m.user?.id;
      if (!uid || seen.has(uid)) {
        return;
      }
      seen.add(uid);
      list.push({
        value: uid,
        label: m.full_name || m.user?.full_name || m.email || m.user?.email || uid,
      });
    });
    return list;
  }, [members]);

  return (
    <div>
      <Breadcrumbs
        items={
          routeProjectId
            ? [
                { label: 'Projects', to: '/projects' },
                { label: projectRecord?.name || 'Project', to: `/projects/${routeProjectId}` },
                { label: 'Tasks & Board' },
              ]
            : [
                { label: 'Team Overview', to: '/tasks' },
                { label: 'All Tasks & Board' },
              ]
        }
      />

      <PageHeader
        title={routeProjectId ? `${projectRecord?.name || 'Project'} Tasks` : 'All Tasks & Kanban Board'}
        subtitle={
          routeProjectId
            ? 'Browse and filter project deliverables across Kanban columns or sortable rows.'
            : `All workspace and project tasks in ${activeWorkspace?.name || 'active workspace'}.`
        }
        actions={
          <>
            <div className="btn-group btn-group-sm" role="group" aria-label="Task view mode">
              <button
                type="button"
                className={`btn ${viewMode === 'board' ? 'btn-primary' : 'btn-outline-secondary'}`}
                onClick={() => setViewMode('board')}
              >
                Kanban Board
              </button>
              <button
                type="button"
                className={`btn ${viewMode === 'table' ? 'btn-primary' : 'btn-outline-secondary'}`}
                onClick={() => setViewMode('table')}
              >
                Table View
              </button>
            </div>
            <Link
              to={routeProjectId ? `/projects/${routeProjectId}/tasks/overview` : '/tasks'}
              className="btn btn-outline-secondary btn-sm"
            >
              Overview
            </Link>
            <button
              type="button"
              className="btn btn-teal btn-sm"
              disabled={!effectiveWorkspaceId}
              onClick={() => setCreateOpen(true)}
            >
              + Create Task
            </button>
          </>
        }
      />

      {!routeProjectId && !activeWorkspaceId ? (
        <div className="surface-card p-4 text-center">
          <h2 className="h5 fw-semibold mb-2">No Active Workspace Selected</h2>
          <Link to="/workspaces" className="btn btn-teal btn-sm">
            Go to Workspaces
          </Link>
        </div>
      ) : (
        <>
          <SearchFilterBar
            search={search}
            onSearchChange={(val) => {
              setSearch(val);
              setOffset(0);
            }}
            searchPlaceholder="Search task title or description..."
            filters={[
              ...(!routeProjectId
                ? [
                    {
                      id: 'tasks-filter-project',
                      label: 'Project Scope',
                      value: projectFilter,
                      onChange: (val) => {
                        setProjectFilter(val);
                        setOffset(0);
                      },
                      options: [
                        { value: '', label: 'All Projects + Workspace' },
                        ...projects.map((p) => ({ value: p.id, label: p.name })),
                      ],
                    },
                  ]
                : []),
              {
                id: 'tasks-filter-status',
                label: 'Status',
                value: statusFilter,
                onChange: (val) => {
                  setStatusFilter(val);
                  setOffset(0);
                },
                options: [{ value: '', label: 'All Statuses' }, ...TASK_STATUSES],
              },
              {
                id: 'tasks-filter-priority',
                label: 'Priority',
                value: priorityFilter,
                onChange: (val) => {
                  setPriorityFilter(val);
                  setOffset(0);
                },
                options: [{ value: '', label: 'All Priorities' }, ...TASK_PRIORITIES],
              },
              {
                id: 'tasks-filter-type',
                label: 'Type',
                value: taskTypeFilter,
                onChange: (val) => {
                  setTaskTypeFilter(val);
                  setOffset(0);
                },
                options: [{ value: '', label: 'All Types' }, ...TASK_TYPES],
              },
              {
                id: 'tasks-filter-assignee',
                label: 'Assignee',
                value: assigneeFilter,
                onChange: (val) => {
                  setAssigneeFilter(val);
                  setOffset(0);
                },
                options: [{ value: '', label: 'Anyone' }, ...memberOptions],
              },
            ]}
            onReset={resetFilters}
          />

          <div className="surface-card p-3 mb-3 d-flex flex-wrap align-items-end gap-3">
            <div>
              <label htmlFor="board-due-before" className="form-label small fw-semibold text-secondary mb-1">
                Due Before (Local -&gt; UTC)
              </label>
              <input
                id="board-due-before"
                type="datetime-local"
                className="form-control form-control-sm"
                value={dueBeforeLocal}
                onChange={(e) => {
                  setDueBeforeLocal(e.target.value);
                  setOffset(0);
                }}
              />
            </div>

            <div>
              <label htmlFor="board-sort-by" className="form-label small fw-semibold text-secondary mb-1">
                Sort By
              </label>
              <select
                id="board-sort-by"
                className="form-select form-select-sm"
                value={`${sortBy}:${sortOrder}`}
                onChange={(e) => {
                  const [sb, so] = e.target.value.split(':');
                  setSortBy(sb);
                  setSortOrder(so);
                  setOffset(0);
                }}
              >
                <option value="updated_at:desc">Recently Updated</option>
                <option value="due_at:asc">Earliest Deadline</option>
                <option value="priority:desc">Highest Priority</option>
                <option value="status:asc">Workflow Status</option>
                <option value="progress:desc">Highest Progress</option>
                <option value="created_at:desc">Newest Created</option>
              </select>
            </div>

            <div className="form-check form-check-inline mb-1">
              <input
                id="board-overdue-only"
                type="checkbox"
                className="form-check-input"
                checked={overdueOnly}
                onChange={(e) => {
                  setOverdueOnly(e.target.checked);
                  if (e.target.checked) {
                    setDueSoonOnly(false);
                  }
                  setOffset(0);
                }}
              />
              <label className="form-check-label small fw-medium" htmlFor="board-overdue-only">
                Overdue Only
              </label>
            </div>

            <div className="form-check form-check-inline mb-1">
              <input
                id="board-due-soon-only"
                type="checkbox"
                className="form-check-input"
                checked={dueSoonOnly}
                onChange={(e) => {
                  setDueSoonOnly(e.target.checked);
                  if (e.target.checked) {
                    setOverdueOnly(false);
                  }
                  setOffset(0);
                }}
              />
              <label className="form-check-label small fw-medium" htmlFor="board-due-soon-only">
                Due Soon (48h)
              </label>
            </div>
          </div>

          <ErrorAlert error={error} onRetry={() => loadTasks()} />

          {viewMode === 'board' ? (
            <>
              <TaskKanbanBoard
                tasks={tasks}
                projectNameById={projectNameById}
                workspaceName={activeWorkspace?.name || ''}
                loading={loading}
                onAssignTask={(t) => setAssignModalTask(t)}
              />
              {tasks.some((t) => t.status === 'CANCELLED') && (
                <div className="alert alert-light border mt-3 small mb-0">
                  Note: Cancelled tasks are hidden from Kanban workflow columns. Switch to{' '}
                  <button
                    type="button"
                    className="btn btn-link btn-sm p-0 align-baseline"
                    onClick={() => setViewMode('table')}
                  >
                    Table View
                  </button>{' '}
                  to inspect cancelled records.
                </div>
              )}
            </>
          ) : (
            <DataTable
              columns={tableColumns}
              rows={tasks}
              loading={loading}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSort={handleSort}
              emptyTitle="No matching tasks"
              emptyDescription="Adjust filters or create a new task for this team."
              emptyAction={
                <button
                  type="button"
                  className="btn btn-teal btn-sm"
                  onClick={() => setCreateOpen(true)}
                >
                  + Create Task
                </button>
              }
              caption="Team tasks table"
            />
          )}

          <PaginationControls
            total={total}
            limit={PAGE_LIMIT}
            offset={offset}
            onPageChange={setOffset}
          />
        </>
      )}

      <TaskCreateModal
        open={createOpen}
        workspaces={workspaces}
        initialWorkspaceId={effectiveWorkspaceId || ''}
        initialProjectId={routeProjectId || ''}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false);
          loadTasks();
        }}
      />

      <TaskAssignModal
        open={Boolean(assignModalTask)}
        task={assignModalTask}
        onClose={() => setAssignModalTask(null)}
        onAssigned={() => loadTasks()}
      />
    </div>
  );
}
