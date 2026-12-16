import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isCanceledError } from '../../api/client';
import { listProjectDashboards } from '../../api/dashboardsApi';
import { listDatasetVersions, listProjectDatasets } from '../../api/datasetsApi';
import { listProjectExports } from '../../api/exportsApi';
import { listProjectMembers } from '../../api/projectsApi';
import { createProjectTask, createWorkspaceTask } from '../../api/tasksApi';
import { listWorkspaceMembers, listWorkspaceProjects } from '../../api/workspacesApi';
import { useToast } from '../../context/ToastContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useModalAccessibility } from '../../hooks/useModalAccessibility';
import {
  getEligibleActiveMembers,
  TASK_PRIORITIES,
  TASK_RESOURCE_TYPES,
  TASK_TYPES,
  toUtcIsoFromLocalInput,
} from '../../utils/taskHelpers';
import { ErrorAlert } from '../ErrorAlert';

export function TaskCreateModal({
  open,
  workspaces = [],
  initialWorkspaceId = '',
  initialProjectId = '',
  initialAssigneeId = '',
  onClose,
  onCreated,
}) {
  const { notifySuccess, notifyError } = useToast();

  const [workspaceId, setWorkspaceId] = useState(initialWorkspaceId || '');
  const [projectId, setProjectId] = useState(initialProjectId || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [taskType, setTaskType] = useState('GENERAL');
  const [priority, setPriority] = useState('MEDIUM');
  const [assigneeId, setAssigneeId] = useState('');
  const [dueLocal, setDueLocal] = useState('');
  const [resourceType, setResourceType] = useState('DATASET');
  const [selectedDatasetForVersion, setSelectedDatasetForVersion] = useState('');
  const [resourceId, setResourceId] = useState('');

  const [projects, setProjects] = useState([]);
  const [members, setMembers] = useState([]);
  const [datasets, setDatasets] = useState([]);
  const [datasetVersions, setDatasetVersions] = useState([]);
  const [dashboards, setDashboards] = useState([]);
  const [exportsList, setExportsList] = useState([]);

  const [loadingOptions, setLoadingOptions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const dialogRef = useRef(null);
  const titleInputRef = useRef(null);

  const { begin: beginScopeLoad } = useLatestRequest();
  const { begin: beginMemberLoad } = useLatestRequest();
  const { begin: beginResourceLoad } = useLatestRequest();
  const { begin: beginVersionLoad } = useLatestRequest();

  useModalAccessibility({
    open,
    busy: submitting,
    onClose,
    dialogRef,
    initialFocusRef: titleInputRef,
  });

  useEffect(() => {
    if (!open) {
      return;
    }
    setWorkspaceId(initialWorkspaceId || workspaces[0]?.id || '');
    setProjectId(initialProjectId || '');
    setTitle('');
    setDescription('');
    setTaskType('GENERAL');
    setPriority('MEDIUM');
    setAssigneeId(initialAssigneeId || '');
    setDueLocal('');
    setResourceType('DATASET');
    setSelectedDatasetForVersion('');
    setResourceId('');
    setError(null);
  }, [open, initialWorkspaceId, initialProjectId, initialAssigneeId, workspaces]);

  const loadWorkspaceProjects = useCallback(
    async (wsId, { signal: externalSignal } = {}) => {
      if (!open || !wsId) {
        setProjects([]);
        return;
      }
      const { signal, isCurrent, cleanup } = beginScopeLoad(externalSignal);
      try {
        const res = await listWorkspaceProjects(wsId, { limit: 100, offset: 0 }, { signal });
        if (!isCurrent()) {
          return;
        }
        setProjects((res.items || []).filter((p) => p.status === 'active'));
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    },
    [beginScopeLoad, open],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadWorkspaceProjects(workspaceId, { signal: controller.signal });
    return () => controller.abort();
  }, [loadWorkspaceProjects, workspaceId]);

  const loadMembers = useCallback(
    async (wsId, projId, { signal: externalSignal } = {}) => {
      if (!open || !wsId) {
        setMembers([]);
        return;
      }
      const { signal, isCurrent, cleanup } = beginMemberLoad(externalSignal);
      setLoadingOptions(true);
      try {
        const res = projId
          ? await listProjectMembers(projId, { status: 'active', limit: 100, offset: 0 }, { signal })
          : await listWorkspaceMembers(wsId, { status: 'active', limit: 100, offset: 0 }, { signal });
        if (!isCurrent()) {
          return;
        }
        const raw = res.items || [];
        setMembers(getEligibleActiveMembers(raw));
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoadingOptions(false);
        }
      }
    },
    [beginMemberLoad, open],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadMembers(workspaceId, projectId, { signal: controller.signal });
    return () => controller.abort();
  }, [loadMembers, workspaceId, projectId]);

  const loadProjectResources = useCallback(
    async (projId, type, { signal: externalSignal } = {}) => {
      if (!open || type !== 'ANALYTICS' || !projId) {
        setDatasets([]);
        setDashboards([]);
        setExportsList([]);
        return;
      }
      const { signal, isCurrent, cleanup } = beginResourceLoad(externalSignal);
      try {
        const [dsRes, dashRes, expRes] = await Promise.all([
          listProjectDatasets(projId, { status: 'active', limit: 50, offset: 0 }, { signal }),
          listProjectDashboards(projId, { limit: 50, offset: 0 }, { signal }),
          listProjectExports(projId, { limit: 50, offset: 0 }, { signal }),
        ]);
        if (!isCurrent()) {
          return;
        }
        setDatasets(dsRes.items || []);
        setDashboards((dashRes.items || []).filter((d) => d.status !== 'ARCHIVED'));
        setExportsList(expRes.items || []);
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    },
    [beginResourceLoad, open],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadProjectResources(projectId, taskType, { signal: controller.signal });
    return () => controller.abort();
  }, [loadProjectResources, projectId, taskType]);

  const loadVersionsForDataset = useCallback(
    async (dsId, { signal: externalSignal } = {}) => {
      if (!open || taskType !== 'ANALYTICS' || resourceType !== 'DATASET_VERSION' || !dsId) {
        setDatasetVersions([]);
        return;
      }
      const { signal, isCurrent, cleanup } = beginVersionLoad(externalSignal);
      try {
        const res = await listDatasetVersions(dsId, { limit: 50, offset: 0 }, { signal });
        if (!isCurrent()) {
          return;
        }
        setDatasetVersions((res.items || []).filter((v) => v.lifecycle_status !== 'ARCHIVED'));
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    },
    [beginVersionLoad, open, resourceType, taskType],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadVersionsForDataset(selectedDatasetForVersion, { signal: controller.signal });
    return () => controller.abort();
  }, [loadVersionsForDataset, selectedDatasetForVersion]);

  const resourceChoices = useMemo(() => {
    if (resourceType === 'DATASET') {
      return datasets.map((d) => ({ id: d.id, label: `${d.name} (${d.status})` }));
    }
    if (resourceType === 'DATASET_VERSION') {
      return datasetVersions.map((v) => ({
        id: v.id,
        label: `v${v.version_number} — ${v.original_filename} (${v.lifecycle_status})`,
      }));
    }
    if (resourceType === 'DASHBOARD') {
      return dashboards.map((d) => ({ id: d.id, label: `${d.name} (${d.status})` }));
    }
    if (resourceType === 'REPORT') {
      return exportsList.map((e) => ({
        id: e.id,
        label: `${e.report_title || e.output_filename} (${e.export_format}, ${e.status})`,
      }));
    }
    return [];
  }, [datasets, datasetVersions, dashboards, exportsList, resourceType]);

  if (!open) {
    return null;
  }

  const handleWorkspaceChange = (nextWsId) => {
    setWorkspaceId(nextWsId);
    setProjectId('');
    setAssigneeId('');
    setSelectedDatasetForVersion('');
    setResourceId('');
    setError(null);
  };

  const handleProjectChange = (nextProjId) => {
    setProjectId(nextProjId);
    setAssigneeId('');
    setSelectedDatasetForVersion('');
    setResourceId('');
    setError(null);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) {
      return;
    }

    const trimmedTitle = title.trim();
    if (!workspaceId) {
      setError({ message: 'Select a workspace before creating a task.' });
      return;
    }
    if (trimmedTitle.length < 2) {
      setError({ message: 'Task title must be at least 2 non-whitespace characters.' });
      return;
    }
    if (taskType === 'ANALYTICS') {
      if (!projectId) {
        setError({ message: 'ANALYTICS tasks require selecting a project.' });
        return;
      }
      if (!resourceType || !resourceId) {
        setError({
          message: 'ANALYTICS tasks require choosing a resource type and target resource.',
        });
        return;
      }
    }

    const dueAtIso = dueLocal ? toUtcIsoFromLocalInput(dueLocal) : null;
    if (dueLocal && !dueAtIso) {
      setError({ message: 'Provide a valid deadline date and time.' });
      return;
    }

    const payload = {
      title: trimmedTitle,
      description: description.trim() || null,
      task_type: taskType,
      priority,
      assignee_id: assigneeId || null,
      due_at: dueAtIso,
      resource_type: taskType === 'ANALYTICS' ? resourceType : null,
      resource_id: taskType === 'ANALYTICS' ? resourceId : null,
    };

    setSubmitting(true);
    setError(null);
    try {
      const created = projectId
        ? await createProjectTask(projectId, payload)
        : await createWorkspaceTask(workspaceId, payload);
      notifySuccess('Task Created', `"${created.title}" is now ${created.status}.`);
      if (onCreated) {
        onCreated(created);
      }
      onClose();
    } catch (err) {
      setError(err);
      notifyError('Unable to Create Task', err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop-custom"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal-dialog-card"
        style={{ maxWidth: '680px', maxHeight: '90vh', overflowY: 'auto' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-task-modal-title"
      >
        <div className="d-flex justify-content-between align-items-start gap-2 mb-3">
          <div>
            <h2 id="create-task-modal-title" className="h5 fw-bold mb-1">
              Create Task
            </h2>
            <div className="small text-secondary">
              Assign general operational work or link analytics reviews to real platform assets.
            </div>
          </div>
          <button
            type="button"
            className="btn-close"
            aria-label="Close create task dialog"
            disabled={submitting}
            onClick={onClose}
          />
        </div>

        <ErrorAlert title="Task Validation Failed" error={error} />

        <form onSubmit={handleSubmit} className="row g-3" noValidate>
          <div className="col-md-6">
            <label htmlFor="task-create-workspace" className="form-label small fw-semibold">
              Workspace
            </label>
            <select
              id="task-create-workspace"
              className="form-select form-select-sm"
              value={workspaceId}
              disabled={submitting || workspaces.length === 0}
              onChange={(e) => handleWorkspaceChange(e.target.value)}
            >
              {workspaces.length === 0 ? (
                <option value="">No workspaces available</option>
              ) : (
                workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="col-md-6">
            <label htmlFor="task-create-project" className="form-label small fw-semibold">
              Project {taskType === 'GENERAL' ? '(Optional)' : '(Required for Analytics)'}
            </label>
            <select
              id="task-create-project"
              className="form-select form-select-sm"
              value={projectId}
              disabled={submitting || !workspaceId}
              onChange={(e) => handleProjectChange(e.target.value)}
            >
              <option value="">Workspace-level task (no project)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div className="col-12">
            <label htmlFor="task-create-title" className="form-label small fw-semibold">
              Title
            </label>
            <input
              ref={titleInputRef}
              id="task-create-title"
              type="text"
              required
              minLength={2}
              maxLength={200}
              aria-invalid={Boolean(error && title.trim().length < 2)}
              className="form-control form-control-sm"
              placeholder="e.g. Validate Q4 dataset schema and null rate"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="col-12">
            <label htmlFor="task-create-description" className="form-label small fw-semibold">
              Description
            </label>
            <textarea
              id="task-create-description"
              rows={3}
              maxLength={4000}
              className="form-control form-control-sm"
              placeholder="Acceptance criteria, expected checks, or notes..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="col-md-4">
            <label htmlFor="task-create-type" className="form-label small fw-semibold">
              Task Type
            </label>
            <select
              id="task-create-type"
              className="form-select form-select-sm"
              value={taskType}
              onChange={(e) => {
                const nextType = e.target.value;
                setTaskType(nextType);
                setResourceId('');
              }}
            >
              {TASK_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>

          <div className="col-md-4">
            <label htmlFor="task-create-priority" className="form-label small fw-semibold">
              Priority
            </label>
            <select
              id="task-create-priority"
              className="form-select form-select-sm"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            >
              {TASK_PRIORITIES.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          <div className="col-md-4">
            <label htmlFor="task-create-due" className="form-label small fw-semibold">
              Deadline (UTC converted)
            </label>
            <input
              id="task-create-due"
              type="datetime-local"
              className="form-control form-control-sm"
              value={dueLocal}
              onChange={(e) => setDueLocal(e.target.value)}
            />
          </div>

          <div className="col-12">
            <label htmlFor="task-create-assignee" className="form-label small fw-semibold">
              Assign Employee {loadingOptions ? '(loading eligible members...)' : ''}
            </label>
            <select
              id="task-create-assignee"
              className="form-select form-select-sm"
              value={assigneeId}
              disabled={submitting || loadingOptions}
              onChange={(e) => setAssigneeId(e.target.value)}
            >
              <option value="">Unassigned</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            {!loadingOptions && workspaceId && members.length === 0 && (
              <div className="form-text text-warning">
                No active eligible members found in this scope. Suspended or inactive members cannot
                receive task assignments.
              </div>
            )}
          </div>

          {taskType === 'ANALYTICS' && (
            <div className="col-12">
              <div className="surface-subtle p-3">
                <div className="fw-semibold small mb-2">Analytics Resource Binding</div>
                {!projectId ? (
                  <div className="small text-warning">
                    Select an active project above to browse project datasets, versions,
                    dashboards, or report exports.
                  </div>
                ) : (
                  <div className="row g-2">
                    <div className="col-md-4">
                      <label htmlFor="task-create-res-type" className="form-label small fw-semibold">
                        Resource Type
                      </label>
                      <select
                        id="task-create-res-type"
                        className="form-select form-select-sm"
                        value={resourceType}
                        onChange={(e) => {
                          setResourceType(e.target.value);
                          setResourceId('');
                          setSelectedDatasetForVersion('');
                        }}
                      >
                        {TASK_RESOURCE_TYPES.map((rt) => (
                          <option key={rt.value} value={rt.value}>
                            {rt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {resourceType === 'DATASET_VERSION' && (
                      <div className="col-md-4">
                        <label
                          htmlFor="task-create-res-dataset"
                          className="form-label small fw-semibold"
                        >
                          Dataset
                        </label>
                        <select
                          id="task-create-res-dataset"
                          className="form-select form-select-sm"
                          value={selectedDatasetForVersion}
                          onChange={(e) => {
                            setSelectedDatasetForVersion(e.target.value);
                            setResourceId('');
                          }}
                        >
                          <option value="">Choose dataset...</option>
                          {datasets.map((ds) => (
                            <option key={ds.id} value={ds.id}>
                              {ds.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className={resourceType === 'DATASET_VERSION' ? 'col-md-4' : 'col-md-8'}>
                      <label htmlFor="task-create-res-id" className="form-label small fw-semibold">
                        Target Resource
                      </label>
                      <select
                        id="task-create-res-id"
                        className="form-select form-select-sm"
                        value={resourceId}
                        onChange={(e) => setResourceId(e.target.value)}
                      >
                        <option value="">Select resource...</option>
                        {resourceChoices.map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="col-12 d-flex justify-content-end gap-2 pt-2 border-top">
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-teal btn-sm" disabled={submitting}>
              {submitting ? 'Creating Task...' : 'Create Task'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
