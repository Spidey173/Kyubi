import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { listProjectMembers } from '../../api/projectsApi';
import {
  getWorkspaceMemberWorkload,
  getWorkspaceWorkload,
  listWorkspaceMemberTasks,
} from '../../api/tasksApi';
import { listWorkspaceMembers, listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatCard } from '../../components/StatCard';
import { StatusBadge } from '../../components/StatusBadge';
import { TaskAssignModal } from '../../components/tasks/TaskAssignModal';
import { TaskCreateModal } from '../../components/tasks/TaskCreateModal';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useWorkspaceSwitchReset } from '../../hooks/useWorkspaceSwitchReset';
import { formatDateTime } from '../../utils/formatters';
import {
  formatTaskStatusLabel,
  isEligibleActiveMember,
  TASK_STATUSES,
} from '../../utils/taskHelpers';

const PAGE_LIMIT = 20;
const DETAIL_TASKS_LIMIT = 10;

export function EmployeesPage() {
  const { employeeId: routeEmployeeId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const { workspaces, activeWorkspaceId, activeWorkspace, workspaceEpoch } = useWorkspaceContext();

  const [members, setMembers] = useState([]);
  const [memberTotal, setMemberTotal] = useState(0);
  const [projects, setProjects] = useState([]);
  const [projectRolesByUser, setProjectRolesByUser] = useState({});
  const [workloadByUser, setWorkloadByUser] = useState({});
  const [workloadScope, setWorkloadScope] = useState('workspace');

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [offset, setOffset] = useState(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const selectedId = routeEmployeeId || searchParams.get('member') || '';
  const [detailWorkload, setDetailWorkload] = useState(null);
  const [detailTasks, setDetailTasks] = useState([]);
  const [detailTasksTotal, setDetailTasksTotal] = useState(0);
  const [detailTaskStatus, setDetailTaskStatus] = useState('');
  const [detailTaskOffset, setDetailTaskOffset] = useState(0);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialAssignee, setCreateInitialAssignee] = useState('');
  const [assignModalTask, setAssignModalTask] = useState(null);

  const { begin } = useLatestRequest();
  const { begin: beginDetail } = useLatestRequest();
  const isWorkspaceResetting = useWorkspaceSwitchReset(activeWorkspaceId, () => {
    setSearch('');
    setRoleFilter('');
    setStatusFilter('');
    setProjectFilter('');
    setOffset(0);
    setDetailTaskStatus('');
    setDetailTaskOffset(0);
    setDetailWorkload(null);
    setDetailTasks([]);
    setDetailTasksTotal(0);
    setDetailError(null);
    if (!routeEmployeeId) {
      setSearchParams(
        (prev) => {
          if (!prev.get('member')) {
            return prev;
          }
          const next = new URLSearchParams(prev);
          next.delete('member');
          return next;
        },
        { replace: true },
      );
    }
  });

  const loadDirectory = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!activeWorkspaceId) {
        setMembers([]);
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoading(true);
      setError(null);

      try {
        const [memRes, workRes, projRes] = await Promise.all([
          listWorkspaceMembers(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
          getWorkspaceWorkload(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
          listWorkspaceProjects(activeWorkspaceId, { limit: 50, offset: 0 }, { signal }),
        ]);
        if (!isCurrent()) {
          return;
        }

        setMembers(memRes.items || []);
        setMemberTotal(memRes.meta?.total ?? (memRes.items || []).length);

        const wMap = {};
        (workRes.items || []).forEach((w) => {
          wMap[w.user_id] = w;
        });
        setWorkloadByUser(wMap);
        setWorkloadScope(workRes.scope || 'workspace');

        const projItems = projRes.items || [];
        setProjects(projItems);

        if (projItems.length > 0) {
          const projMembersSettled = await Promise.allSettled(
            projItems.slice(0, 12).map(async (p) => {
              const pMemRes = await listProjectMembers(
                p.id,
                { limit: 100, offset: 0 },
                { signal },
              );
              return { project: p, items: pMemRes.items || [] };
            }),
          );
          if (!isCurrent()) {
            return;
          }
          const byUser = {};
          projMembersSettled.forEach((result) => {
            if (result.status !== 'fulfilled') {
              return;
            }
            const { project, items } = result.value;
            items.forEach((pm) => {
              const uid = pm.user_id;
              if (!uid) {
                return;
              }
              if (!byUser[uid]) {
                byUser[uid] = [];
              }
              byUser[uid].push({
                project_id: project.id,
                project_name: project.name,
                role: pm.role,
                status: pm.status,
              });
            });
          });
          setProjectRolesByUser(byUser);
        } else {
          setProjectRolesByUser({});
        }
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
    [activeWorkspaceId, begin],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadDirectory({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadDirectory, workspaceEpoch]);

  const loadSelectedEmployeeDetail = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!activeWorkspaceId || !selectedId) {
        setDetailWorkload(null);
        setDetailTasks([]);
        setDetailTasksTotal(0);
        return;
      }
      const { signal, isCurrent, cleanup } = beginDetail(externalSignal);
      setDetailLoading(true);
      setDetailError(null);
      try {
        const [memWorkSettled, memTasksSettled] = await Promise.allSettled([
          getWorkspaceMemberWorkload(activeWorkspaceId, selectedId, {}, { signal }),
          listWorkspaceMemberTasks(
            activeWorkspaceId,
            selectedId,
            {
              status: detailTaskStatus || undefined,
              limit: DETAIL_TASKS_LIMIT,
              offset: detailTaskOffset,
            },
            { signal },
          ),
        ]);
        if (!isCurrent()) {
          return;
        }
        if (memWorkSettled.status === 'fulfilled') {
          setDetailWorkload(memWorkSettled.value);
        } else if (!isCanceledError(memWorkSettled.reason)) {
          setDetailWorkload(null);
          setDetailError(memWorkSettled.reason);
        }

        if (memTasksSettled.status === 'fulfilled') {
          setDetailTasks(memTasksSettled.value.items || []);
          setDetailTasksTotal(memTasksSettled.value.meta?.total ?? 0);
        } else if (!isCanceledError(memTasksSettled.reason)) {
          setDetailTasks([]);
          setDetailTasksTotal(0);
          setDetailError((prev) => prev || memTasksSettled.reason);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setDetailLoading(false);
        }
      }
    },
    [activeWorkspaceId, beginDetail, detailTaskOffset, detailTaskStatus, selectedId],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadSelectedEmployeeDetail({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadSelectedEmployeeDetail, workspaceEpoch]);

  const enrichedMembers = useMemo(
    () =>
      members.map((m) => {
        const uid = m.user_id || m.user?.id;
        return {
          ...m,
          user_id: uid,
          full_name: m.full_name || m.user?.full_name || 'Unknown Member',
          email: m.email || m.user?.email || '',
          projectMemberships: projectRolesByUser[uid] || [],
          workload: workloadByUser[uid] || null,
        };
      }),
    [members, projectRolesByUser, workloadByUser],
  );

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedMembers.filter((m) => {
      if (q) {
        const matchesText =
          m.full_name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q);
        if (!matchesText) {
          return false;
        }
      }
      if (statusFilter && m.status !== statusFilter) {
        return false;
      }
      if (roleFilter) {
        const [scopeType, targetRole] = roleFilter.split(':');
        const targetLower = targetRole.toLowerCase();
        if (
          scopeType === 'workspace' &&
          String(m.workspace_role || '').toLowerCase() !== targetLower
        ) {
          return false;
        }
        if (
          scopeType === 'project' &&
          !m.projectMemberships.some((pm) => String(pm.role || '').toLowerCase() === targetLower)
        ) {
          return false;
        }
      }
      if (
        projectFilter &&
        !m.projectMemberships.some((pm) => pm.project_id === projectFilter)
      ) {
        return false;
      }
      return true;
    });
  }, [enrichedMembers, projectFilter, roleFilter, search, statusFilter]);

  const pagedMembers = useMemo(
    () => filteredMembers.slice(offset, offset + PAGE_LIMIT),
    [filteredMembers, offset],
  );

  const directoryStats = useMemo(() => {
    const active = members.filter((m) => isEligibleActiveMember(m)).length;
    const suspended = members.filter((m) => !isEligibleActiveMember(m)).length;
    const owners = members.filter((m) => String(m.workspace_role || '').toLowerCase() === 'owner').length;
    return {
      total: memberTotal,
      active,
      suspended,
      owners,
    };
  }, [memberTotal, members]);

  const selectedMember = useMemo(
    () => enrichedMembers.find((m) => m.user_id === selectedId) || null,
    [enrichedMembers, selectedId],
  );

  const selectEmployee = (userId) => {
    setDetailTaskStatus('');
    setDetailTaskOffset(0);
    if (routeEmployeeId) {
      navigate(`/team/employees/${userId}`);
    } else {
      setSearchParams(userId ? { member: userId } : {});
    }
  };

  const clearSelectedEmployee = () => {
    if (routeEmployeeId) {
      navigate('/team/employees');
    } else {
      setSearchParams({});
    }
  };

  const openCreateForEmployee = (userId = '') => {
    setCreateInitialAssignee(userId);
    setCreateOpen(true);
  };

  const renderMetricCell = (emp, field) => {
    if (emp.workload) {
      return emp.workload[field] ?? 0;
    }
    if (workloadScope === 'workspace_member_self') {
      return <span className="text-muted">—</span>;
    }
    return 0;
  };

  const columns = [
    {
      key: 'full_name',
      label: 'Employee',
      render: (emp) => (
        <div>
          <button
            type="button"
            className="btn btn-link btn-sm p-0 fw-semibold text-start text-decoration-none"
            onClick={() => selectEmployee(emp.user_id)}
          >
            {emp.full_name}
          </button>
          <div className="text-muted" style={{ fontSize: '0.76rem' }}>
            {emp.email || 'No email'}
          </div>
        </div>
      ),
    },
    {
      key: 'workspace_role',
      label: 'Workspace Role',
      render: (emp) => (
        <StatusBadge
          status={String(emp.workspace_role || '').toLowerCase() === 'owner' ? 'ok' : 'neutral'}
          label={String(emp.workspace_role || 'member').toUpperCase()}
        />
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (emp) => <StatusBadge status={emp.status} label={emp.status} />,
    },
    {
      key: 'projectMemberships',
      label: 'Project Roles',
      render: (emp) =>
        emp.projectMemberships.length === 0 ? (
          <span className="text-muted">Workspace only</span>
        ) : (
          <div className="d-flex flex-wrap gap-1">
            {emp.projectMemberships.map((pm) => (
              <span
                key={`${emp.user_id}-${pm.project_id}`}
                className="badge text-bg-light border text-dark"
              >
                {pm.project_name}: {String(pm.role).toUpperCase()}
              </span>
            ))}
          </div>
        ),
    },
    {
      key: 'active_tasks',
      label: 'Active',
      render: (emp) => renderMetricCell(emp, 'active_tasks'),
    },
    {
      key: 'pending_tasks',
      label: 'Pending',
      render: (emp) => renderMetricCell(emp, 'pending_tasks'),
    },
    {
      key: 'in_progress_tasks',
      label: 'In Progress',
      render: (emp) => renderMetricCell(emp, 'in_progress_tasks'),
    },
    {
      key: 'overdue_tasks',
      label: 'Overdue',
      render: (emp) => {
        const val = renderMetricCell(emp, 'overdue_tasks');
        return typeof val === 'number' && val > 0 ? (
          <StatusBadge status="error" label={String(val)} />
        ) : (
          val
        );
      },
    },
    {
      key: 'approved_tasks',
      label: 'Completed',
      render: (emp) => renderMetricCell(emp, 'approved_tasks'),
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (emp) => {
        const eligible = isEligibleActiveMember(emp);
        return (
          <div className="d-inline-flex flex-nowrap gap-1">
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm text-nowrap"
              onClick={() => selectEmployee(emp.user_id)}
            >
              Details
            </button>
            <button
              type="button"
              className="btn btn-outline-primary btn-sm text-nowrap"
              disabled={!eligible}
              title={eligible ? 'Create and assign task' : 'Suspended or inactive members cannot receive tasks'}
              onClick={() => openCreateForEmployee(emp.user_id)}
            >
              + Assign Task
            </button>
          </div>
        );
      },
    },
  ];

  return (
    <div>
      <Breadcrumbs
        items={[
          { label: 'Team Overview', to: '/tasks' },
          { label: 'Employees Directory' },
        ]}
      />

      <PageHeader
        title="Workspace Employees Directory"
        subtitle={
          activeWorkspace
            ? `Real workspace & project memberships for ${activeWorkspace.name}.`
            : 'Select an active workspace to inspect team members and workloads.'
        }
        badges={
          activeWorkspace && (
            <StatusBadge status={activeWorkspace.status} label={activeWorkspace.name} />
          )
        }
        actions={
          <>
            <Link to="/tasks" className="btn btn-outline-secondary btn-sm">
              Team Overview
            </Link>
            <Link to="/tasks/workload" className="btn btn-outline-secondary btn-sm">
              Workload Chart
            </Link>
            <button
              type="button"
              className="btn btn-teal btn-sm"
              disabled={!activeWorkspaceId}
              onClick={() => openCreateForEmployee('')}
            >
              + Create Task
            </button>
          </>
        }
      />

      {!activeWorkspaceId ? (
        <div className="surface-card p-4 text-center">
          <h2 className="h5 fw-semibold mb-2">No Active Workspace Selected</h2>
          <p className="text-secondary small mb-3">
            Select or create a workspace to inspect employees and assign tasks.
          </p>
          <Link to="/workspaces" className="btn btn-teal btn-sm">
            Go to Workspaces
          </Link>
        </div>
      ) : (
        <>
          <div className="row g-3 mb-4">
            <div className="col-6 col-lg-3">
              <StatCard
                label="Total Employees"
                value={loading ? '—' : directoryStats.total}
                subtitle="Workspace membership records"
              />
            </div>
            <div className="col-6 col-lg-3">
              <StatCard
                label="Active Employees"
                value={loading ? '—' : directoryStats.active}
                badge={<StatusBadge status="active" label="Eligible" />}
              />
            </div>
            <div className="col-6 col-lg-3">
              <StatCard
                label="Workspace Owners"
                value={loading ? '—' : directoryStats.owners}
                badge={<StatusBadge status="admin" label="OWNER" />}
              />
            </div>
            <div className="col-6 col-lg-3">
              <StatCard
                label="Suspended Members"
                value={loading ? '—' : directoryStats.suspended}
                badge={<StatusBadge status="neutral" label="Ineligible" />}
              />
            </div>
          </div>

          <div className="alert alert-info py-2 px-3 small mb-3" role="note">
            <strong>Authentication Deferred:</strong> Separate multi-employee login sessions await the
            upcoming authentication phase. The directory loads real workspace/project memberships, and
            role/workload permissions remain enforced server-side.
          </div>

          <SearchFilterBar
            search={search}
            onSearchChange={(val) => {
              setSearch(val);
              setOffset(0);
            }}
            searchLabel="Search Employees"
            searchPlaceholder="Filter by employee name or email..."
            filters={[
              {
                id: 'emp-role-filter',
                label: 'Role',
                value: roleFilter,
                onChange: (val) => {
                  setRoleFilter(val);
                  setOffset(0);
                },
                options: [
                  { value: '', label: 'All Roles' },
                  { value: 'workspace:owner', label: 'Workspace Owner' },
                  { value: 'workspace:member', label: 'Workspace Member' },
                  { value: 'project:admin', label: 'Project Admin' },
                  { value: 'project:editor', label: 'Project Editor' },
                  { value: 'project:viewer', label: 'Project Viewer' },
                ],
              },
              {
                id: 'emp-status-filter',
                label: 'Membership Status',
                value: statusFilter,
                onChange: (val) => {
                  setStatusFilter(val);
                  setOffset(0);
                },
                options: [
                  { value: '', label: 'All Statuses' },
                  { value: 'active', label: 'Active' },
                  { value: 'suspended', label: 'Suspended' },
                ],
              },
              {
                id: 'emp-project-filter',
                label: 'Project',
                value: projectFilter,
                onChange: (val) => {
                  setProjectFilter(val);
                  setOffset(0);
                },
                options: [
                  { value: '', label: 'All Projects' },
                  ...projects.map((p) => ({ value: p.id, label: p.name })),
                ],
              },
            ]}
            onReset={() => {
              setSearch('');
              setRoleFilter('');
              setStatusFilter('');
              setProjectFilter('');
              setOffset(0);
            }}
          />

          <ErrorAlert error={error} onRetry={() => loadDirectory()} />

          <DataTable
            columns={columns}
            rows={pagedMembers}
            rowKey={(emp) => emp.user_id}
            loading={loading}
            emptyTitle="No matching employees"
            emptyDescription="No workspace members matched your current role, status, or search filter."
            emptyAction={
              search || roleFilter || statusFilter || projectFilter ? (
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  onClick={() => {
                    setSearch('');
                    setRoleFilter('');
                    setStatusFilter('');
                    setProjectFilter('');
                    setOffset(0);
                  }}
                >
                  Reset Filters
                </button>
              ) : null
            }
            caption="Workspace employees directory"
          />

          <PaginationControls
            total={filteredMembers.length}
            limit={PAGE_LIMIT}
            offset={offset}
            onPageChange={setOffset}
          />

          {selectedId && (
            <section
              className="surface-card p-3 mt-4"
              aria-label="Employee workload and assigned tasks detail panel"
            >
              <div className="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
                <div>
                  <h2 className="h5 fw-bold mb-1">
                    {selectedMember?.full_name || detailWorkload?.full_name || 'Employee Details'}
                  </h2>
                  <div className="small text-secondary">
                    {(selectedMember?.email || detailWorkload?.email || 'No email')} · Workspace Role:{' '}
                    <strong>
                      {String(
                        selectedMember?.workspace_role || detailWorkload?.workspace_role || 'member',
                      ).toUpperCase()}
                    </strong>
                  </div>
                </div>
                <div className="d-flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-teal btn-sm"
                    disabled={selectedMember ? !isEligibleActiveMember(selectedMember) : false}
                    title={
                      selectedMember && !isEligibleActiveMember(selectedMember)
                        ? 'Suspended or inactive members cannot be assigned tasks'
                        : 'Create a new task for this employee'
                    }
                    onClick={() => openCreateForEmployee(selectedId)}
                  >
                    + Assign New Task
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline-secondary btn-sm"
                    onClick={clearSelectedEmployee}
                  >
                    Close Panel
                  </button>
                </div>
              </div>

              <ErrorAlert error={detailError} onRetry={() => loadSelectedEmployeeDetail()} />

              {detailLoading && !detailWorkload ? (
                <LoadingSpinner label="Loading employee workload and assigned tasks..." />
              ) : (
                <>
                  {detailWorkload && (
                    <div className="row g-2 mb-3">
                      <div className="col-6 col-md-2">
                        <StatCard label="Assigned" value={detailWorkload.total_assigned_tasks} />
                      </div>
                      <div className="col-6 col-md-2">
                        <StatCard label="Active" value={detailWorkload.active_tasks} />
                      </div>
                      <div className="col-6 col-md-2">
                        <StatCard label="Pending" value={detailWorkload.pending_tasks} />
                      </div>
                      <div className="col-6 col-md-2">
                        <StatCard label="In Progress" value={detailWorkload.in_progress_tasks} />
                      </div>
                      <div className="col-6 col-md-2">
                        <StatCard label="Overdue" value={detailWorkload.overdue_tasks} />
                      </div>
                      <div className="col-6 col-md-2">
                        <StatCard
                          label="Completion"
                          value={`${Number(detailWorkload.completion_percentage ?? 0).toFixed(0)}%`}
                        />
                      </div>
                    </div>
                  )}

                  <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                    <h3 className="h6 fw-bold mb-0">Assigned Tasks ({detailTasksTotal})</h3>
                    <select
                      aria-label="Filter employee tasks by status"
                      className="form-select form-select-sm"
                      style={{ width: '170px' }}
                      value={detailTaskStatus}
                      onChange={(e) => {
                        setDetailTaskStatus(e.target.value);
                        setDetailTaskOffset(0);
                      }}
                    >
                      <option value="">All Statuses</option>
                      {TASK_STATUSES.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {detailTasks.length === 0 ? (
                    <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
                      <p className="text-secondary small mb-0">
                        No tasks assigned to this employee matching the selected filter.
                      </p>
                      {detailTaskStatus ? (
                        <button
                          type="button"
                          className="btn btn-outline-secondary btn-sm"
                          onClick={() => {
                            setDetailTaskStatus('');
                            setDetailTaskOffset(0);
                          }}
                        >
                          Clear Status Filter
                        </button>
                      ) : (
                        selectedMember &&
                        isEligibleActiveMember(selectedMember) && (
                          <button
                            type="button"
                            className="btn btn-outline-primary btn-sm"
                            onClick={() => openCreateForEmployee(selectedId)}
                          >
                            + Assign Task
                          </button>
                        )
                      )}
                    </div>
                  ) : (
                    <div className="table-responsive">
                      <table className="table table-sm align-middle mb-0 small">
                        <caption className="visually-hidden">
                          Assigned tasks for selected employee
                        </caption>
                        <thead className="table-light">
                          <tr>
                            <th scope="col">Title</th>
                            <th scope="col">Status</th>
                            <th scope="col">Priority</th>
                            <th scope="col">Progress</th>
                            <th scope="col">Deadline</th>
                            <th scope="col">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailTasks.map((t) => (
                            <tr key={t.id}>
                              <td>
                                <Link to={`/tasks/${t.id}`} className="fw-semibold text-decoration-none">
                                  {t.title}
                                </Link>
                              </td>
                              <td>
                                <StatusBadge status={t.status} label={formatTaskStatusLabel(t.status)} />
                              </td>
                              <td>
                                <StatusBadge status={t.priority} label={t.priority} />
                              </td>
                              <td>{t.progress_percent}%</td>
                              <td>
                                {t.due_at ? formatDateTime(t.due_at) : <span className="text-muted">None</span>}
                              </td>
                              <td>
                                <div className="d-flex gap-1">
                                  {t.is_active && (
                                    <button
                                      type="button"
                                      className="btn btn-outline-primary btn-sm"
                                      onClick={() => setAssignModalTask(t)}
                                    >
                                      Reassign
                                    </button>
                                  )}
                                  <Link to={`/tasks/${t.id}`} className="btn btn-outline-secondary btn-sm">
                                    Open
                                  </Link>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <PaginationControls
                    total={detailTasksTotal}
                    limit={DETAIL_TASKS_LIMIT}
                    offset={detailTaskOffset}
                    onPageChange={setDetailTaskOffset}
                  />
                </>
              )}
            </section>
          )}
        </>
      )}

      <TaskCreateModal
        open={createOpen}
        workspaces={workspaces}
        initialWorkspaceId={activeWorkspaceId || ''}
        initialAssigneeId={createInitialAssignee}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false);
          loadDirectory();
          if (selectedId) {
            loadSelectedEmployeeDetail();
          }
        }}
      />

      <TaskAssignModal
        open={Boolean(assignModalTask)}
        task={assignModalTask}
        onClose={() => setAssignModalTask(null)}
        onAssigned={() => {
          loadDirectory();
          loadSelectedEmployeeDetail();
        }}
      />
    </div>
  );
}
