import { useCallback, useEffect, useRef, useState } from 'react';
import { isCanceledError } from '../../api/client';
import { listProjectMembers } from '../../api/projectsApi';
import { assignTask } from '../../api/tasksApi';
import { listWorkspaceMembers } from '../../api/workspacesApi';
import { useToast } from '../../context/ToastContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useModalAccessibility } from '../../hooks/useModalAccessibility';
import { getEligibleActiveMembers, isOptimisticConflict } from '../../utils/taskHelpers';
import { ConfirmDialog } from '../ConfirmDialog';
import { ErrorAlert } from '../ErrorAlert';
import { StatusBadge } from '../StatusBadge';

export function TaskAssignModal({ open, task, onClose, onAssigned }) {
  const { notifySuccess, notifyWarning, notifyError } = useToast();

  const [members, setMembers] = useState([]);
  const [assigneeId, setAssigneeId] = useState('');
  const [note, setNote] = useState('');
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [unassignConfirmOpen, setUnassignConfirmOpen] = useState(false);

  const dialogRef = useRef(null);
  const selectRef = useRef(null);
  const { begin } = useLatestRequest();

  useModalAccessibility({
    open,
    busy: submitting || unassignConfirmOpen,
    onClose,
    dialogRef,
    initialFocusRef: selectRef,
  });

  const loadEligibleMembers = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!open || !task) {
        return;
      }
      const { signal, isCurrent, cleanup } = begin(externalSignal);
      setLoadingMembers(true);
      setError(null);
      try {
        const res = task.project_id
          ? await listProjectMembers(
              task.project_id,
              { status: 'active', limit: 100, offset: 0 },
              { signal },
            )
          : await listWorkspaceMembers(
              task.workspace_id,
              { status: 'active', limit: 100, offset: 0 },
              { signal },
            );
        if (!isCurrent()) {
          return;
        }
        setMembers(getEligibleActiveMembers(res.items || []));
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoadingMembers(false);
        }
      }
    },
    [begin, open, task],
  );

  useEffect(() => {
    if (!open || !task) {
      return undefined;
    }
    setAssigneeId(task.assignee_id || '');
    setNote('');
    setError(null);
    setUnassignConfirmOpen(false);
    const controller = new AbortController();
    loadEligibleMembers({ signal: controller.signal });
    return () => controller.abort();
  }, [loadEligibleMembers, open, task]);

  if (!open || !task) {
    return null;
  }

  const executeAssign = async () => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const updated = await assignTask(task.id, {
        assignee_id: assigneeId || null,
        note: note.trim() || undefined,
        expected_version: task.version_number,
      });
      const actionTitle = !assigneeId
        ? 'Assignee Cleared'
        : task.assignee_id
          ? 'Task Reassigned'
          : 'Task Assigned';
      const targetName = updated.assignee?.full_name || 'Unassigned';
      notifySuccess(actionTitle, `"${updated.title}" -> ${targetName}.`);
      setUnassignConfirmOpen(false);
      if (onAssigned) {
        onAssigned(updated);
      }
      onClose();
    } catch (err) {
      setUnassignConfirmOpen(false);
      if (isOptimisticConflict(err)) {
        notifyWarning(
          'Task Updated Elsewhere',
          'Reloading tasks before retrying assignment.',
        );
      } else {
        notifyError('Assignment Failed', err.message);
      }
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) {
      return;
    }
    if (task.assignee_id && !assigneeId) {
      setUnassignConfirmOpen(true);
      return;
    }
    await executeAssign();
  };

  return (
    <div
      className="modal-backdrop-custom"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting && !unassignConfirmOpen) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal-dialog-card"
        style={{ maxWidth: '540px' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="assign-task-modal-title"
      >
        <div className="d-flex justify-content-between align-items-start gap-2 mb-3">
          <div>
            <h2 id="assign-task-modal-title" className="h5 fw-bold mb-1">
              {task.assignee_id ? 'Reassign Task' : 'Assign Task'}
            </h2>
            <div className="small text-secondary">{task.title}</div>
          </div>
          <button
            type="button"
            className="btn-close"
            aria-label="Close assign task dialog"
            disabled={submitting}
            onClick={onClose}
          />
        </div>

        <div className="surface-subtle p-2 mb-3 small d-flex flex-wrap justify-content-between align-items-center gap-2">
          <div>
            <span className="text-secondary">Current Assignee: </span>
            {task.assignee ? (
              <strong>{task.assignee.full_name}</strong>
            ) : (
              <StatusBadge status="warning" label="Unassigned" />
            )}
          </div>
          <div className="d-flex gap-1">
            <StatusBadge
              status={task.project_id ? 'analytics' : 'general'}
              label={task.project_id ? 'Project Members' : 'Workspace Members'}
            />
            <StatusBadge status={task.status} label={`v${task.version_number}`} />
          </div>
        </div>

        <ErrorAlert title="Assignment Error" error={error} />

        <form onSubmit={handleSubmit} className="d-flex flex-column gap-3">
          <div>
            <label htmlFor="assign-modal-member" className="form-label small fw-semibold mb-1">
              Select Eligible Employee {loadingMembers ? '(loading...)' : ''}
            </label>
            <select
              ref={selectRef}
              id="assign-modal-member"
              className="form-select form-select-sm"
              value={assigneeId}
              disabled={submitting || loadingMembers}
              onChange={(e) => setAssigneeId(e.target.value)}
            >
              <option value="">Unassigned</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            {!loadingMembers && members.length === 0 && (
              <div className="form-text text-warning">
                No eligible active members found. Suspended or inactive members cannot be assigned tasks.
              </div>
            )}
          </div>

          <div>
            <label htmlFor="assign-modal-note" className="form-label small fw-semibold mb-1">
              Assignment Note (optional)
            </label>
            <input
              id="assign-modal-note"
              type="text"
              maxLength={1000}
              className="form-control form-control-sm"
              placeholder="Explain handoff or priority expectation..."
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="d-flex justify-content-end gap-2 border-top pt-2">
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-teal btn-sm" disabled={submitting}>
              {submitting ? 'Saving...' : task.assignee_id ? 'Confirm Reassignment' : 'Confirm Assignment'}
            </button>
          </div>
        </form>

        <ConfirmDialog
          open={unassignConfirmOpen}
          title="Remove Task Assignee"
          message={`Clear the current assignee (${task.assignee?.full_name || 'current owner'}) from "${task.title}"?`}
          consequences={[
            'Moves the task to the Unassigned queue.',
            'No employee will be able to start or submit this task until reassigned.',
          ]}
          confirmLabel="Confirm Unassign"
          confirmVariant="warning"
          loading={submitting}
          onCancel={() => setUnassignConfirmOpen(false)}
          onConfirm={executeAssign}
        />
      </div>
    </div>
  );
}
