import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bar } from 'react-chartjs-2';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getProject } from '../../api/projectsApi';
import { getProjectWorkload, getWorkspaceWorkload } from '../../api/tasksApi';
import { listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { TaskSummaryStrip } from '../../components/tasks/TaskSummaryStrip';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useWorkspaceSwitchReset } from '../../hooks/useWorkspaceSwitchReset';
import { ensureChartsRegistered } from '../../utils/chartSetup';

ensureChartsRegistered();

const PAGE_LIMIT = 25;

export function EmployeeWorkloadPage() {
  const { projectId: routeProjectId } = useParams();
  const { activeWorkspaceId, activeWorkspace, selectWorkspace, workspaceEpoch } =
    useWorkspaceContext();

  const [projectRecord, setProjectRecord] = useState(null);
  const [projects, setProjects] = useState([]);
  const [selectedProjectFilter, setSelectedProjectFilter] = useState('');
  const [search, setSearch] = useState('');
  const [dueSoonHours, setDueSoonHours] = useState('48');
  const [offset, setOffset] = useState(0);

  const [workloadData, setWorkloadData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const { begin } = useLatestRequest();
  const { begin: beginProjects } = useLatestRequest();
  const isWorkspaceResetting = useWorkspaceSwitchReset(routeProjectId ? '' : activeWorkspaceId, () => {
    setSelectedProjectFilter('');
    setSearch('');
    setOffset(0);
    setWorkloadData(null);
  });

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    const loadScopeMeta = async () => {
      if (!routeProjectId && !activeWorkspaceId) {
        return;
      }
      const { signal, isCurrent, cleanup } = beginProjects(controller.signal);
      try {
        if (routeProjectId) {
          const proj = await getProject(routeProjectId, { signal });
          if (!isCurrent()) {
            return;
          }
          setProjectRecord(proj);
          setProjects([proj]);
          if (proj.workspace_id && proj.workspace_id !== activeWorkspaceId) {
            selectWorkspace(proj.workspace_id);
          }
        } else {
          setProjectRecord(null);
          const projRes = await listWorkspaceProjects(
            activeWorkspaceId,
            { limit: 100, offset: 0 },
            { signal },
          );
          if (!isCurrent()) {
            return;
          }
          setProjects(projRes.items || []);
        }
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    };
    loadScopeMeta();
    return () => controller.abort();
  }, [activeWorkspaceId, beginProjects, isWorkspaceResetting, routeProjectId, selectWorkspace, workspaceEpoch]);

  const loadWorkload = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!routeProjectId && !activeWorkspaceId) {
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoading(true);
      setError(null);

      const queryParams = {
        search: search.trim() || undefined,
        due_soon_hours: Number(dueSoonHours) || 48,
        limit: PAGE_LIMIT,
        offset,
      };
      if (!routeProjectId && selectedProjectFilter) {
        queryParams.project_id = selectedProjectFilter;
      }

      try {
        const res = routeProjectId
          ? await getProjectWorkload(routeProjectId, queryParams, { signal })
          : await getWorkspaceWorkload(activeWorkspaceId, queryParams, { signal });
        if (!isCurrent()) {
          return;
        }
        setWorkloadData(res);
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
    [activeWorkspaceId, begin, dueSoonHours, offset, routeProjectId, search, selectedProjectFilter],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadWorkload({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadWorkload, workspaceEpoch]);

  const items = useMemo(() => workloadData?.items || [], [workloadData]);
  const total = workloadData?.meta?.total ?? 0;

  const chartData = useMemo(
    () => ({
      labels: items.map((m) => m.full_name),
      datasets: [
        {
          label: 'Pending',
          data: items.map((m) => m.pending_tasks),
          backgroundColor: '#94a3b8',
        },
        {
          label: 'In Progress',
          data: items.map((m) => m.in_progress_tasks),
          backgroundColor: '#1d4ed8',
        },
        {
          label: 'Submitted',
          data: items.map((m) => m.submitted_tasks),
          backgroundColor: '#7c3aed',
        },
        {
          label: 'Approved',
          data: items.map((m) => m.approved_tasks),
          backgroundColor: '#059669',
        },
        {
          label: 'Overdue',
          data: items.map((m) => m.overdue_tasks),
          backgroundColor: '#dc2626',
        },
      ],
    }),
    [items],
  );

  const columns = [
    {
      key: 'full_name',
      label: 'Employee',
      minWidth: '195px',
      headerClassName: 'table-sticky-left',
      cellClassName: 'table-sticky-left',
      render: (row) => (
        <div style={{ maxWidth: '215px' }}>
          <Link
            to={`/team/employees/${row.user_id}`}
            className="fw-semibold text-decoration-none d-block text-truncate"
          >
            {row.full_name}
          </Link>
          <div className="text-muted text-truncate" style={{ fontSize: '0.76rem' }}>
            {row.email}
          </div>
        </div>
      ),
    },
    {
      key: 'role',
      label: 'Role',
      minWidth: '92px',
      render: (row) => (
        <div className="d-flex flex-wrap gap-1">
          <StatusBadge
            status={row.project_role || row.workspace_role}
            label={(row.project_role || row.workspace_role).toUpperCase()}
          />
        </div>
      ),
    },
    {
      key: 'total_assigned_tasks',
      label: 'Assigned',
      minWidth: '76px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'pending_tasks',
      label: 'Pending',
      minWidth: '72px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'in_progress_tasks',
      label: 'In Progress',
      minWidth: '92px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'submitted_tasks',
      label: 'Review',
      minWidth: '68px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'approved_tasks',
      label: 'Approved',
      minWidth: '80px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'rejected_tasks',
      label: 'Rejected',
      minWidth: '76px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'overdue_tasks',
      label: 'Overdue',
      minWidth: '74px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (row) =>
        row.overdue_tasks > 0 ? (
          <StatusBadge status="error" label={String(row.overdue_tasks)} />
        ) : (
          0
        ),
    },
    {
      key: 'due_soon_tasks',
      label: 'Due Soon',
      minWidth: '80px',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
    },
    {
      key: 'completion_percentage',
      label: 'Completion',
      minWidth: '90px',
      headerClassName: 'text-end',
      cellClassName: 'text-end fw-medium',
      render: (row) => `${Number(row.completion_percentage ?? 0).toFixed(1)}%`,
    },
    {
      key: 'actions',
      label: 'Tasks',
      minWidth: '116px',
      headerClassName: 'table-sticky-right text-end',
      cellClassName: 'table-sticky-right text-end',
      render: (row) => (
        <Link
          to={`${
            routeProjectId ? `/projects/${routeProjectId}/tasks` : '/tasks/all'
          }?assignee_id=${row.user_id}`}
          aria-label={`Inspect tasks for ${row.full_name}`}
          className="btn btn-outline-primary btn-sm text-nowrap"
        >
          Inspect Tasks
        </Link>
      ),
    },
  ];

  return (
    <div>
      <Breadcrumbs
        items={
          routeProjectId
            ? [
                { label: 'Projects', to: '/projects' },
                { label: projectRecord?.name || 'Project', to: `/projects/${routeProjectId}` },
                { label: 'Employee Workload' },
              ]
            : [
                { label: 'Team Overview', to: '/tasks' },
                { label: 'Employee Workload' },
              ]
        }
      />

      <PageHeader
        title="Employee Workload & Capacity"
        subtitle={
          routeProjectId
            ? `Aggregated member task load for ${projectRecord?.name || 'project'}.`
            : `Aggregated member task load for ${activeWorkspace?.name || 'active workspace'}.`
        }
        badges={
          workloadData?.scope && (
            <StatusBadge
              status="analytics"
              label={`Scope: ${workloadData.scope.replace(/_/g, ' ')}`}
            />
          )
        }
        actions={
          <Link
            to={routeProjectId ? `/projects/${routeProjectId}/tasks/overview` : '/tasks'}
            className="btn btn-outline-secondary btn-sm"
          >
            Team Overview
          </Link>
        }
      />

      <TaskSummaryStrip summary={workloadData?.summary} loading={loading && !workloadData} />

      <SearchFilterBar
        search={search}
        onSearchChange={(val) => {
          setSearch(val);
          setOffset(0);
        }}
        searchPlaceholder="Search employee name or email..."
        filters={[
          ...(!routeProjectId
            ? [
                {
                  id: 'workload-project-filter',
                  label: 'Project Scope',
                  value: selectedProjectFilter,
                  onChange: (val) => {
                    setSelectedProjectFilter(val);
                    setOffset(0);
                  },
                  options: [
                    { value: '', label: 'All Workspace Tasks' },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ],
                },
              ]
            : []),
          {
            id: 'workload-due-window',
            label: 'Due Soon Window',
            value: dueSoonHours,
            onChange: (val) => {
              setDueSoonHours(val);
              setOffset(0);
            },
            options: [
              { value: '24', label: 'Next 24 hours' },
              { value: '48', label: 'Next 48 hours' },
              { value: '72', label: 'Next 72 hours' },
              { value: '168', label: 'Next 7 days' },
            ],
          },
        ]}
        onReset={() => {
          setSearch('');
          setSelectedProjectFilter('');
          setDueSoonHours('48');
          setOffset(0);
        }}
      />

      <ErrorAlert error={error} onRetry={() => loadWorkload()} />

      {items.length > 0 && (
        <section className="surface-card p-3 mb-4" aria-label="Workload visualization chart">
          <h2 className="h6 fw-bold mb-3">Task Distribution by Employee</h2>
          <div style={{ height: '280px' }}>
            <Bar
              data={chartData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'bottom' } },
                scales: {
                  x: { stacked: false },
                  y: { beginAtZero: true, ticks: { precision: 0 } },
                },
              }}
            />
          </div>
        </section>
      )}

      <DataTable
        columns={columns}
        rows={items}
        rowKey={(row) => row.user_id}
        loading={loading}
        emptyTitle="No workload records available"
        emptyDescription="Active members and their assigned task counts appear here. Adjust filters or inspect the Employees Directory."
        emptyAction={
          search || selectedProjectFilter ? (
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              onClick={() => {
                setSearch('');
                setSelectedProjectFilter('');
                setOffset(0);
              }}
            >
              Reset Filters
            </button>
          ) : (
            <Link to="/team/employees" className="btn btn-teal btn-sm">
              View Employees Directory
            </Link>
          )
        }
        caption="Employee workload breakdown table"
        compact
        tableClassName="table-workload"
      />

      <PaginationControls
        total={total}
        limit={PAGE_LIMIT}
        offset={offset}
        onPageChange={setOffset}
      />
    </div>
  );
}
