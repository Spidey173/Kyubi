import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { listWorkspaceTasks, submitTask, updateTaskStatus } from '../../api/tasksApi';
import { EmptyState } from '../../components/EmptyState';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { StatusBadge } from '../../components/StatusBadge';
import { UtilityHeader } from '../../components/UtilityHeader';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { formatDateTime } from '../../utils/formatters';
import { runOptimisticUpdate } from '../../utils/optimistic';

export function MyTasksHubPage() {
  const { user, isViewer, isAdmin } = useAuth();
  const { activeWorkspaceId, activeProjectId } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const currentUserId = user?.id || user?.user_id || '';

  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('TODO');
  const [busyId, setBusyId] = useState(null);

  const loadMyTasks = useCallback(
    async ({ signal } = {}) => {
      if (!activeWorkspaceId || !currentUserId) {
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await listWorkspaceTasks(
          activeWorkspaceId,
          { assignee_id: currentUserId, limit: 100, offset: 0 },
          { signal },
        );
        setTasks(res.items || []);
      } catch (err) {
        if (!isCanceledError(err)) {
          setError(err);
        }
      } finally {
        setLoading(false);
      }
    },
    [activeWorkspaceId, currentUserId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadMyTasks({ signal: controller.signal });
    return () => controller.abort();
  }, [loadMyTasks]);

  const handleStart = async (task) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) =>
              item.id === task.id
                ? { ...item, status: 'IN_PROGRESS', progress_percent: 25 }
                : item,
            ),
          );
          return prev;
        },
        commit: () => updateTaskStatus(task.id, { status: 'IN_PROGRESS', progress_percent: 25 }),
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Task Started', `You started "${task.title}".`);
        },
        onError: (err) => notifyError('Could Not Start Task', err.message),
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmitDone = async (task) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) =>
              item.id === task.id
                ? { ...item, status: 'SUBMITTED', progress_percent: 100 }
                : item,
            ),
          );
          return prev;
        },
        commit: async () => {
          if (task.status === 'PENDING' || task.status === 'REJECTED') {
            await updateTaskStatus(task.id, { status: 'IN_PROGRESS', progress_percent: 50 });
          }
          return submitTask(task.id, {
            submission_note: 'Completed by assignee',
            progress_percent: 100,
          });
        },
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Submitted to Admin', `"${task.title}" was submitted for review.`);
        },
        onError: (err) => notifyError('Submit Failed', err.message),
      });
    } finally {
      setBusyId(null);
    }
  };

  const todoTasks = useMemo(
    () => tasks.filter((t) => ['PENDING', 'IN_PROGRESS', 'REJECTED'].includes(t.status)),
    [tasks],
  );
  const submittedTasks = useMemo(() => tasks.filter((t) => t.status === 'SUBMITTED'), [tasks]);
  const completedTasks = useMemo(() => tasks.filter((t) => t.status === 'APPROVED'), [tasks]);

  const visibleTasks = useMemo(() => {
    if (filter === 'TODO') return todoTasks;
    if (filter === 'SUBMITTED') return submittedTasks;
    if (filter === 'DONE') return completedTasks;
    return tasks.filter((t) => t.status !== 'CANCELLED');
  }, [filter, tasks, todoTasks, submittedTasks, completedTasks]);

  return (
    <div className="container-fluid px-0">
      <UtilityHeader
        eyebrow={isViewer ? '03 / Governed Review Queue' : '03 / Workflow State Machine'}
        title={isViewer ? 'Tasks Assigned To You' : 'My Tasks & Assigned CSVs'}
        subtitle={
          isViewer
            ? 'Review tasks dispatched via FastAPI and open RBAC-scoped DuckDB views.'
            : 'Open assigned CSVs in the Python cleaning pipeline, verify Parquet outputs, and submit for approval.'
        }
        actions={
          <>
            <Link
              to={activeProjectId ? `/projects/${activeProjectId}/dashboards` : '/dashboards'}
              className="btn btn-outline-secondary btn-sm"
            >
              Dashboards
            </Link>
            {isAdmin && (
              <Link to="/tasks" className="btn btn-outline-secondary btn-sm">
                Admin Task Center
              </Link>
            )}
            {!isViewer && (
              <Link
                to={activeProjectId ? `/projects/${activeProjectId}/datasets` : '/datasets'}
                className="btn btn-teal btn-sm"
              >
                CSV Datasets
              </Link>
            )}
          </>
        }
        metrics={[
          { label: 'To Do', value: String(todoTasks.length), hint: 'Actionable' },
          { label: 'In Review', value: String(submittedTasks.length), hint: 'Pending' },
          { label: 'Approved', value: String(completedTasks.length), hint: 'Verified' },
          { label: 'Total Assigned', value: String(tasks.filter((t) => t.status !== 'CANCELLED').length) },
        ]}
      />

      <ErrorAlert error={error} onRetry={() => loadMyTasks()} />

      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <div className="nav-tabs-clean" role="tablist">
          {[
            { id: 'TODO', label: `To Do (${todoTasks.length})` },
            { id: 'SUBMITTED', label: `Submitted (${submittedTasks.length})` },
            { id: 'DONE', label: `Approved (${completedTasks.length})` },
            { id: 'ALL', label: 'All' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={filter === tab.id}
              className={`tab-pill-btn tabular-nums ${filter === tab.id ? 'active' : ''}`}
              onClick={() => setFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="btn btn-outline-secondary btn-sm"
          disabled={loading}
          onClick={() => loadMyTasks()}
        >
          Refresh
        </button>
      </div>

      {loading && tasks.length === 0 ? (
        <div className="surface-card p-4">
          <LoadingSpinner label="Loading your assigned tasks..." />
        </div>
      ) : visibleTasks.length === 0 ? (
        <EmptyState
          title={filter === 'TODO' ? 'You are all caught up' : 'No tasks in this view'}
          description={
            filter === 'TODO'
              ? 'When your Admin assigns new CSV datasets or dashboard tasks to you, they will appear here.'
              : 'Switch tabs above to inspect other tasks.'
          }
          action={
            <Link
              to={activeProjectId ? `/projects/${activeProjectId}/dashboards` : '/dashboards'}
              className="btn btn-teal btn-sm"
            >
              Explore Dashboards
            </Link>
          }
        />
      ) : (
        <div className="row g-3">
          {visibleTasks.map((t) => (
            <div key={t.id} className="col-md-6 col-xl-4">
              <article className="project-card">
                <div className="d-flex justify-content-between align-items-start gap-2 mb-2">
                  <div className="d-flex flex-wrap gap-1">
                    <StatusBadge status={t.status} label={t.status} />
                    <StatusBadge status={t.priority} label={t.priority} />
                  </div>
                  {t.due_at && (
                    <span className="text-muted font-mono-sm" style={{ fontSize: '0.72rem' }}>
                      Due {formatDateTime(t.due_at)}
                    </span>
                  )}
                </div>

                <h2 className="h6 fw-bold mb-1" style={{ fontFamily: 'var(--font-display)', color: 'var(--text-primary)' }}>
                  {t.title}
                </h2>

                {t.description && (
                  <p className="text-secondary small mb-2">{t.description}</p>
                )}

                {t.status === 'REJECTED' && t.rejection_reason && (
                  <div className="readonly-notice-banner py-2 px-2 small mb-2">
                    <strong>Rework requested:</strong> {t.rejection_reason}
                  </div>
                )}

                <div className="small text-muted mt-auto pt-2 border-top mb-3">
                  Assigned by <strong>{t.creator?.full_name || 'Admin'}</strong>
                </div>

                <div className="d-flex flex-wrap gap-2">
                  {t.resource_type === 'DATASET' && t.resource_id && (
                    <Link
                      to={
                        isViewer
                          ? `/datasets/${t.resource_id}`
                          : `/datasets/${t.resource_id}/cleaning`
                      }
                      className="btn btn-teal btn-sm flex-grow-1"
                    >
                      {isViewer ? 'Open Dataset' : 'Edit & Clean CSV'}
                    </Link>
                  )}

                  {t.resource_type === 'DASHBOARD' && t.resource_id && (
                    <Link
                      to={`/dashboards/${t.resource_id}/view`}
                      className="btn btn-teal btn-sm flex-grow-1"
                    >
                      Open Live Dashboard
                    </Link>
                  )}

                  {(t.status === 'PENDING' || t.status === 'REJECTED') && (
                    <button
                      type="button"
                      className="btn btn-outline-secondary btn-sm"
                      disabled={busyId === t.id}
                      onClick={() => handleStart(t)}
                    >
                      Start
                    </button>
                  )}

                  {['PENDING', 'IN_PROGRESS', 'REJECTED'].includes(t.status) && (
                    <button
                      type="button"
                      className="btn btn-outline-secondary btn-sm"
                      disabled={busyId === t.id}
                      onClick={() => handleSubmitDone(t)}
                    >
                      {busyId === t.id ? 'Saving...' : 'Mark Done'}
                    </button>
                  )}

                  {t.status === 'SUBMITTED' && (
                    <span className="font-mono-sm text-secondary align-self-center">
                      Awaiting approval
                    </span>
                  )}
                </div>
              </article>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
