import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { listProjectDashboards } from '../../api/dashboardsApi';
import { listProjectDatasets } from '../../api/datasetsApi';
import { sendAdminNotification } from '../../api/notificationsApi';
import {
  approveTask,
  assignTask,
  cancelTask,
  createProjectTask,
  listWorkspaceTasks,
  rejectTask,
} from '../../api/tasksApi';
import { listWorkspaceMembers, listWorkspaceProjects } from '../../api/workspacesApi';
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

const ACTION_PRESETS = [
  'Clean & verify CSV',
  'Review CSV dataset',
  'Build dashboard from CSV',
  'Audit data quality',
];

function classifyCsvScope(name = '') {
  const lower = name.toLowerCase();
  if (/\b(bad|dirty|raw|corrupt|invalid|error|broken)\b/.test(lower)) {
    return { label: 'QA Flag · Cleaning', warn: true };
  }
  return { label: 'Schema · Active', warn: false };
}

export function AdminTasksHubPage() {
  const { projectId: routeProjectId } = useParams();
  const { isAdmin } = useAuth();
  const { activeWorkspaceId, activeProjectId, selectProject } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [projects, setProjects] = useState([]);
  const [selectedProjectId, setSelectedProjectId] = useState(routeProjectId || activeProjectId || '');
  const [members, setMembers] = useState([]);
  const [datasets, setDatasets] = useState([]);
  const [dashboards, setDashboards] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingResources, setLoadingResources] = useState(false);
  const [error, setError] = useState(null);

  const [assignTab, setAssignTab] = useState('csv');
  const [csvSearch, setCsvSearch] = useState('');
  const [selectedDatasetIds, setSelectedDatasetIds] = useState([]);
  const [assigneeId, setAssigneeId] = useState('');
  const [actionLabel, setActionLabel] = useState(ACTION_PRESETS[0]);
  const [priority, setPriority] = useState('MEDIUM');
  const [dueLocal, setDueLocal] = useState('');
  const [note, setNote] = useState('');
  const [assigning, setAssigning] = useState(false);

  const [generalTitle, setGeneralTitle] = useState('');
  const [selectedDashboardId, setSelectedDashboardId] = useState('');

  const [notifyRecipientIds, setNotifyRecipientIds] = useState([]);
  const [notifyTitle, setNotifyTitle] = useState('');
  const [notifyMessage, setNotifyMessage] = useState('');
  const [sendingNotify, setSendingNotify] = useState(false);

  const [taskSearch, setTaskSearch] = useState('');
  const [taskAssigneeFilter, setTaskAssigneeFilter] = useState('');
  const [taskStatusFilter, setTaskStatusFilter] = useState('ACTIVE');
  const [busyTaskId, setBusyTaskId] = useState(null);

  useEffect(() => {
    if (routeProjectId) {
      setSelectedProjectId(routeProjectId);
      selectProject(routeProjectId);
    }
  }, [routeProjectId, selectProject]);

  const loadWorkspaceData = useCallback(
    async ({ signal } = {}) => {
      if (!activeWorkspaceId) {
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [projRes, memRes, taskRes] = await Promise.all([
          listWorkspaceProjects(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
          listWorkspaceMembers(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
          listWorkspaceTasks(activeWorkspaceId, { limit: 100, offset: 0 }, { signal }),
        ]);
        const projItems = projRes.items || [];
        setProjects(projItems);
        setMembers(memRes.items || []);
        setTasks(taskRes.items || []);
        setSelectedProjectId((prev) => {
          if (prev && projItems.some((p) => p.id === prev)) return prev;
          if (routeProjectId && projItems.some((p) => p.id === routeProjectId)) return routeProjectId;
          if (activeProjectId && projItems.some((p) => p.id === activeProjectId)) return activeProjectId;
          return projItems[0]?.id || '';
        });
      } catch (err) {
        if (!isCanceledError(err)) {
          setError(err);
        }
      } finally {
        setLoading(false);
      }
    },
    [activeWorkspaceId, activeProjectId, routeProjectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadWorkspaceData({ signal: controller.signal });
    return () => controller.abort();
  }, [loadWorkspaceData]);

  const loadProjectResources = useCallback(async () => {
    if (!selectedProjectId) {
      setDatasets([]);
      setDashboards([]);
      return;
    }
    setLoadingResources(true);
    try {
      const [dsRes, dashRes] = await Promise.all([
        listProjectDatasets(selectedProjectId, { status: 'active', limit: 100, offset: 0 }),
        listProjectDashboards(selectedProjectId, { limit: 100, offset: 0 }),
      ]);
      setDatasets(dsRes.items || []);
      setDashboards(dashRes.items || []);
      setSelectedDatasetIds([]);
    } catch {
      setDatasets([]);
      setDashboards([]);
    } finally {
      setLoadingResources(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    loadProjectResources();
  }, [loadProjectResources]);

  const filteredDatasets = useMemo(() => {
    const q = csvSearch.trim().toLowerCase();
    if (!q) return datasets;
    return datasets.filter((ds) => ds.name.toLowerCase().includes(q));
  }, [datasets, csvSearch]);

  const selectedDatasets = useMemo(
    () => datasets.filter((ds) => selectedDatasetIds.includes(ds.id)),
    [datasets, selectedDatasetIds],
  );

  const selectedAssignee = useMemo(
    () => members.find((m) => m.user_id === assigneeId) || null,
    [members, assigneeId],
  );

  const toggleDataset = (id) => {
    setSelectedDatasetIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const selectFirstN = (count) => {
    const ids = filteredDatasets.slice(0, count).map((d) => d.id);
    setSelectedDatasetIds(ids);
  };

  const toggleNotifyRecipient = (userId) => {
    setNotifyRecipientIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleBulkAssignCsvs = async (e) => {
    e.preventDefault();
    if (!selectedProjectId || selectedDatasetIds.length === 0 || !assigneeId || assigning) return;
    setAssigning(true);
    try {
      const dueAt = dueLocal ? new Date(dueLocal).toISOString() : undefined;
      const chosenDatasets = datasets.filter((ds) => selectedDatasetIds.includes(ds.id));
      const results = await Promise.allSettled(
        chosenDatasets.map((ds) =>
          createProjectTask(selectedProjectId, {
            title: `${actionLabel}: ${ds.name}`.slice(0, 195),
            description: note.trim() || undefined,
            task_type: 'ANALYTICS',
            priority,
            assignee_id: assigneeId,
            resource_type: 'DATASET',
            resource_id: ds.id,
            ...(dueAt ? { due_at: dueAt } : {}),
          }),
        ),
      );
      const succeeded = results.filter((r) => r.status === 'fulfilled').length;
      const failed = results.length - succeeded;
      const person = members.find((m) => m.user_id === assigneeId);
      if (succeeded > 0) {
        notifySuccess(
          `Assigned ${succeeded} CSV Task${succeeded > 1 ? 's' : ''}`,
          `${person?.full_name || 'Member'} has been assigned and notified automatically.`,
        );
        setSelectedDatasetIds([]);
        setNote('');
        await loadWorkspaceData();
      }
      if (failed > 0) {
        notifyError('Some Assignments Failed', `${failed} task(s) could not be created.`);
      }
    } catch (err) {
      notifyError('Assignment Failed', err.message);
    } finally {
      setAssigning(false);
    }
  };

  const handleCreateGeneralTask = async (e) => {
    e.preventDefault();
    if (!selectedProjectId || !generalTitle.trim() || !assigneeId || assigning) return;
    setAssigning(true);
    try {
      const dueAt = dueLocal ? new Date(dueLocal).toISOString() : undefined;
      const payload = {
        title: generalTitle.trim(),
        description: note.trim() || undefined,
        task_type: selectedDashboardId ? 'ANALYTICS' : 'GENERAL',
        priority,
        assignee_id: assigneeId,
        ...(selectedDashboardId
          ? { resource_type: 'DASHBOARD', resource_id: selectedDashboardId }
          : {}),
        ...(dueAt ? { due_at: dueAt } : {}),
      };
      await createProjectTask(selectedProjectId, payload);
      const person = members.find((m) => m.user_id === assigneeId);
      notifySuccess('Task Assigned', `"${generalTitle.trim()}" assigned to ${person?.full_name || 'member'}.`);
      setGeneralTitle('');
      setSelectedDashboardId('');
      setNote('');
      await loadWorkspaceData();
    } catch (err) {
      notifyError('Could Not Create Task', err.message);
    } finally {
      setAssigning(false);
    }
  };

  const handleSendNotification = async (e) => {
    e.preventDefault();
    if (
      !activeWorkspaceId ||
      notifyRecipientIds.length === 0 ||
      !notifyTitle.trim() ||
      !notifyMessage.trim() ||
      sendingNotify
    ) {
      return;
    }
    setSendingNotify(true);
    try {
      const res = await sendAdminNotification({
        workspace_id: activeWorkspaceId,
        project_id: selectedProjectId || undefined,
        recipient_user_ids: notifyRecipientIds,
        title: notifyTitle.trim(),
        message: notifyMessage.trim(),
      });
      notifySuccess(
        'Notification Sent',
        `Delivered alert to ${res.sent_count} team member${res.sent_count === 1 ? '' : 's'}.`,
      );
      setNotifyTitle('');
      setNotifyMessage('');
      setNotifyRecipientIds([]);
    } catch (err) {
      notifyError('Notification Failed', err.message);
    } finally {
      setSendingNotify(false);
    }
  };

  const handleReassignTask = async (task, nextAssigneeId) => {
    if (busyTaskId) return;
    const normalizedAssigneeId = nextAssigneeId || null;
    const nextMember = members.find((m) => m.user_id === normalizedAssigneeId) || null;
    setBusyTaskId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) =>
              item.id === task.id
                ? {
                    ...item,
                    assignee_id: normalizedAssigneeId,
                    assignee: nextMember
                      ? { user_id: nextMember.user_id, full_name: nextMember.full_name, email: nextMember.email }
                      : null,
                  }
                : item,
            ),
          );
          return prev;
        },
        commit: () => assignTask(task.id, { assignee_id: normalizedAssigneeId }),
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Assignee Updated', `Updated assignment for "${task.title}".`);
        },
        onError: (err) => notifyError('Reassign Failed', err.message),
      });
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleCancelTask = async (task) => {
    if (busyTaskId) return;
    setBusyTaskId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) => (item.id === task.id ? { ...item, status: 'CANCELLED' } : item)),
          );
          return prev;
        },
        commit: () => cancelTask(task.id, { reason: 'Removed by Admin' }),
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Task Removed', `"${task.title}" was cancelled.`);
        },
        onError: (err) => notifyError('Could Not Remove Task', err.message),
      });
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleApproveTask = async (task) => {
    if (busyTaskId) return;
    setBusyTaskId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) => (item.id === task.id ? { ...item, status: 'APPROVED' } : item)),
          );
          return prev;
        },
        commit: () => approveTask(task.id, { review_note: 'Approved by Admin' }),
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Task Approved', `"${task.title}" marked as approved.`);
        },
        onError: (err) => notifyError('Approve Failed', err.message),
      });
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleRejectTask = async (task) => {
    const reason = window.prompt('Reason for requesting rework:', 'Please review and update the CSV');
    if (!reason || reason.trim().length < 3) return;
    const trimmedReason = reason.trim();
    setBusyTaskId(task.id);
    try {
      await runOptimisticUpdate({
        apply: () => {
          const prev = tasks;
          setTasks((curr) =>
            curr.map((item) =>
              item.id === task.id
                ? { ...item, status: 'REJECTED', rejection_reason: trimmedReason }
                : item,
            ),
          );
          return prev;
        },
        commit: () => rejectTask(task.id, { rejection_reason: trimmedReason }),
        rollback: (prev) => setTasks(prev),
        onSuccess: (updated) => {
          if (updated?.id) {
            setTasks((curr) => curr.map((item) => (item.id === updated.id ? updated : item)));
          }
          notifySuccess('Sent Back for Rework', `Notified assignee on "${task.title}".`);
        },
        onError: (err) => notifyError('Reject Failed', err.message),
      });
    } finally {
      setBusyTaskId(null);
    }
  };

  const prefillNotifyForTask = (task) => {
    if (task.assignee_id) {
      setNotifyRecipientIds([task.assignee_id]);
    }
    setNotifyTitle(`Reminder: ${task.title}`);
    setNotifyMessage(`Hi, please check your progress on "${task.title}" and submit when ready.`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const filteredTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return tasks.filter((t) => {
      if (taskStatusFilter === 'ACTIVE' && ['CANCELLED', 'APPROVED'].includes(t.status)) return false;
      if (taskStatusFilter !== 'ALL' && taskStatusFilter !== 'ACTIVE' && t.status !== taskStatusFilter) {
        return false;
      }
      if (taskAssigneeFilter && t.assignee_id !== taskAssigneeFilter) return false;
      if (q && !t.title.toLowerCase().includes(q) && !(t.description || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [tasks, taskSearch, taskAssigneeFilter, taskStatusFilter]);

  const activeCount = tasks.filter((t) => !['CANCELLED', 'APPROVED'].includes(t.status)).length;
  const submittedCount = tasks.filter((t) => t.status === 'SUBMITTED').length;
  const approvedCount = tasks.filter((t) => t.status === 'APPROVED').length;

  if (!isAdmin) {
    return (
      <EmptyState
        title="Admin Access Required"
        description="Use My Tasks to view and complete tasks assigned to you."
        action={
          <Link to="/my-tasks" className="btn btn-teal btn-sm">
            Go to My Tasks
          </Link>
        }
      />
    );
  }

  return (
    <div className="container-fluid px-0">
      <UtilityHeader
        eyebrow="03 / FastAPI Workflow Engine"
        title="Tasks & Alerts"
        subtitle="Dispatch CSV cleaning workflows, enforce state transitions (Pending → Submitted → Approved), and trigger alerts."
        actions={
          selectedProjectId && (
            <Link
              to={`/projects/${selectedProjectId}/datasets/upload`}
              className="btn btn-teal btn-sm"
            >
              + Upload CSV
            </Link>
          )
        }
        metrics={[
          { label: 'Active Tasks', value: String(activeCount), hint: 'Open' },
          { label: 'To Review', value: String(submittedCount), hint: 'Queue' },
          { label: 'Approved', value: String(approvedCount), hint: 'Verified' },
          { label: 'Project CSVs', value: String(datasets.length), hint: 'Assignable' },
        ]}
      />

      <ErrorAlert error={error} onRetry={() => loadWorkspaceData()} />

      {loading && tasks.length === 0 ? (
        <div className="surface-card p-4">
          <LoadingSpinner label="Loading workspace tasks and CSVs..." />
        </div>
      ) : (
        <>
          <div className="row g-4 mb-4">
            <div className="col-lg-7">
              <div className="surface-card p-3 p-md-4 h-100">
                <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                  <div>
                    <h2 className="h6 fw-bold mb-0">Assign Tasks to People</h2>
                    <div className="small text-secondary">
                      Check one or more CSV datasets and dispatch governed tasks in one click.
                    </div>
                  </div>
                  <div className="btn-group btn-group-sm" role="group">
                    <button
                      type="button"
                      className={`btn ${assignTab === 'csv' ? 'btn-teal' : 'btn-outline-secondary'}`}
                      onClick={() => setAssignTab('csv')}
                    >
                      Bulk CSV Assign
                    </button>
                    <button
                      type="button"
                      className={`btn ${assignTab === 'general' ? 'btn-teal' : 'btn-outline-secondary'}`}
                      onClick={() => setAssignTab('general')}
                    >
                      Dashboard / General
                    </button>
                  </div>
                </div>

                <div className="row g-2 mb-3">
                  <div className="col-md-6">
                    <label htmlFor="assign-project" className="form-label small fw-semibold mb-1">
                      Project
                    </label>
                    <select
                      id="assign-project"
                      className="form-select form-select-sm"
                      value={selectedProjectId}
                      onChange={(e) => setSelectedProjectId(e.target.value)}
                    >
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-md-6">
                    <label htmlFor="assign-person" className="form-label small fw-semibold mb-1">
                      Assign To Person <span className="text-danger">*</span>
                    </label>
                    <select
                      id="assign-person"
                      className="form-select form-select-sm"
                      value={assigneeId}
                      onChange={(e) => setAssigneeId(e.target.value)}
                    >
                      <option value="">Choose a team member...</option>
                      {members.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.full_name} ({m.email})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {assignTab === 'csv' ? (
                  <form onSubmit={handleBulkAssignCsvs}>
                    <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                      <input
                        type="search"
                        className="form-control form-control-sm"
                        style={{ maxWidth: '240px' }}
                        placeholder="Search CSVs..."
                        value={csvSearch}
                        onChange={(e) => setCsvSearch(e.target.value)}
                      />
                      <div className="d-flex flex-wrap align-items-center gap-1">
                        <span className="font-mono-sm text-secondary me-1">
                          {selectedDatasetIds.length} selected
                        </span>
                        <button
                          type="button"
                          className="btn btn-outline-secondary btn-sm py-0 px-2"
                          onClick={() => selectFirstN(5)}
                        >
                          First 5
                        </button>
                        <button
                          type="button"
                          className="btn btn-outline-secondary btn-sm py-0 px-2"
                          onClick={() => selectFirstN(filteredDatasets.length)}
                        >
                          All ({filteredDatasets.length})
                        </button>
                        <button
                          type="button"
                          className="btn btn-outline-secondary btn-sm py-0 px-2"
                          onClick={() => setSelectedDatasetIds([])}
                        >
                          Clear
                        </button>
                      </div>
                    </div>

                    <div
                      className="surface-subtle p-2 mb-3"
                      style={{ maxHeight: '215px', overflowY: 'auto' }}
                    >
                      {loadingResources ? (
                        <div className="p-3 text-center small text-secondary">Loading CSV datasets...</div>
                      ) : filteredDatasets.length === 0 ? (
                        <div className="p-3 text-center small text-secondary">
                          No CSV datasets in this project yet.{' '}
                          {selectedProjectId && (
                            <Link to={`/projects/${selectedProjectId}/datasets/upload`}>
                              Upload a CSV &rarr;
                            </Link>
                          )}
                        </div>
                      ) : (
                        <div className="row g-1">
                          {filteredDatasets.map((ds) => {
                            const checked = selectedDatasetIds.includes(ds.id);
                            const scope = classifyCsvScope(ds.name);
                            return (
                              <div key={ds.id} className="col-sm-6">
                                <label
                                  className="d-flex align-items-center justify-content-between gap-2 p-2 rounded border bg-white mb-0"
                                  style={{
                                    cursor: 'pointer',
                                    borderColor: checked ? 'var(--accent-primary)' : 'var(--border-subtle)',
                                  }}
                                >
                                  <span className="d-flex align-items-center gap-2 min-w-0">
                                    <input
                                      type="checkbox"
                                      className="form-check-input mt-0 flex-shrink-0"
                                      checked={checked}
                                      onChange={() => toggleDataset(ds.id)}
                                    />
                                    <span className="small fw-medium text-truncate">
                                      {ds.name}
                                    </span>
                                  </span>
                                  <span
                                    className={`scope-preview-chip ${scope.warn ? 'scope-preview-chip--warn' : ''}`}
                                    style={{ fontSize: '0.62rem', padding: '0.1rem 0.35rem' }}
                                  >
                                    <span className="scope-preview-dot" aria-hidden="true" />
                                    {scope.warn ? 'QA' : 'CSV'}
                                  </span>
                                </label>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Role & CSV Scope Preview Bar */}
                    {(selectedAssignee || selectedDatasets.length > 0) && (
                      <div
                        className="d-flex flex-wrap align-items-center gap-2 mb-3 p-2 surface-subtle"
                        aria-label="Assignment role and scope preview"
                      >
                        <span className="font-mono-sm text-muted text-uppercase" style={{ fontSize: '0.64rem' }}>
                          Scope Preview
                        </span>
                        {selectedAssignee && (
                          <span className="scope-preview-chip">
                            <span className="scope-preview-dot" aria-hidden="true" />
                            {(selectedAssignee.role || 'MEMBER').toUpperCase()} · {selectedAssignee.full_name}
                          </span>
                        )}
                        {selectedDatasets.slice(0, 3).map((ds) => {
                          const scope = classifyCsvScope(ds.name);
                          return (
                            <span
                              key={ds.id}
                              className={`scope-preview-chip ${scope.warn ? 'scope-preview-chip--warn' : ''}`}
                            >
                              <span className="scope-preview-dot" aria-hidden="true" />
                              {ds.name} · {scope.label}
                            </span>
                          );
                        })}
                        {selectedDatasets.length > 3 && (
                          <span className="font-mono-sm text-muted">
                            +{selectedDatasets.length - 3} more
                          </span>
                        )}
                      </div>
                    )}

                    <div className="row g-2 mb-3">
                      <div className="col-md-5">
                        <label htmlFor="assign-action" className="form-label small fw-semibold mb-1">
                          Task Action
                        </label>
                        <select
                          id="assign-action"
                          className="form-select form-select-sm"
                          value={actionLabel}
                          onChange={(e) => setActionLabel(e.target.value)}
                        >
                          {ACTION_PRESETS.map((preset) => (
                            <option key={preset} value={preset}>
                              {preset}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="col-md-3">
                        <label htmlFor="assign-priority" className="form-label small fw-semibold mb-1">
                          Priority
                        </label>
                        <select
                          id="assign-priority"
                          className="form-select form-select-sm"
                          value={priority}
                          onChange={(e) => setPriority(e.target.value)}
                        >
                          <option value="LOW">Low</option>
                          <option value="MEDIUM">Medium</option>
                          <option value="HIGH">High</option>
                          <option value="URGENT">Urgent</option>
                        </select>
                      </div>
                      <div className="col-md-4">
                        <label htmlFor="assign-due" className="form-label small fw-semibold mb-1">
                          Due Date (optional)
                        </label>
                        <input
                          id="assign-due"
                          type="datetime-local"
                          className="form-control form-control-sm"
                          value={dueLocal}
                          onChange={(e) => setDueLocal(e.target.value)}
                        />
                      </div>
                      <div className="col-12">
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          placeholder="Optional instructions (e.g. Remove duplicate rows & fill blanks)"
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </div>
                    </div>

                    <button
                      type="submit"
                      className="btn btn-teal w-100"
                      disabled={assigning || !assigneeId || selectedDatasetIds.length === 0}
                    >
                      {assigning
                        ? 'Assigning...'
                        : `Assign ${selectedDatasetIds.length || ''} Selected CSV${
                            selectedDatasetIds.length === 1 ? '' : 's'
                          } & Notify`}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleCreateGeneralTask}>
                    <div className="row g-2 mb-3">
                      <div className="col-12">
                        <label htmlFor="gen-title" className="form-label small fw-semibold mb-1">
                          Task Title <span className="text-danger">*</span>
                        </label>
                        <input
                          id="gen-title"
                          type="text"
                          required
                          className="form-control form-control-sm"
                          placeholder="e.g. Review Q1 Revenue Dashboard"
                          value={generalTitle}
                          onChange={(e) => setGeneralTitle(e.target.value)}
                        />
                      </div>
                      <div className="col-md-6">
                        <label htmlFor="gen-dash" className="form-label small fw-semibold mb-1">
                          Link Dashboard (optional)
                        </label>
                        <select
                          id="gen-dash"
                          className="form-select form-select-sm"
                          value={selectedDashboardId}
                          onChange={(e) => setSelectedDashboardId(e.target.value)}
                        >
                          <option value="">None (General Task)</option>
                          {dashboards.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="col-md-3">
                        <label htmlFor="gen-priority" className="form-label small fw-semibold mb-1">
                          Priority
                        </label>
                        <select
                          id="gen-priority"
                          className="form-select form-select-sm"
                          value={priority}
                          onChange={(e) => setPriority(e.target.value)}
                        >
                          <option value="LOW">Low</option>
                          <option value="MEDIUM">Medium</option>
                          <option value="HIGH">High</option>
                          <option value="URGENT">Urgent</option>
                        </select>
                      </div>
                      <div className="col-md-3">
                        <label htmlFor="gen-due" className="form-label small fw-semibold mb-1">
                          Due Date
                        </label>
                        <input
                          id="gen-due"
                          type="datetime-local"
                          className="form-control form-control-sm"
                          value={dueLocal}
                          onChange={(e) => setDueLocal(e.target.value)}
                        />
                      </div>
                      <div className="col-12">
                        <textarea
                          rows={2}
                          className="form-control form-control-sm"
                          placeholder="Task notes or instructions..."
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </div>
                    </div>
                    <button
                      type="submit"
                      className="btn btn-teal w-100"
                      disabled={assigning || !assigneeId || !generalTitle.trim()}
                    >
                      {assigning ? 'Creating...' : 'Create Task & Notify'}
                    </button>
                  </form>
                )}
              </div>
            </div>

            <div className="col-lg-5">
              <div className="surface-card p-3 p-md-4 h-100">
                <div className="mb-2">
                  <h2 className="h6 fw-bold mb-0">Send Custom Task Notification</h2>
                  <div className="small text-secondary">
                    Message team members directly — delivered to their topbar Alerts bell.
                  </div>
                </div>

                <form onSubmit={handleSendNotification} className="mt-3">
                  <div className="d-flex justify-content-between align-items-center mb-1">
                    <span className="small fw-semibold tabular-nums">Recipients ({notifyRecipientIds.length})</span>
                    <div className="d-flex gap-2">
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0 text-decoration-none"
                        onClick={() => setNotifyRecipientIds(members.map((m) => m.user_id))}
                      >
                        Select All
                      </button>
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0 text-decoration-none text-secondary"
                        onClick={() => setNotifyRecipientIds([])}
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  <div
                    className="d-flex flex-wrap gap-1 p-2 surface-subtle mb-3"
                    style={{ maxHeight: '115px', overflowY: 'auto' }}
                  >
                    {members.map((m) => {
                      const active = notifyRecipientIds.includes(m.user_id);
                      return (
                        <button
                          key={m.user_id}
                          type="button"
                          className={`btn btn-sm py-0 px-2 ${
                            active ? 'btn-teal' : 'btn-outline-secondary'
                          }`}
                          onClick={() => toggleNotifyRecipient(m.user_id)}
                        >
                          {active ? '✓ ' : '+ '}
                          {m.full_name}
                        </button>
                      );
                    })}
                  </div>

                  <div className="mb-2">
                    <label htmlFor="notify-title" className="form-label small fw-semibold mb-1">
                      Alert Title <span className="text-danger">*</span>
                    </label>
                    <input
                      id="notify-title"
                      type="text"
                      required
                      minLength={2}
                      maxLength={180}
                      className="form-control form-control-sm"
                      placeholder="e.g. Priority CSVs ready for cleaning"
                      value={notifyTitle}
                      onChange={(e) => setNotifyTitle(e.target.value)}
                    />
                  </div>

                  <div className="mb-3">
                    <label htmlFor="notify-msg" className="form-label small fw-semibold mb-1">
                      Message <span className="text-danger">*</span>
                    </label>
                    <textarea
                      id="notify-msg"
                      rows={3}
                      required
                      minLength={2}
                      maxLength={2000}
                      className="form-control form-control-sm"
                      placeholder="Write your custom instructions or reminder..."
                      value={notifyMessage}
                      onChange={(e) => setNotifyMessage(e.target.value)}
                    />
                  </div>

                  <button
                    type="submit"
                    className="btn btn-outline-secondary w-100 fw-semibold"
                    disabled={
                      sendingNotify ||
                      notifyRecipientIds.length === 0 ||
                      !notifyTitle.trim() ||
                      !notifyMessage.trim()
                    }
                  >
                    {sendingNotify
                      ? 'Sending Alert...'
                      : `Send Notification to ${notifyRecipientIds.length || 0} Person${
                          notifyRecipientIds.length === 1 ? '' : 's'
                        }`}
                  </button>
                </form>
              </div>
            </div>
          </div>

          <div className="surface-card p-3 p-md-4">
            <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
              <div>
                <h2 className="h6 fw-bold mb-0 tabular-nums">Assigned Tasks ({filteredTasks.length})</h2>
                <div className="small text-secondary">
                  Reassign owners, approve submissions, send reminders, or cancel tasks.
                </div>
              </div>
              <div className="d-flex flex-wrap gap-2">
                <input
                  type="search"
                  className="form-control form-control-sm"
                  style={{ width: '190px' }}
                  placeholder="Search tasks..."
                  value={taskSearch}
                  onChange={(e) => setTaskSearch(e.target.value)}
                />
                <select
                  aria-label="Filter by person"
                  className="form-select form-select-sm"
                  style={{ width: '165px' }}
                  value={taskAssigneeFilter}
                  onChange={(e) => setTaskAssigneeFilter(e.target.value)}
                >
                  <option value="">All People</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.full_name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter by status"
                  className="form-select form-select-sm"
                  style={{ width: '145px' }}
                  value={taskStatusFilter}
                  onChange={(e) => setTaskStatusFilter(e.target.value)}
                >
                  <option value="ACTIVE">Active Tasks</option>
                  <option value="ALL">All Statuses</option>
                  <option value="PENDING">Pending</option>
                  <option value="IN_PROGRESS">In Progress</option>
                  <option value="SUBMITTED">Submitted</option>
                  <option value="APPROVED">Approved</option>
                  <option value="REJECTED">Rejected</option>
                  <option value="CANCELLED">Cancelled</option>
                </select>
              </div>
            </div>

            {filteredTasks.length === 0 ? (
              <EmptyState
                title="No matching tasks"
                description="Use the Bulk CSV Assign panel above to assign CSV datasets or tasks to your team."
              />
            ) : (
              <div className="table-responsive">
                <table className="table table-hover align-middle mb-0 small">
                  <thead>
                    <tr>
                      <th>Task &amp; Linked Resource</th>
                      <th>Assigned To</th>
                      <th>Status</th>
                      <th>Priority</th>
                      <th className="text-end">Quick Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTasks.map((t) => {
                      const isDoneOrCancelled = ['CANCELLED', 'APPROVED'].includes(t.status);
                      return (
                        <tr key={t.id}>
                          <td>
                            <div className="fw-semibold" style={{ color: 'var(--text-primary)' }}>{t.title}</div>
                            {t.description && (
                              <div className="text-secondary text-truncate" style={{ maxWidth: '340px' }}>
                                {t.description}
                              </div>
                            )}
                            <div className="d-flex flex-wrap gap-2 mt-1">
                              {t.resource_type === 'DATASET' && t.resource_id && (
                                <Link
                                  to={`/datasets/${t.resource_id}`}
                                  className="text-decoration-none fw-medium"
                                >
                                  Open CSV Dataset &rarr;
                                </Link>
                              )}
                              {t.resource_type === 'DASHBOARD' && t.resource_id && (
                                <Link
                                  to={`/dashboards/${t.resource_id}/view`}
                                  className="text-decoration-none fw-medium"
                                >
                                  Open Dashboard &rarr;
                                </Link>
                              )}
                              {t.due_at && (
                                <span className="text-muted font-mono-sm">Due {formatDateTime(t.due_at)}</span>
                              )}
                            </div>
                          </td>
                          <td style={{ minWidth: '175px' }}>
                            <select
                              aria-label={`Assignee for ${t.title}`}
                              className="form-select form-select-sm"
                              value={t.assignee_id || ''}
                              disabled={busyTaskId === t.id || isDoneOrCancelled}
                              onChange={(e) => handleReassignTask(t, e.target.value)}
                            >
                              <option value="">Unassigned</option>
                              {members.map((m) => (
                                <option key={m.user_id} value={m.user_id}>
                                  {m.full_name}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <StatusBadge status={t.status} label={t.status} />
                          </td>
                          <td>
                            <StatusBadge status={t.priority} label={t.priority} />
                          </td>
                          <td className="text-end text-nowrap">
                            <div className="d-inline-flex gap-1">
                              {t.status === 'SUBMITTED' && (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-teal btn-sm py-0 px-2"
                                    disabled={busyTaskId === t.id}
                                    onClick={() => handleApproveTask(t)}
                                  >
                                    Approve
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-outline-secondary btn-sm py-0 px-2"
                                    disabled={busyTaskId === t.id}
                                    onClick={() => handleRejectTask(t)}
                                  >
                                    Reject
                                  </button>
                                </>
                              )}
                              {t.assignee_id && !isDoneOrCancelled && (
                                <button
                                  type="button"
                                  className="btn btn-outline-secondary btn-sm py-0 px-2"
                                  onClick={() => prefillNotifyForTask(t)}
                                >
                                  Notify
                                </button>
                              )}
                              {!isDoneOrCancelled && (
                                <button
                                  type="button"
                                  className="btn btn-outline-danger btn-sm py-0 px-2"
                                  disabled={busyTaskId === t.id}
                                  onClick={() => handleCancelTask(t)}
                                >
                                  Remove
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
