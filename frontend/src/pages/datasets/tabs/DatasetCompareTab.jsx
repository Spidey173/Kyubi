import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../../../api/client';
import { compareVersions } from '../../../api/lifecycleApi';
import { EmptyState } from '../../../components/EmptyState';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { LoadingSpinner } from '../../../components/LoadingSpinner';
import { StatCard } from '../../../components/StatCard';
import { StatusBadge } from '../../../components/StatusBadge';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import { formatBytes, formatNumber } from '../../../utils/formatters';

export function DatasetCompareTab({
  datasetId,
  versions,
  initialSourceId = '',
  initialTargetId = '',
}) {
  const completedVersions = versions.filter((v) => v.processing_status === 'completed');

  const [sourceId, setSourceId] = useState(
    initialSourceId || completedVersions[1]?.id || completedVersions[0]?.id || '',
  );
  const [targetId, setTargetId] = useState(
    initialTargetId || completedVersions[0]?.id || '',
  );

  const [comparison, setComparison] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const { begin: beginCompare, cancel: cancelCompare } = useLatestRequest();

  useEffect(() => {
    if (initialSourceId) {
      setSourceId(initialSourceId);
    }
    if (initialTargetId) {
      setTargetId(initialTargetId);
    }
  }, [initialSourceId, initialTargetId]);

  const runCompare = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!datasetId || !sourceId || !targetId || sourceId === targetId) {
        cancelCompare();
        setComparison(null);
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginCompare(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const res = await compareVersions(datasetId, sourceId, targetId, { signal });
        if (!isCurrent()) {
          return;
        }
        setComparison(res);
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
          setComparison(null);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [beginCompare, cancelCompare, datasetId, sourceId, targetId],
  );

  useEffect(() => {
    const controller = new AbortController();
    runCompare({ signal: controller.signal });
    return () => controller.abort();
  }, [runCompare]);

  if (completedVersions.length < 2) {
    return (
      <EmptyState
        title="At Least Two Completed Versions Required"
        description="Upload a second CSV version to this dataset to compare structural schemas, profile statistics, quality issues, and lineage."
      />
    );
  }

  const sDiff = comparison?.structural_diff;
  const stDiff = comparison?.statistics_diff;
  const qDiff = comparison?.quality_diff;
  const lDiff = comparison?.lineage_diff;

  return (
    <div className="d-flex flex-column gap-4">
      <div className="surface-card p-3">
        <h2 className="h6 fw-bold mb-3">Compare Dataset Versions</h2>
        <div className="row g-3 align-items-end">
          <div className="col-md-5">
            <label htmlFor="compare-source-ver" className="form-label small fw-semibold">
              Baseline (Source Version)
            </label>
            <select
              id="compare-source-ver"
              className="form-select form-select-sm"
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
            >
              {completedVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version_number} — {v.original_filename} ({v.lifecycle_status})
                </option>
              ))}
            </select>
          </div>
          <div className="col-md-5">
            <label htmlFor="compare-target-ver" className="form-label small fw-semibold">
              Target Version
            </label>
            <select
              id="compare-target-ver"
              className="form-select form-select-sm"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
            >
              {completedVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version_number} — {v.original_filename} ({v.lifecycle_status})
                </option>
              ))}
            </select>
          </div>
          <div className="col-md-2 d-grid">
            <button
              type="button"
              className="btn btn-outline-primary btn-sm"
              disabled={loading || sourceId === targetId}
              onClick={() => runCompare()}
            >
              Refresh Diff
            </button>
          </div>
        </div>
        {sourceId === targetId && (
          <div className="small text-warning-emphasis mt-2">
            Select two distinct versions to compare.
          </div>
        )}
      </div>

      <ErrorAlert error={error} />

      {loading && (
        <div className="surface-card p-4">
          <LoadingSpinner label="Comparing versions..." />
        </div>
      )}

      {comparison && (
        <>
          {comparison.warnings?.length > 0 && (
            <div className="alert alert-warning small mb-0">
              {comparison.warnings.join(' · ')}
            </div>
          )}

          <div className="row g-3">
            <div className="col-6 col-md-3">
              <StatCard
                label="Row Delta"
                value={
                  stDiff?.row_count?.delta != null
                    ? `${stDiff.row_count.delta >= 0 ? '+' : ''}${formatNumber(stDiff.row_count.delta)}`
                    : '—'
                }
                subtitle={`${formatNumber(stDiff?.row_count?.source)} → ${formatNumber(stDiff?.row_count?.target)}`}
              />
            </div>
            <div className="col-6 col-md-3">
              <StatCard
                label="Column Delta"
                value={
                  stDiff?.column_count?.delta != null
                    ? `${stDiff.column_count.delta >= 0 ? '+' : ''}${stDiff.column_count.delta}`
                    : '—'
                }
                subtitle={`+${sDiff?.added_columns?.length || 0} / -${sDiff?.removed_columns?.length || 0}`}
              />
            </div>
            <div className="col-6 col-md-3">
              <StatCard
                label="Quality Issue Delta"
                value={
                  qDiff?.available
                    ? `${qDiff.issue_count_delta >= 0 ? '+' : ''}${qDiff.issue_count_delta}`
                    : 'Unprofiled'
                }
                subtitle={
                  qDiff?.available
                    ? `${qDiff.source_issue_count} → ${qDiff.target_issue_count} issues`
                    : 'Profile both versions for deltas'
                }
              />
            </div>
            <div className="col-6 col-md-3">
              <StatCard
                label="Byte Size Delta"
                value={formatBytes(lDiff?.file_size_delta_bytes)}
                subtitle={lDiff?.checksum_changed ? 'Content checksum changed' : 'Identical bytes'}
              />
            </div>
          </div>

          {/* Schema Diff */}
          <div className="surface-card p-3">
            <h3 className="h6 fw-bold mb-3">Structural Schema Differences</h3>
            <div className="row g-3 small">
              <div className="col-md-4">
                <div className="fw-semibold text-success mb-1">
                  Added Columns ({sDiff.added_columns.length})
                </div>
                {sDiff.added_columns.length > 0 ? (
                  <ul className="mb-0 ps-3">
                    {sDiff.added_columns.map((c) => (
                      <li key={c}>
                        <code>{c}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">None</span>
                )}
              </div>
              <div className="col-md-4">
                <div className="fw-semibold text-danger mb-1">
                  Removed Columns ({sDiff.removed_columns.length})
                </div>
                {sDiff.removed_columns.length > 0 ? (
                  <ul className="mb-0 ps-3">
                    {sDiff.removed_columns.map((c) => (
                      <li key={c}>
                        <code>{c}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">None</span>
                )}
              </div>
              <div className="col-md-4">
                <div className="fw-semibold mb-1">
                  Type Changes ({sDiff.type_changes.length})
                </div>
                {sDiff.type_changes.length > 0 ? (
                  <ul className="mb-0 ps-3">
                    {sDiff.type_changes.map((tc) => (
                      <li key={tc.column}>
                        <code>{tc.column}</code>: {tc.from_type} &rarr; {tc.to_type}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-muted">None</span>
                )}
              </div>
            </div>

            {sDiff.possible_renames?.length > 0 && (
              <div className="mt-3 pt-2 border-top small">
                <div className="fw-semibold mb-1">Candidate Rename Suggestions</div>
                <ul className="mb-0 ps-3">
                  {sDiff.possible_renames.map((r) => (
                    <li key={`${r.from_column}-${r.to_column}`}>
                      <code>{r.from_column}</code> &rarr; <code>{r.to_column}</code> (similarity{' '}
                      {(r.similarity * 100).toFixed(0)}%, rule: {r.rule})
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Quality Diff */}
          {qDiff?.available && (
            <div className="surface-card p-3 small">
              <h3 className="h6 fw-bold mb-2">Quality Issue Changes</h3>
              <div className="row g-3">
                <div className="col-md-6">
                  <div className="fw-semibold mb-1">
                    Newly Introduced Issues ({qDiff.newly_introduced_issues?.length || 0})
                  </div>
                  {qDiff.newly_introduced_issues?.length > 0 ? (
                    <ul className="mb-0 ps-3">
                      {qDiff.newly_introduced_issues.map((i, idx) => (
                        <li key={idx}>
                          <StatusBadge status="warn" label={i.issue_code} />{' '}
                          {i.column_name && <code>{i.column_name}</code>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </div>
                <div className="col-md-6">
                  <div className="fw-semibold mb-1">
                    Resolved Issues ({qDiff.resolved_issues?.length || 0})
                  </div>
                  {qDiff.resolved_issues?.length > 0 ? (
                    <ul className="mb-0 ps-3">
                      {qDiff.resolved_issues.map((i, idx) => (
                        <li key={idx}>
                          <StatusBadge status="ok" label={i.issue_code} />{' '}
                          {i.column_name && <code>{i.column_name}</code>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
