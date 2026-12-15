import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../../../api/client';
import {
  archiveDataset,
  deleteDataset,
  evaluateRetention,
  getDatasetDependencies,
  restoreDataset,
} from '../../../api/lifecycleApi';
import { ConfirmDialog } from '../../../components/ConfirmDialog';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { LoadingSpinner } from '../../../components/LoadingSpinner';
import { StatCard } from '../../../components/StatCard';
import { useToast } from '../../../context/ToastContext';
import { useLatestRequest } from '../../../hooks/useLatestRequest';

export function DatasetDependenciesTab({ dataset, onReload }) {
  const { notifySuccess, notifyError } = useToast();

  const [deps, setDeps] = useState(null);
  const [retention, setRetention] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const [confirmMode, setConfirmMode] = useState(null); // 'archive'|'restore'|'delete'
  const [reasonInput, setReasonInput] = useState('');
  const [mutating, setMutating] = useState(false);
  const [actionError, setActionError] = useState(null);

  const loadDependencies = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!dataset?.id) {
        cancelLoad();
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const depRes = await getDatasetDependencies(dataset.id, { signal });
        if (!isCurrent()) {
          return;
        }
        setDeps(depRes);
        try {
          const retRes = await evaluateRetention(dataset.id, { signal });
          if (isCurrent()) {
            setRetention(retRes);
          }
        } catch (retErr) {
          if (isCurrent() && !isCanceledError(retErr)) {
            // VIEWER / EDITOR cannot evaluate retention policy; handled cleanly without blocking dependency read.
            setRetention(null);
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
    [beginLoad, cancelLoad, dataset?.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadDependencies({ signal: controller.signal });
    return () => controller.abort();
  }, [loadDependencies]);

  const executeLifecycleAction = async () => {
    if (!confirmMode || mutating) {
      return;
    }
    setMutating(true);
    setActionError(null);
    const reason = reasonInput.trim() || undefined;
    try {
      if (confirmMode === 'archive') {
        await archiveDataset(dataset.id, {
          reason,
          expected_lifecycle_revision: dataset.lifecycle_revision,
        });
        notifySuccess('Dataset Archived', `"${dataset.name}" archived cleanly.`);
      } else if (confirmMode === 'restore') {
        const res = await restoreDataset(dataset.id, {
          reason,
          expected_lifecycle_revision: dataset.lifecycle_revision,
        });
        notifySuccess(
          'Dataset Restored',
          res.warnings?.length ? res.warnings.join(' ') : `"${dataset.name}" is active again.`,
        );
      } else if (confirmMode === 'delete') {
        const res = await deleteDataset(dataset.id);
        notifySuccess('Deletion Response', res.message);
      }
      setConfirmMode(null);
      setReasonInput('');
      await onReload();
      await loadDependencies();
    } catch (err) {
      setActionError(err);
      notifyError('Lifecycle Request Rejected', err.message);
      setConfirmMode(null);
      await loadDependencies();
    } finally {
      setMutating(false);
    }
  };

  if (loading && !deps) {
    return (
      <div className="surface-card p-4">
        <LoadingSpinner label="Inspecting dataset dependencies and retention blockers..." />
      </div>
    );
  }

  const summary = deps?.summary || {};

  return (
    <div className="d-flex flex-column gap-4">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div>
          <h2 className="h5 fw-bold mb-1">Dependencies &amp; Dataset Lifecycle Governance</h2>
          <p className="text-secondary small mb-0">
            Inspect downstream references, archive or restore datasets safely, and view retention protections.
          </p>
        </div>
        <div className="d-flex flex-wrap gap-2">
          {dataset.status === 'active' ? (
            <button
              type="button"
              className="btn btn-outline-warning btn-sm"
              onClick={() => {
                setActionError(null);
                setConfirmMode('archive');
              }}
            >
              Archive Dataset
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-teal btn-sm"
              onClick={() => {
                setActionError(null);
                setConfirmMode('restore');
              }}
            >
              Restore Dataset
            </button>
          )}
          <button
            type="button"
            className="btn btn-outline-danger btn-sm"
            onClick={() => {
              setActionError(null);
              setConfirmMode('delete');
            }}
          >
            Request Protected Delete
          </button>
        </div>
      </div>

      <ErrorAlert error={error} onRetry={() => loadDependencies()} />
      <ErrorAlert title="Lifecycle Policy / Dependency Block" error={actionError} />

      {deps && (
        <>
          <div className="row g-3">
            <div className="col-6 col-md-3">
              <StatCard label="Widget Bindings" value={summary.widget_bindings ?? 0} />
            </div>
            <div className="col-6 col-md-3">
              <StatCard label="Published Revisions" value={summary.published_revisions ?? 0} />
            </div>
            <div className="col-6 col-md-3">
              <StatCard
                label="Cleaning &amp; Analyses"
                value={`${summary.cleaning_runs ?? 0} / ${summary.analyses ?? 0}`}
              />
            </div>
            <div className="col-6 col-md-3">
              <StatCard
                label="Exports &amp; Audits"
                value={`${summary.export_jobs ?? 0} / ${(summary.lifecycle_events ?? 0) + (summary.report_audit_events ?? 0)}`}
              />
            </div>
          </div>

          <div className="surface-card p-3 small">
            <div className="d-flex flex-wrap justify-content-between align-items-center mb-2">
              <h3 className="h6 fw-bold mb-0">Deletion Eligibility &amp; Blockers</h3>
              <span className={`badge ${deps.safe_to_delete ? 'text-bg-success' : 'text-bg-warning'}`}>
                {deps.safe_to_delete ? 'No dependencies blocking' : 'Protected by dependencies'}
              </span>
            </div>
            {retention && (
              <div className="mb-2 text-secondary">
                Server Policy — Destructive Delete Enabled:{' '}
                <strong>{retention.destructive_delete_enabled ? 'Yes' : 'No'}</strong> &middot;
                Recommended Action: <strong>{retention.recommended_action}</strong>
              </div>
            )}
            {deps.blocking_reasons?.length > 0 ? (
              <ul className="mb-0 ps-3 text-secondary">
                {deps.blocking_reasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            ) : (
              <div className="text-muted">Zero blocking references reported.</div>
            )}
          </div>

          <div className="row g-3 small">
            <div className="col-md-6">
              <div className="surface-card p-3 h-100">
                <h3 className="h6 fw-bold mb-2">Draft Dashboard References</h3>
                {deps.redacted_draft_dashboards_count > 0 && (
                  <div className="alert alert-info py-2 px-2 small mb-2">
                    {deps.redacted_draft_dashboards_count} draft dashboard reference(s) hidden for VIEWER role.
                  </div>
                )}
                {deps.draft_dashboards?.length > 0 ? (
                  <ul className="mb-0 ps-3">
                    {deps.draft_dashboards.map((d) => (
                      <li key={d.dashboard_id}>
                        <strong>{d.name}</strong> ({d.status}, {d.widget_count} widgets)
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">No visible draft dashboard bindings.</span>
                )}
              </div>
            </div>
            <div className="col-md-6">
              <div className="surface-card p-3 h-100">
                <h3 className="h6 fw-bold mb-2">Immutable Published Revisions</h3>
                {deps.published_dashboard_revisions?.length > 0 ? (
                  <ul className="mb-0 ps-3">
                    {deps.published_dashboard_revisions.map((r) => (
                      <li key={r.revision_id}>
                        <strong>{r.dashboard_name}</strong> — Rev #{r.revision_number}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">No published dashboard revision references.</span>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={Boolean(confirmMode)}
        title={
          confirmMode === 'archive'
            ? `Archive Dataset "${dataset.name}"?`
            : confirmMode === 'restore'
              ? `Restore Dataset "${dataset.name}"?`
              : `Confirm Protected Deletion Request for "${dataset.name}"?`
        }
        message={
          confirmMode === 'archive'
            ? 'Archiving preserves historical artifacts, published dashboard snapshots, and read inspection while blocking uploads, promotions, and new cleaning/analytics runs.'
            : confirmMode === 'restore'
              ? 'Restoring revalidates any preserved active version checksum and resumes dataset operations.'
              : 'Permanent deletion is protected by server retention policy and downstream lineage guards.'
        }
        consequences={
          confirmMode === 'delete'
            ? deps?.blocking_reasons?.length > 0
              ? deps.blocking_reasons
              : ['Server policy blocks deletion if retention guard is disabled or dependencies exist.']
            : []
        }
        confirmLabel={
          confirmMode === 'archive'
            ? 'Archive Dataset'
            : confirmMode === 'restore'
              ? 'Restore Dataset'
              : 'Submit Delete Request'
        }
        confirmVariant={confirmMode === 'delete' ? 'danger' : confirmMode === 'archive' ? 'warning' : 'primary'}
        loading={mutating}
        onConfirm={executeLifecycleAction}
        onCancel={() => setConfirmMode(null)}
      >
        {(confirmMode === 'archive' || confirmMode === 'restore') && (
          <div>
            <label htmlFor="ds-lifecycle-reason" className="form-label small fw-semibold">
              Audit Reason (optional)
            </label>
            <input
              id="ds-lifecycle-reason"
              type="text"
              maxLength={255}
              className="form-control form-control-sm"
              value={reasonInput}
              onChange={(e) => setReasonInput(e.target.value)}
            />
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
