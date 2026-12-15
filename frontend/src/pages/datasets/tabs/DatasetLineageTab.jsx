import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../../../api/client';
import { getVersionDependencies, getVersionLineage } from '../../../api/lifecycleApi';
import { EmptyState } from '../../../components/EmptyState';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { LineageGraph } from '../../../components/LineageGraph';
import { LoadingSpinner } from '../../../components/LoadingSpinner';
import { StatusBadge } from '../../../components/StatusBadge';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import { formatBytes, formatDateTime, formatNumber, shortDigest } from '../../../utils/formatters';

export function DatasetLineageTab({ datasetId, version }) {
  const versionId = version?.id || '';
  const [lineage, setLineage] = useState(null);
  const [versionDeps, setVersionDeps] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const loadLineage = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!datasetId || !versionId) {
        cancelLoad();
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const [linRes, depRes] = await Promise.all([
          getVersionLineage(datasetId, versionId, { signal }),
          getVersionDependencies(datasetId, versionId, { signal }),
        ]);
        if (!isCurrent()) {
          return;
        }
        setLineage(linRes);
        setVersionDeps(depRes);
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
    [beginLoad, cancelLoad, datasetId, versionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadLineage({ signal: controller.signal });
    return () => controller.abort();
  }, [loadLineage]);

  if (!version) {
    return (
      <EmptyState
        title="No Version Available"
        description="Upload a CSV version to inspect provenance and downstream dependencies."
      />
    );
  }

  if (loading && !lineage) {
    return (
      <div className="surface-card p-4">
        <LoadingSpinner label={`Tracing lineage for v${version.version_number}...`} />
      </div>
    );
  }

  return (
    <div className="d-flex flex-column gap-4">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div>
          <h2 className="h5 fw-bold mb-1">Provenance &amp; Lineage (v{version.version_number})</h2>
          <p className="text-secondary small mb-0">
            End-to-end traceability from immutable raw CSV upload to cleaning runs, saved analyses, dashboards, and exports.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-outline-secondary btn-sm"
          onClick={() => loadLineage()}
        >
          Refresh Lineage
        </button>
      </div>

      <ErrorAlert error={error} onRetry={() => loadLineage()} />

      {lineage && (
        <>
          <LineageGraph
            versionNumber={lineage.version_number}
            rawFilename={lineage.raw_upload?.original_filename}
            hasProfile={Boolean(lineage.profile)}
            cleaningRunsCount={lineage.cleaning_runs?.length || 0}
            analysesCount={lineage.analyses?.length || 0}
            visibleWidgetsCount={lineage.dashboard_widgets?.length || 0}
            redactedWidgetsCount={lineage.redacted_draft_widget_count || 0}
            publishedRevisionsCount={lineage.published_dashboard_revisions?.length || 0}
            exportJobsCount={versionDeps?.summary?.export_jobs ?? 0}
          />

          {lineage.missing_stages?.length > 0 && (
            <div className="alert alert-light border small mb-0">
              <strong>Stages not yet executed for v{lineage.version_number}:</strong>{' '}
              {lineage.missing_stages.join(', ')}
            </div>
          )}

          {lineage.redacted_draft_widget_count > 0 && (
            <div className="alert alert-info small mb-0">
              {lineage.redacted_draft_widget_count} draft dashboard widget reference(s) hidden per VIEWER access controls.
            </div>
          )}

          <div className="row g-3 small">
            <div className="col-md-6">
              <div className="surface-card p-3 h-100">
                <h3 className="h6 fw-bold mb-2">Source Upload Provenance</h3>
                <ul className="list-unstyled mb-0 d-flex flex-column gap-1">
                  <li>
                    Original Filename: <strong>{lineage.raw_upload?.original_filename}</strong>
                  </li>
                  <li>
                    Size: <strong>{formatBytes(lineage.raw_upload?.file_size)}</strong> &middot; Shape:{' '}
                    <strong>
                      {formatNumber(lineage.raw_upload?.row_count)} &times;{' '}
                      {formatNumber(lineage.raw_upload?.column_count)}
                    </strong>
                  </li>
                  <li>
                    SHA-256: <code>{shortDigest(lineage.raw_upload?.checksum_sha256, 20)}</code>
                  </li>
                  <li>
                    Uploaded: <strong>{formatDateTime(lineage.raw_upload?.created_at)}</strong>
                  </li>
                </ul>
              </div>
            </div>

            <div className="col-md-6">
              <div className="surface-card p-3 h-100">
                <h3 className="h6 fw-bold mb-2">Downstream Consumer Summary</h3>
                <ul className="list-unstyled mb-0 d-flex flex-column gap-1">
                  <li>
                    Profile:{' '}
                    {lineage.profile ? (
                      <StatusBadge
                        status={lineage.profile.status}
                        label={`${lineage.profile.issue_count} issues`}
                      />
                    ) : (
                      <span className="text-muted">Not computed</span>
                    )}
                  </li>
                  <li>
                    Cleaning Runs: <strong>{lineage.cleaning_runs?.length || 0}</strong>
                  </li>
                  <li>
                    Saved Analyses: <strong>{lineage.analyses?.length || 0}</strong>
                  </li>
                  <li>
                    Published Dashboard Snapshots:{' '}
                    <strong>{lineage.published_dashboard_revisions?.length || 0}</strong>
                  </li>
                  <li>
                    Tracked Export Jobs: <strong>{versionDeps?.summary?.export_jobs ?? 0}</strong>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
