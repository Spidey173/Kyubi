import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getProject, listProjectMembers } from '../../api/projectsApi';
import {
  getProjectTaskSummary,
  getProjectWorkload,
  getWorkspaceTaskSummary,
  getWorkspaceWorkload,
  listProjectOverdueTasks,
  listProjectTasks,
  listWorkspaceOverdueTasks,
  listWorkspaceTasks,
} from '../../api/tasksApi';
import { listWorkspaceMembers, listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { StatCard } from '../../components/StatCard';
import { StatusBadge } from '../../components/StatusBadge';
import { TaskAssignModal } from '../../components/tasks/TaskAssignModal';
import { TaskCreateModal } from '../../components/tasks/TaskCreateModal';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useWorkspaceSwitchReset } from '../../hooks/useWorkspaceSwitchReset';
import { formatDateTime } from '../../utils/formatters';
import { formatTaskStatusLabel, isEligibleActiveMember } from '../../utils/taskHelpers';

export function TeamOverviewPage() {
  const { projectId: routeProjectId } = useParams();
  const { workspaces, activeWorkspaceId, activeWorkspace, selectWorkspace, workspaceEpoch } =
    useWorkspaceContext();

  const [projectRecord, setProjectRecord] = useState(null);
  const [projects, setProjects] = useState([]);
  const [projectSummaries, setProjectSummaries] = useState([]);
  const [summary, setSummary] = useState(null);
  const [memberStats, setMemberStats] = useState({ total: 0, active: 0 });
  const [workloadItems, setWorkloadItems] = useState([]);
  const [workloadScope, setWorkloadScope] = useState('workspace');
  const [awaitingReview, setAwaitingReview] = useState([]);
  const [overdueTasks, setOverdueTasks] = useState([]);
  const [unassignedTasks, setUnassignedTasks] = useState([]);
  const [recentTasks, setRecentTasks] = useState([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [assignModalTask, setAssignModalTask] = useState(null);

  const { begin } = useLatestRequest();
  const isWorkspaceResetting = useWorkspaceSwitchReset(routeProjectId ? '' : activeWorkspaceId, () => {
    setSummary(null);
    setWorkloadItems([]);
    setProjectSummaries([]);
    setAwaitingReview([]);
    setOverdueTasks([]);
    setUnassignedTasks([]);
    setRecentTasks([]);
    setMemberStats({ total: 0, active: 0 });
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

  const loadOverview = useCallback(
    async ({ signal: externalSignal } = {}) => {
      const targetWsId = routeProjectId ? null : activeWorkspaceId;
      if (!routeProjectId && !targetWsId) {
        setLoading(false);
        return;
      }

      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoading(true);
      setError(null);

      try {
        if (routeProjectId) {
          const proj = await getProject(routeProjectId, { signal });
          if (!isCurrent()) {
            return;
          }
          setProjectRecord(proj);
          if (proj.workspace_id && proj.workspace_id !== activeWorkspaceId) {
            selectWorkspace(proj.workspace_id);
          }

          const [sumRes, memRes, workRes, reviewRes, overdueRes, activeRes, recentRes] =
            await Promise.all([
              getProjectTaskSummary(routeProjectId, {}, { signal }),
              listProjectMembers(routeProjectId, { limit: 100, offset: 0 }, { signal }),
              getProjectWorkload(routeProjectId, { limit: 8, offset: 0 }, { signal }),
              listProjectTasks(
                routeProjectId,
                { status: 'SUBMITTED', sort_by: 'updated_at', sort_order: 'desc', limit: 5, offset: 0 },
                { signal },
              ),
              listProjectOverdueTasks(routeProjectId, { limit: 5, offset: 0 }, { signal }),
              listProjectTasks(
                routeProjectId,
                { active_only: true, sort_by: 'updated_at', sort_order: 'desc', limit: 100, offset: 0 },
                { signal },
              ),
              listProjectTasks(
                routeProjectId,
                { sort_by: 'updated_at', sort_order: 'desc', limit: 6, offset: 0 },
                { signal },
              ),
            ]);
          if (!isCurrent()) {
            return;
          }
          const memItems = memRes.items || [];
          setMemberStats({
            total: memRes.meta?.total ?? memItems.length,
            active: memItems.filter((m) => isEligibleActiveMember(m)).length,
          });
          setSummary(sumRes);
          setWorkloadItems(workRes.items || []);
          setWorkloadScope(workRes.scope || 'project');
          setAwaitingReview(reviewRes.items || []);
          setOverdueTasks(overdueRes.items || []);
          setUnassignedTasks((activeRes.items || []).filter((t) => !t.assignee_id));
          setRecentTasks(recentRes.items || []);
          setProjects([proj]);
          setProjectSummaries([{ project: proj, summary: sumRes }]);
        } else {
          setProjectRecord(null);
          const [projListRes, memRes, sumRes, workRes, reviewRes, overdueRes, activeRes, recentRes] =
            await Promise.all([
              listWorkspaceProjects(targetWsId, { limit: 8, offset: 0 }, { signal }),
              listWorkspaceMembers(targetWsId, { limit: 100, offset: 0 }, { signal }),
              getWorkspaceTaskSummary(targetWsId, {}, { signal }),
              getWorkspaceWorkload(targetWsId, { limit: 8, offset: 0 }, { signal }),
              listWorkspaceTasks(
                targetWsId,
                { status: 'SUBMITTED', sort_by: 'updated_at', sort_order: 'desc', limit: 5, offset: 0 },
                { signal },
              ),
              listWorkspaceOverdueTasks(targetWsId, { limit: 5, offset: 0 }, { signal }),
              listWorkspaceTasks(
                targetWsId,
                { active_only: true, sort_by: 'updated_at', sort_order: 'desc', limit: 100, offset: 0 },
                { signal },
              ),
              listWorkspaceTasks(
                targetWsId,
                { sort_by: 'updated_at', sort_order: 'desc', limit: 6, offset: 0 },
                { signal },
              ),
            ]);
          if (!isCurrent()) {
            return;
          }
          const wsProjects = projListRes.items || [];
          const memItems = memRes.items || [];
          setMemberStats({
            total: memRes.meta?.total ?? memItems.length,
            active: memItems.filter((m) => isEligibleActiveMember(m)).length,
          });
          setProjects(wsProjects);
          setSummary(sumRes);
          setWorkloadItems(workRes.items || []);
          setWorkloadScope(workRes.scope || 'workspace');
          setAwaitingReview(reviewRes.items || []);
          setOverdueTasks(overdueRes.items || []);
          setUnassignedTasks((activeRes.items || []).filter((t) => !t.assignee_id));
          setRecentTasks(recentRes.items || []);

          if (wsProjects.length > 0) {
            const perProject = await Promise.allSettled(
              wsProjects.slice(0, 6).map(async (p) => {
                const pSum = await getProjectTaskSummary(p.id, {}, { signal });
                return { project: p, summary: pSum };
              }),
            );
            if (isCurrent()) {
              setProjectSummaries(
                perProject
                  .filter((r) => r.status === 'fulfilled')
                  .map((r) => r.value),
              );
            }
          } else {
            setProjectSummaries([]);
          }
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
    [activeWorkspaceId, begin, routeProjectId, selectWorkspace],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadOverview({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadOverview, workspaceEpoch]);

  const baseTasksPath = routeProjectId ? `/projects/${routeProjectId}/tasks` : '/tasks/all';
  const workloadPath = routeProjectId ? `/projects/${routeProjectId}/tasks/workload` : '/tasks/workload';
  const reviewPath = routeProjectId ? `/projects/${routeProjectId}/tasks/review` : '/tasks/review';

  const s = summary || {
    total_tasks: loading ? '—' : 0,
    unassigned_tasks: loading ? '—' : 0,
    pending_tasks: 0,
    in_progress_tasks: loading ? '—' : 0,
    submitted_tasks: loading ? '—' : 0,
    approved_tasks: loading ? '—' : 0,
    rejected_tasks: 0,
    overdue_tasks: loading ? '—' : 0,
    due_soon_tasks: 0,
    completion_percentage: 0,
  };

  return (
    <div>
      <Breadcrumbs
        items={
          routeProjectId
            ? [
                { label: 'Projects', to: '/projects' },
                { label: projectRecord?.name || 'Project', to: `/projects/${routeProjectId}` },
                { label: 'Team Overview' },
              ]
            : [{ label: 'Team & Tasks Overview' }]
        }
      />

      <PageHeader
        title={routeProjectId ? `${projectRecord?.name || 'Project'} — Team Overview` : 'Team & Task Overview'}
        subtitle={
          routeProjectId
            ? 'Project team metrics, employee workloads, review queue, and overdue follow-ups.'
            : `Admin control hub for ${activeWorkspace?.name || 'active workspace'}.`
        }
        badges={
          <>
            <StatusBadge
              status={routeProjectId ? 'analytics' : 'active'}
              label={routeProjectId ? projectRecord?.name || 'Project Scope' : activeWorkspace?.name || 'Workspace'}
            />
          </>
        }
        actions={
          <>
            <Link to="/team/employees" className="btn btn-outline-secondary btn-sm">
              View Employees
            </Link>
            <Link to={baseTasksPath} className="btn btn-outline-secondary btn-sm">
              All Tasks &amp; Board
            </Link>
            <Link to="/tasks/my" className="btn btn-outline-secondary btn-sm">
              My Tasks
            </Link>
            <Link to={reviewPath} className="btn btn-outline-primary btn-sm">
              Open Review Queue ({summary?.submitted_tasks ?? 0})
            </Link>
            {unassignedTasks.length > 0 && (
              <button
                type="button"
                className="btn btn-outline-primary btn-sm"
                onClick={() => setAssignModalTask(unassignedTasks[0])}
              >
                Assign Unassigned Task
              </button>
            )}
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
          <p className="text-secondary small mb-3">
            Select or create a workspace to view team employees, workloads, and review queues.
          </p>
          <Link to="/workspaces" className="btn btn-teal btn-sm">
            Go to Workspaces
          </Link>
        </div>
      ) : (
        <>
          <ErrorAlert error={error} onRetry={() => loadOverview()} />

          <div className="row g-3 mb-4" aria-label="Team overview summary metrics">
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Total Employees"
                value={loading ? '—' : memberStats.total}
                subtitle="Directory membership records"
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Active Employees"
                value={loading ? '—' : memberStats.active}
                badge={<StatusBadge status="active" label="Active" />}
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Total Tasks"
                value={s.total_tasks}
                subtitle={`${s.pending_tasks ?? 0} pending · ${s.rejected_tasks ?? 0} rejected`}
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Unassigned Tasks"
                value={s.unassigned_tasks}
                badge={
                  <StatusBadge
                    status={Number(s.unassigned_tasks) > 0 ? 'warning' : 'neutral'}
                    label="Needs Owner"
                  />
                }
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="In Progress Tasks"
                value={s.in_progress_tasks}
                badge={<StatusBadge status="in_progress" label="Active" />}
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Overdue Tasks"
                value={s.overdue_tasks}
                subtitle={`${s.due_soon_tasks ?? 0} due soon`}
                badge={<StatusBadge status="error" label="Past Due" />}
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Awaiting Review"
                value={s.submitted_tasks}
                badge={<StatusBadge status="submitted" label="Submitted" />}
              />
            </div>
            <div className="col-12 col-sm-6 col-lg-3">
              <StatCard
                label="Approved Tasks"
                value={s.approved_tasks}
                subtitle={`${Number(s.completion_percentage ?? 0).toFixed(1)}% complete`}
                badge={<StatusBadge status="approved" label="Done" />}
              />
            </div>
          </div>

          <div className="row g-3 mb-4">
            <div className="col-12">
              <section className="surface-card p-3 h-100" aria-label="Employee workload overview">
                <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                  <div>
                    <h2 className="h6 fw-bold mb-0">Employee Workload Overview</h2>
                    <p className="text-secondary small mb-0">
                      Aggregated directly by backend workload endpoints ({workloadScope.replace(/_/g, ' ')}).
                    </p>
                  </div>
                  <div className="d-flex gap-2">
                    <Link to="/team/employees" className="btn btn-outline-secondary btn-sm">
                      Directory
                    </Link>
                    <Link to={workloadPath} className="btn btn-outline-secondary btn-sm">
                      Full Chart
                    </Link>
                  </div>
                </div>

                {loading && workloadItems.length === 0 ? (
                  <div className="skeleton-line" style={{ width: '80%' }} />
                ) : workloadItems.length === 0 ? (
                  <p className="text-secondary small mb-0">No active members found in this scope.</p>
                ) : (
                  <div className="table-scroll-container">
                    <table className="table table-sm align-middle mb-0 small">
                      <caption className="visually-hidden">
                        Employee workload overview table
                      </caption>
                      <thead className="table-light">
                        <tr>
                          <th scope="col">Employee</th>
                          <th scope="col">Role</th>
                          <th scope="col" className="text-end">Active</th>
                          <th scope="col" className="text-end">Pending</th>
                          <th scope="col" className="text-end">In Progress</th>
                          <th scope="col" className="text-end">Overdue</th>
                          <th scope="col" className="text-end">Completion</th>
                          <th scope="col" className="text-end">Links</th>
                        </tr>
                      </thead>
                      <tbody>
                        {workloadItems.map((m) => (
                          <tr key={m.user_id}>
                            <td>
                              <Link
                                to={`/team/employees/${m.user_id}`}
                                className="fw-semibold text-decoration-none"
                              >
                                {m.full_name}
                              </Link>
                              <div className="text-muted" style={{ fontSize: '0.75rem' }}>
                                {m.email}
                              </div>
                            </td>
                            <td>
                              <StatusBadge
                                status={m.project_role || m.workspace_role}
                                label={(m.project_role || m.workspace_role).toUpperCase()}
                              />
                            </td>
                            <td className="text-end">{m.active_tasks}</td>
                            <td className="text-end">{m.pending_tasks}</td>
                            <td className="text-end">{m.in_progress_tasks}</td>
                            <td className="text-end">
                              {m.overdue_tasks > 0 ? (
                                <span className="text-danger fw-semibold">{m.overdue_tasks}</span>
                              ) : (
                                0
                              )}
                            </td>
                            <td className="text-end fw-medium">
                              {Number(m.completion_percentage ?? 0).toFixed(0)}%
                            </td>
                            <td className="text-end">
                              <div className="d-inline-flex gap-1">
                                <Link
                                  to={`/team/employees/${m.user_id}`}
                                  className="btn btn-outline-secondary btn-sm"
                                >
                                  Profile
                                </Link>
                                <Link
                                  to={`${baseTasksPath}?assignee_id=${m.user_id}`}
                                  className="btn btn-outline-primary btn-sm"
                                >
                                  Tasks
                                </Link>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>

            <div className="col-12 col-md-6 col-xl-4">
              <section className="surface-card p-3 h-100" aria-label="Unassigned tasks queue">
                <div className="d-flex justify-content-between align-items-center mb-3">
                  <h2 className="h6 fw-bold mb-0">Unassigned Tasks ({unassignedTasks.length})</h2>
                  <button
                    type="button"
                    className="btn btn-outline-primary btn-sm"
                    disabled={!effectiveWorkspaceId}
                    onClick={() => setCreateOpen(true)}
                  >
                    + Create Task
                  </button>
                </div>
                {unassignedTasks.length === 0 ? (
                  <p className="text-secondary small mb-0">
                    All active tasks currently have an assignee. Use Create Task to add or delegate new work.
                  </p>
                ) : (
                  <div className="d-flex flex-column gap-2">
                    {unassignedTasks.slice(0, 5).map((task) => (
                      <div
                        key={task.id}
                        className="border rounded p-2 d-flex justify-content-between align-items-center gap-2 bg-white"
                      >
                        <div className="min-w-0">
                          <Link
                            to={`/tasks/${task.id}`}
                            className="fw-semibold small text-decoration-none text-dark d-block text-truncate"
                          >
                            {task.title}
                          </Link>
                          <div className="text-secondary" style={{ fontSize: '0.75rem' }}>
                            {task.project_id ? projectNameById[task.project_id] || 'Project' : 'Workspace'} ·{' '}
                            {task.priority}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-teal btn-sm"
                          onClick={() => setAssignModalTask(task)}
                        >
                          Assign
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            <div className="col-12 col-md-6 col-xl-4">
              <section className="surface-card p-3 h-100" aria-label="Submissions awaiting review">
                <div className="d-flex justify-content-between align-items-center mb-3">
                  <h2 className="h6 fw-bold mb-0">Awaiting Review</h2>
                  <Link to={reviewPath} className="btn btn-outline-primary btn-sm">
                    Open Review Queue
                  </Link>
                </div>
                {awaitingReview.length === 0 ? (
                  <p className="text-secondary small mb-0">No submissions waiting for review.</p>
                ) : (
                  <div className="list-group list-group-flush">
                    {awaitingReview.map((task) => (
                      <Link
                        key={task.id}
                        to={`/tasks/${task.id}`}
                        className="list-group-item list-group-item-action px-0 py-2"
                      >
                        <div className="d-flex justify-content-between align-items-start gap-2">
                          <div className="min-w-0">
                            <div className="fw-semibold small text-truncate">{task.title}</div>
                            <div className="text-secondary" style={{ fontSize: '0.78rem' }}>
                              By {task.submitter?.full_name || task.assignee?.full_name || 'Assignee'}
                            </div>
                          </div>
                          <StatusBadge status={task.priority} label={task.priority} />
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {!routeProjectId && (
              <div className="col-12 col-md-6 col-xl-4">
                <section className="surface-card p-3 h-100" aria-label="Project-wise task summary">
                  <h2 className="h6 fw-bold mb-3">Project-Wise Summary</h2>
                  {projectSummaries.length === 0 ? (
                    <p className="text-secondary small mb-0">No accessible project summaries.</p>
                  ) : (
                    <div className="d-flex flex-column gap-2">
                      {projectSummaries.map(({ project, summary: pSum }) => (
                        <Link
                          key={project.id}
                          to={`/projects/${project.id}/tasks/overview`}
                          className="border rounded p-2 text-decoration-none text-dark bg-white"
                        >
                          <div className="d-flex justify-content-between align-items-center mb-1">
                            <span className="fw-semibold small">{project.name}</span>
                            <span className="badge text-bg-light border">
                              {pSum.total_tasks} tasks
                            </span>
                          </div>
                          <div className="d-flex gap-2 text-secondary" style={{ fontSize: '0.75rem' }}>
                            <span>Active: {pSum.active_tasks}</span>
                            <span className={pSum.overdue_tasks > 0 ? 'text-danger fw-semibold' : ''}>
                              Overdue: {pSum.overdue_tasks}
                            </span>
                            <span className="ms-auto">{Number(pSum.completion_percentage).toFixed(0)}%</span>
                          </div>
                        </Link>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            <div className="col-12 col-md-6 col-xl-4">
              <section className="surface-card p-3 h-100" aria-label="Overdue tasks">
                <div className="d-flex justify-content-between align-items-center mb-3">
                  <h2 className="h6 fw-bold mb-0">Overdue Tasks</h2>
                  <Link
                    to={`${baseTasksPath}?overdue_only=true`}
                    className="small text-decoration-none"
                  >
                    Filter Overdue
                  </Link>
                </div>
                {overdueTasks.length === 0 ? (
                  <p className="text-secondary small mb-0">No overdue active tasks in this scope.</p>
                ) : (
                  <div className="list-group list-group-flush">
                    {overdueTasks.map((task) => (
                      <Link
                        key={task.id}
                        to={`/tasks/${task.id}`}
                        className="list-group-item list-group-item-action px-0 py-2"
                      >
                        <div className="d-flex justify-content-between align-items-start gap-2">
                          <div className="min-w-0">
                            <div className="fw-semibold small text-truncate">{task.title}</div>
                            <div className="text-danger" style={{ fontSize: '0.78rem' }}>
                              Due {formatDateTime(task.due_at)} ·{' '}
                              {task.assignee?.full_name || 'Unassigned'}
                            </div>
                          </div>
                          <StatusBadge status={task.status} label={formatTaskStatusLabel(task.status)} />
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            </div>

            <div className="col-12 col-md-6 col-xl-4">
              <section className="surface-card p-3 h-100" aria-label="Recent task updates">
                <div className="d-flex justify-content-between align-items-center mb-3">
                  <h2 className="h6 fw-bold mb-0">Recent Task Activity</h2>
                  <Link to={baseTasksPath} className="small text-decoration-none">
                    All Tasks
                  </Link>
                </div>
                {recentTasks.length === 0 ? (
                  <p className="text-secondary small mb-0">No tasks created yet.</p>
                ) : (
                  <div className="list-group list-group-flush">
                    {recentTasks.map((task) => (
                      <Link
                        key={task.id}
                        to={`/tasks/${task.id}`}
                        className="list-group-item list-group-item-action px-0 py-2"
                      >
                        <div className="d-flex justify-content-between align-items-start gap-2">
                          <div className="min-w-0">
                            <div className="fw-semibold small text-truncate">{task.title}</div>
                            <div className="text-secondary" style={{ fontSize: '0.78rem' }}>
                              {task.progress_percent}% · {formatDateTime(task.updated_at)}
                            </div>
                          </div>
                          <StatusBadge status={task.status} label={formatTaskStatusLabel(task.status)} />
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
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
          loadOverview();
        }}
      />

      <TaskAssignModal
        open={Boolean(assignModalTask)}
        task={assignModalTask}
        onClose={() => setAssignModalTask(null)}
        onAssigned={() => loadOverview()}
      />
    </div>
  );
}
