import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getProject } from '../../api/projectsApi';
import {
  approveTask,
  listProjectTasks,
  listWorkspaceTasks,
  rejectTask,
} from '../../api/tasksApi';
import { listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { TaskActivityTimeline } from '../../components/tasks/TaskActivityTimeline';
import { TaskCommentsSection } from '../../components/tasks/TaskCommentsSection';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useWorkspaceSwitchReset } from '../../hooks/useWorkspaceSwitchReset';
import { formatDateTime } from '../../utils/formatters';
import {
  formatTaskStatusLabel,
  getResourceLinkTarget,
  isOptimisticConflict,
  TASK_PRIORITIES,
} from '../../utils/taskHelpers';

const PAGE_LIMIT = 15;

export function TaskReviewPage() {
  const { projectId: routeProjectId } = useParams();
  const { activeWorkspaceId, activeWorkspace, selectWorkspace, workspaceEpoch } =
    useWorkspaceContext();
  const { notifySuccess, notifyWarning, notifyError } = useToast();

  const [projectRecord, setProjectRecord] = useState(null);
  const [projects, setProjects] = useState([]);
  const [queueMode, setQueueMode] = useState('SUBMITTED');
  const [projectFilter, setProjectFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);

  const [tasks, setTasks] = useState([]);
  const [total, setTotal] = useState(0);
  const [selectedTaskId, setSelectedTaskId] = useState(null);

  const [reviewNote, setReviewNote] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [reviewError, setReviewError] = useState(null);
  const [activityRefresh, setActivityRefresh] = useState(0);

  const { begin } = useLatestRequest();
  const { begin: beginMeta } = useLatestRequest();
  const isWorkspaceResetting = useWorkspaceSwitchReset(routeProjectId ? '' : activeWorkspaceId, () => {
    setProjectFilter('');
    setPriorityFilter('');
    setSearch('');
    setOffset(0);
    setSelectedTaskId(null);
    setTasks([]);
    setReviewNote('');
    setRejectionReason('');
    setReviewError(null);
  });

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    const loadMeta = async () => {
      if (!routeProjectId && !activeWorkspaceId) {
        return;
      }
      const { signal, isCurrent, cleanup } = beginMeta(controller.signal);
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
    loadMeta();
    return () => controller.abort();
  }, [activeWorkspaceId, beginMeta, isWorkspaceResetting, routeProjectId, selectWorkspace, workspaceEpoch]);

  const loadQueue = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!routeProjectId && !activeWorkspaceId) {
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoading(true);
      setError(null);

      const statusParam = queueMode === 'SUBMITTED' ? 'SUBMITTED' : queueMode;
      const queryParams = {
        status: statusParam,
        priority: priorityFilter || undefined,
        search: search.trim() || undefined,
        sort_by: 'updated_at',
        sort_order: 'desc',
        limit: PAGE_LIMIT,
        offset,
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
        const items = res.items || [];
        setTasks(items);
        setTotal(res.meta?.total ?? 0);
        setSelectedTaskId((prev) =>
          prev && items.some((t) => t.id === prev) ? prev : items[0]?.id || null,
        );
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
    [activeWorkspaceId, begin, offset, priorityFilter, projectFilter, queueMode, routeProjectId, search],
  );

  useEffect(() => {
    if (isWorkspaceResetting) {
      return undefined;
    }
    const controller = new AbortController();
    loadQueue({ signal: controller.signal });
    return () => controller.abort();
  }, [isWorkspaceResetting, loadQueue, workspaceEpoch]);

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) || null;

  const handleDecision = async (decision) => {
    if (!selectedTask || submitting) {
      return;
    }
    setReviewError(null);

    if (decision === 'REJECTED') {
      const reasonTrimmed = rejectionReason.trim();
      if (reasonTrimmed.length < 3) {
        setReviewError({
          message: 'Rejection reason must be at least 3 characters before returning work.',
        });
        return;
      }
    }

    setSubmitting(true);
    try {
      if (decision === 'APPROVED') {
        await approveTask(selectedTask.id, {
          review_note: reviewNote.trim() || undefined,
          expected_version: selectedTask.version_number,
        });
        notifySuccess('Submission Approved', `"${selectedTask.title}" is now APPROVED.`);
      } else {
        await rejectTask(selectedTask.id, {
          rejection_reason: rejectionReason.trim(),
          review_note: reviewNote.trim() || undefined,
          expected_version: selectedTask.version_number,
        });
        notifySuccess('Submission Rejected', `"${selectedTask.title}" returned for rework.`);
      }
      setReviewNote('');
      setRejectionReason('');
      setActivityRefresh((n) => n + 1);
      await loadQueue();
    } catch (err) {
      if (isOptimisticConflict(err)) {
        notifyWarning(
          'Concurrent Modification',
          'Submission state changed on the server. Queue refreshed.',
        );
        await loadQueue();
      } else {
        setReviewError(err);
        notifyError('Review Action Failed', err.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const resourceTarget = selectedTask ? getResourceLinkTarget(selectedTask) : null;

  return (
    <div>
      <Breadcrumbs
        items={
          routeProjectId
            ? [
                { label: 'Projects', to: '/projects' },
                { label: projectRecord?.name || 'Project', to: `/projects/${routeProjectId}` },
                { label: 'Review Queue' },
              ]
            : [
                { label: 'Team Overview', to: '/tasks' },
                { label: 'Task Review Queue' },
              ]
        }
      />

      <PageHeader
        title="Task Review & Approval Queue"
        subtitle={
          routeProjectId
            ? `Review submitted work in ${projectRecord?.name || 'project'}.`
            : `Review submitted tasks and audit reviewer history in ${activeWorkspace?.name || 'workspace'}.`
        }
        actions={
          <div className="btn-group btn-group-sm" role="group" aria-label="Review queue filter">
            <button
              type="button"
              className={`btn ${queueMode === 'SUBMITTED' ? 'btn-primary' : 'btn-outline-secondary'}`}
              onClick={() => {
                setQueueMode('SUBMITTED');
                setOffset(0);
              }}
            >
              Awaiting Review
            </button>
            <button
              type="button"
              className={`btn ${queueMode === 'APPROVED' ? 'btn-primary' : 'btn-outline-secondary'}`}
              onClick={() => {
                setQueueMode('APPROVED');
                setOffset(0);
              }}
            >
              Approved History
            </button>
            <button
              type="button"
              className={`btn ${queueMode === 'REJECTED' ? 'btn-primary' : 'btn-outline-secondary'}`}
              onClick={() => {
                setQueueMode('REJECTED');
                setOffset(0);
              }}
            >
              Rejected History
            </button>
          </div>
        }
      />

      <SearchFilterBar
        search={search}
        onSearchChange={(val) => {
          setSearch(val);
          setOffset(0);
        }}
        searchPlaceholder="Search submitted tasks..."
        filters={[
          ...(!routeProjectId
            ? [
                {
                  id: 'review-project-filter',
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
              ]
            : []),
          {
            id: 'review-priority-filter',
            label: 'Priority',
            value: priorityFilter,
            onChange: (val) => {
              setPriorityFilter(val);
              setOffset(0);
            },
            options: [{ value: '', label: 'All Priorities' }, ...TASK_PRIORITIES],
          },
        ]}
        onReset={() => {
          setSearch('');
          setProjectFilter('');
          setPriorityFilter('');
          setOffset(0);
        }}
      />

      <ErrorAlert error={error} onRetry={() => loadQueue()} />

      {loading && tasks.length === 0 ? (
        <div className="surface-card p-4 text-center">
          <LoadingSpinner label="Loading review queue..." />
        </div>
      ) : tasks.length === 0 ? (
        <div className="surface-card p-4 text-center">
          <h2 className="h6 fw-semibold mb-1">
            No {formatTaskStatusLabel(queueMode).toLowerCase()} tasks
          </h2>
          <p className="text-secondary small mb-3">
            Tasks submitted by assignees will appear here for approval or rejection.
          </p>
          {search || projectFilter || priorityFilter ? (
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              onClick={() => {
                setSearch('');
                setProjectFilter('');
                setPriorityFilter('');
                setOffset(0);
              }}
            >
              Reset Filters
            </button>
          ) : (
            <Link
              to={routeProjectId ? `/projects/${routeProjectId}/tasks` : '/tasks/all'}
              className="btn btn-outline-primary btn-sm"
            >
              View All Tasks
            </Link>
          )}
        </div>
      ) : (
        <div className="row g-3">
          <div className="col-12 col-lg-5">
            <div className="surface-card p-2">
              <div className="list-group list-group-flush">
                {tasks.map((task) => {
                  const active = task.id === selectedTask?.id;
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className={`list-group-item list-group-item-action text-start ${
                        active ? 'active' : ''
                      }`}
                      onClick={() => {
                        setSelectedTaskId(task.id);
                        setReviewError(null);
                      }}
                    >
                      <div className="d-flex justify-content-between align-items-start gap-2">
                        <div className="fw-semibold small">{task.title}</div>
                        <StatusBadge status={task.priority} label={task.priority} />
                      </div>
                      <div className={`small mt-1 ${active ? 'text-white' : 'text-secondary'}`}>
                        Submitted by {task.submitter?.full_name || task.assignee?.full_name || 'Assignee'} ·{' '}
                        {task.progress_percent}%
                      </div>
                    </button>
                  );
                })}
              </div>
              <PaginationControls
                total={total}
                limit={PAGE_LIMIT}
                offset={offset}
                onPageChange={setOffset}
              />
            </div>
          </div>

          <div className="col-12 col-lg-7">
            {selectedTask && (
              <div className="d-flex flex-column gap-3">
                <section className="surface-card p-3" aria-label="Submission inspection details">
                  <div className="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-2">
                    <div>
                      <h2 className="h5 fw-bold mb-1">{selectedTask.title}</h2>
                      <div className="small text-secondary">
                        Submitted {formatDateTime(selectedTask.submitted_at || selectedTask.updated_at)} ·
                        Version {selectedTask.version_number}
                      </div>
                    </div>
                    <div className="d-flex gap-1">
                      <StatusBadge
                        status={selectedTask.status}
                        label={formatTaskStatusLabel(selectedTask.status)}
                      />
                      <Link to={`/tasks/${selectedTask.id}`} className="btn btn-outline-secondary btn-sm">
                        Full Page
                      </Link>
                    </div>
                  </div>

                  <p className="small text-secondary mb-2">
                    {selectedTask.description || 'No description provided.'}
                  </p>

                  {selectedTask.submission_note && (
                    <div className="border rounded p-2 bg-light small mb-2">
                      <strong>Submission Note:</strong> {selectedTask.submission_note}
                    </div>
                  )}

                  {selectedTask.rejection_reason && (
                    <div className="alert alert-danger py-2 px-3 small mb-2">
                      <strong>Rejection Reason:</strong> {selectedTask.rejection_reason}
                    </div>
                  )}

                  {selectedTask.reviewed_at && (
                    <div className="small text-secondary mb-2">
                      Reviewed by {selectedTask.reviewer?.full_name || selectedTask.reviewer_id} on{' '}
                      {formatDateTime(selectedTask.reviewed_at)}
                      {selectedTask.review_note ? ` — "${selectedTask.review_note}"` : ''}
                    </div>
                  )}

                  {selectedTask.resource_type && selectedTask.resource_id && (
                    <div className="small mb-2">
                      <strong>Linked Resource:</strong> {selectedTask.resource_type}{' '}
                      {resourceTarget && (
                        <Link to={resourceTarget} className="ms-2">
                          Open Resource
                        </Link>
                      )}
                    </div>
                  )}

                  <ErrorAlert error={reviewError} />

                  {selectedTask.status === 'SUBMITTED' && (
                    <div className="border-top pt-3 mt-2 d-flex flex-column gap-2">
                      <div>
                        <label htmlFor="queue-review-note" className="form-label small fw-semibold mb-1">
                          Review Note (optional)
                        </label>
                        <input
                          id="queue-review-note"
                          type="text"
                          className="form-control form-control-sm"
                          value={reviewNote}
                          onChange={(e) => setReviewNote(e.target.value)}
                          placeholder="Optional verification notes..."
                        />
                      </div>
                      <div>
                        <label htmlFor="queue-reject-reason" className="form-label small fw-semibold mb-1">
                          Rejection Reason (required to reject)
                        </label>
                        <textarea
                          id="queue-reject-reason"
                          rows={2}
                          aria-invalid={Boolean(reviewError && rejectionReason.trim().length < 3)}
                          className="form-control form-control-sm"
                          value={rejectionReason}
                          onChange={(e) => setRejectionReason(e.target.value)}
                          placeholder="Describe required corrections..."
                        />
                      </div>
                      <div className="d-flex justify-content-end gap-2">
                        <button
                          type="button"
                          className="btn btn-outline-danger btn-sm"
                          disabled={submitting}
                          onClick={() => handleDecision('REJECTED')}
                        >
                          Reject with Reason
                        </button>
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          disabled={submitting}
                          onClick={() => handleDecision('APPROVED')}
                        >
                          Approve Work
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                <TaskCommentsSection
                  taskId={selectedTask.id}
                  taskIsActive={selectedTask.is_active}
                  onProgressCommentApplied={() => {
                    setActivityRefresh((n) => n + 1);
                    loadQueue();
                  }}
                />

                <TaskActivityTimeline
                  taskId={selectedTask.id}
                  refreshTrigger={activityRefresh}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
