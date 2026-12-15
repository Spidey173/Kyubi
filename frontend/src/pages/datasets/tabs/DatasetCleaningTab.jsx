import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../../../api/client';
import {
  applyCleaning,
  getCleaningRunRows,
  listCleaningRuns,
  previewCleaning,
} from '../../../api/cleaningApi';
import { DataTable } from '../../../components/DataTable';
import { EmptyState } from '../../../components/EmptyState';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { StatusBadge } from '../../../components/StatusBadge';
import { useToast } from '../../../context/ToastContext';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import { formatDateTime, formatNumber } from '../../../utils/formatters';

const QUICK_FIX_PRESETS = [
  {
    id: 'auto_clean',
    title: 'Auto-Clean Everything',
    desc: 'Trim spaces, fix N/A & blanks, drop empty rows & duplicates',
    badge: 'Recommended',
    steps: [
      { op: 'trim_whitespace' },
      { op: 'empty_to_null' },
      { op: 'normalize_null_tokens', tokens: ['N/A', 'NA', 'NULL', 'null', 'None', '-'], case_sensitive: false },
      { op: 'remove_empty_rows' },
      { op: 'remove_duplicates', keep: 'first' },
    ],
  },
  {
    id: 'remove_duplicates',
    title: 'Remove Duplicates',
    desc: 'Delete identical duplicate rows (keep first)',
    steps: [{ op: 'remove_duplicates', keep: 'first' }],
  },
  {
    id: 'trim_spaces',
    title: 'Trim Extra Spaces',
    desc: 'Clean leading, trailing, and double spaces',
    steps: [{ op: 'trim_whitespace' }, { op: 'normalize_whitespace' }],
  },
  {
    id: 'fix_nulls',
    title: 'Fix Missing Values',
    desc: 'Convert blanks, N/A, and null text into clean empty values',
    steps: [
      { op: 'empty_to_null' },
      { op: 'normalize_null_tokens', tokens: ['N/A', 'NA', 'NULL', 'null', 'None', '-'], case_sensitive: false },
    ],
  },
  {
    id: 'remove_empty',
    title: 'Remove Blank Rows',
    desc: 'Drop rows where every cell is empty',
    steps: [{ op: 'remove_empty_rows' }],
  },
];

function describeStep(step) {
  switch (step.op) {
    case 'trim_whitespace':
      return step.columns?.length
        ? `Trim spaces in ${step.columns.join(', ')}`
        : 'Trim extra spaces (all text columns)';
    case 'normalize_whitespace':
      return 'Collapse double spaces';
    case 'empty_to_null':
      return 'Convert blank text to empty (NULL)';
    case 'normalize_null_tokens':
      return 'Standardize N/A & null tokens';
    case 'normalize_case':
      return `Change ${step.columns?.join(', ')} to ${step.case_mode}`;
    case 'remove_duplicates':
      return step.subset_columns?.length
        ? `Remove duplicate rows by ${step.subset_columns.join(', ')}`
        : 'Remove duplicate rows';
    case 'remove_empty_rows':
      return 'Remove completely blank rows';
    case 'drop_empty_columns':
      return `Drop empty column(s): ${step.columns?.join(', ')}`;
    case 'cast_column_type':
      return `Convert "${step.column}" to ${step.target_type}`;
    case 'handle_outliers':
      return `${step.action === 'remove' ? 'Remove' : step.action === 'clip' ? 'Cap' : 'Flag'} outliers in "${step.column}"`;
    default:
      return step.op;
  }
}

export function DatasetCleaningTab({ datasetId, version, isDatasetArchived }) {
  const { notifySuccess, notifyError } = useToast();
  const versionId = version?.id || '';
  const columns = (version?.schema_metadata?.columns || []).map((c) => c.name);

  const [pipeline, setPipeline] = useState([]);
  const [previewResult, setPreviewResult] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null);

  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState(null);

  // Simple custom column edit state
  const [showCustom, setShowCustom] = useState(false);
  const [customAction, setCustomAction] = useState('normalize_case');
  const [selectedCol, setSelectedCol] = useState('');
  const [caseMode, setCaseMode] = useState('title');
  const [targetType, setTargetType] = useState('DECIMAL');
  const [outlierAction, setOutlierAction] = useState('clip');

  const [runs, setRuns] = useState([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState(null);
  const { begin: beginRuns, cancel: cancelRuns } = useLatestRequest();
  const { begin: beginRunRows, cancel: cancelRunRows } = useLatestRequest();

  const [inspectedRunId, setInspectedRunId] = useState('');
  const [runRowsData, setRunRowsData] = useState(null);
  const [runRowsLoading, setRunRowsLoading] = useState(false);

  const loadRuns = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!datasetId) {
        cancelRuns();
        setRuns([]);
        setRunsLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginRuns(externalSignal);
      setRunsLoading(true);
      setRunsError(null);
      try {
        const res = await listCleaningRuns(datasetId, { limit: 20, offset: 0 }, { signal });
        if (!isCurrent()) return;
        setRuns(res.items || []);
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setRunsError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setRunsLoading(false);
        }
      }
    },
    [beginRuns, cancelRuns, datasetId],
  );

  useEffect(() => {
    setPipeline([]);
    setPreviewResult(null);
    setPreviewError(null);
    setApplyError(null);
    setInspectedRunId('');
    setRunRowsData(null);
    setRunRowsLoading(false);
    cancelRunRows();
    const controller = new AbortController();
    loadRuns({ signal: controller.signal });
    return () => controller.abort();
  }, [loadRuns, versionId, cancelRunRows]);

  const runLivePreview = useCallback(
    async (nextPipeline) => {
      if (!datasetId || !versionId || nextPipeline.length === 0) {
        setPreviewResult(null);
        setPreviewError(null);
        return;
      }
      setPreviewLoading(true);
      setPreviewError(null);
      setApplyError(null);
      try {
        const res = await previewCleaning(datasetId, versionId, { operations: nextPipeline });
        setPreviewResult(res);
      } catch (err) {
        setPreviewResult(null);
        setPreviewError(err);
      } finally {
        setPreviewLoading(false);
      }
    },
    [datasetId, versionId],
  );

  const handleQuickFix = async (preset) => {
    if (isDatasetArchived || previewLoading || applying) return;
    const next = [...preset.steps];
    setPipeline(next);
    await runLivePreview(next);
  };

  const handleAddCustomEdit = async () => {
    const col = selectedCol || columns[0];
    if (!col) return;
    let step = null;
    if (customAction === 'normalize_case') {
      step = { op: 'normalize_case', columns: [col], case_mode: caseMode };
    } else if (customAction === 'cast_column_type') {
      step = { op: 'cast_column_type', column: col, target_type: targetType, mode: 'safe' };
    } else if (customAction === 'handle_outliers') {
      step = { op: 'handle_outliers', column: col, method: 'iqr', action: outlierAction, iqr_multiplier: 1.5 };
    } else if (customAction === 'drop_empty_columns') {
      step = { op: 'drop_empty_columns', columns: [col] };
    }
    if (!step) return;
    const next = [...pipeline, step];
    setPipeline(next);
    await runLivePreview(next);
  };

  const handleRemoveStep = async (index) => {
    const next = pipeline.filter((_, i) => i !== index);
    setPipeline(next);
    await runLivePreview(next);
  };

  const handleApplyNow = async () => {
    if (!datasetId || !versionId || pipeline.length === 0 || applying) return;
    setApplying(true);
    setApplyError(null);
    try {
      const run = await applyCleaning(datasetId, versionId, { operations: pipeline });
      notifySuccess(
        'Edits Saved Safely',
        `Cleaned data saved (${formatNumber(run.output_row_count)} rows). Original CSV stays untouched.`,
      );
      setPipeline([]);
      setPreviewResult(null);
      await loadRuns();
      if (run?.id) {
        inspectCleanedRows(run.id);
      }
    } catch (err) {
      setApplyError(err);
      notifyError('Could Not Save Edits', err.message);
    } finally {
      setApplying(false);
    }
  };

  const inspectCleanedRows = async (runId) => {
    const { signal, isCurrent, cleanup } = beginRunRows();
    setInspectedRunId(runId);
    setRunRowsLoading(true);
    try {
      const data = await getCleaningRunRows(datasetId, runId, { limit: 15, offset: 0 }, { signal });
      if (isCurrent()) {
        setRunRowsData(data);
      }
    } catch (err) {
      if (isCurrent() && !isCanceledError(err)) {
        notifyError('Unable to Load Rows', err.message);
      }
    } finally {
      cleanup();
      if (isCurrent()) {
        setRunRowsLoading(false);
      }
    }
  };

  if (!version) {
    return (
      <EmptyState
        title="No Data Yet"
        description="Upload a CSV file first to start editing and cleaning."
      />
    );
  }

  return (
    <div className="d-flex flex-column gap-4">
      {/* 1-Click Quick Fixes */}
      <div className="surface-card p-4">
        <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
          <div>
            <h2 className="h6 fw-bold mb-1">1-Click Quick Clean (v{version.version_number})</h2>
            <p className="text-secondary small mb-0">
              Pick a fix to preview the exact impact immediately. Your original CSV is never overwritten.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-outline-secondary btn-sm"
            onClick={() => setShowCustom((prev) => !prev)}
          >
            {showCustom ? 'Hide Column Edits ▲' : 'Custom Column Edit ▼'}
          </button>
        </div>

        <div className="row g-2">
          {QUICK_FIX_PRESETS.map((preset) => (
            <div key={preset.id} className="col-md-6 col-xl-4">
              <button
                type="button"
                className="project-card w-100 text-start p-3"
                style={{ cursor: isDatasetArchived ? 'not-allowed' : 'pointer' }}
                disabled={isDatasetArchived || previewLoading || applying}
                onClick={() => handleQuickFix(preset)}
              >
                <div className="d-flex justify-content-between align-items-center gap-2 mb-1">
                  <span className="fw-bold text-dark small">{preset.title}</span>
                  {preset.badge && <span className="role-chip role-chip--editor">{preset.badge}</span>}
                </div>
                <span className="text-secondary" style={{ fontSize: '0.78rem' }}>
                  {preset.desc}
                </span>
              </button>
            </div>
          ))}
        </div>

        {/* Simple Column-Level Edit */}
        {showCustom && columns.length > 0 && (
          <div className="mt-3 pt-3 border-top">
            <div className="small fw-bold mb-2">Edit a Specific Column</div>
            <div className="row g-2 align-items-end">
              <div className="col-md-3">
                <label htmlFor="simple-col-select" className="form-label small fw-semibold">
                  Column
                </label>
                <select
                  id="simple-col-select"
                  className="form-select form-select-sm"
                  value={selectedCol || columns[0] || ''}
                  onChange={(e) => setSelectedCol(e.target.value)}
                >
                  {columns.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-md-4">
                <label htmlFor="simple-action-select" className="form-label small fw-semibold">
                  Action
                </label>
                <select
                  id="simple-action-select"
                  className="form-select form-select-sm"
                  value={customAction}
                  onChange={(e) => setCustomAction(e.target.value)}
                >
                  <option value="normalize_case">Change text case</option>
                  <option value="cast_column_type">Change column type</option>
                  <option value="handle_outliers">Fix numeric outliers</option>
                  <option value="drop_empty_columns">Remove if completely empty</option>
                </select>
              </div>
              {customAction === 'normalize_case' && (
                <div className="col-md-3">
                  <label htmlFor="simple-case-mode" className="form-label small fw-semibold">
                    Format
                  </label>
                  <select
                    id="simple-case-mode"
                    className="form-select form-select-sm"
                    value={caseMode}
                    onChange={(e) => setCaseMode(e.target.value)}
                  >
                    <option value="title">Title Case</option>
                    <option value="lower">lowercase</option>
                    <option value="upper">UPPERCASE</option>
                  </select>
                </div>
              )}
              {customAction === 'cast_column_type' && (
                <div className="col-md-3">
                  <label htmlFor="simple-type-mode" className="form-label small fw-semibold">
                    Convert To
                  </label>
                  <select
                    id="simple-type-mode"
                    className="form-select form-select-sm"
                    value={targetType}
                    onChange={(e) => setTargetType(e.target.value)}
                  >
                    <option value="DECIMAL">Number (Decimal)</option>
                    <option value="INTEGER">Whole Number</option>
                    <option value="DATE">Date</option>
                    <option value="BOOLEAN">True / False</option>
                    <option value="TEXT">Text</option>
                  </select>
                </div>
              )}
              {customAction === 'handle_outliers' && (
                <div className="col-md-3">
                  <label htmlFor="simple-outlier-mode" className="form-label small fw-semibold">
                    How
                  </label>
                  <select
                    id="simple-outlier-mode"
                    className="form-select form-select-sm"
                    value={outlierAction}
                    onChange={(e) => setOutlierAction(e.target.value)}
                  >
                    <option value="clip">Cap extreme values</option>
                    <option value="flag">Add flag column</option>
                    <option value="remove">Remove outlier rows</option>
                  </select>
                </div>
              )}
              <div className="col-md-2 d-grid">
                <button
                  type="button"
                  className="btn btn-teal btn-sm"
                  disabled={isDatasetArchived || previewLoading || applying}
                  onClick={handleAddCustomEdit}
                >
                  + Add &amp; Preview
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Active Steps + Single Apply Button */}
        {pipeline.length > 0 && (
          <div className="mt-4 pt-3 border-top">
            <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
              <div className="small fw-bold text-dark">
                Selected Edits ({pipeline.length})
              </div>
              <div className="d-flex gap-2">
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  onClick={() => {
                    setPipeline([]);
                    setPreviewResult(null);
                    setPreviewError(null);
                  }}
                >
                  Clear
                </button>
                <button
                  type="button"
                  className="btn btn-teal btn-sm"
                  disabled={!previewResult?.summary?.safe_to_apply || applying || previewLoading || isDatasetArchived}
                  onClick={handleApplyNow}
                >
                  {applying ? 'Saving Changes...' : 'Apply Changes'}
                </button>
              </div>
            </div>

            <div className="d-flex flex-wrap gap-2">
              {pipeline.map((step, idx) => (
                <span
                  key={`${step.op}-${idx}`}
                  className="d-inline-flex align-items-center gap-2 px-3 py-1 rounded-pill surface-subtle small fw-medium"
                >
                  <span>{describeStep(step)}</span>
                  <button
                    type="button"
                    className="btn-close"
                    style={{ fontSize: '0.55rem' }}
                    aria-label={`Remove ${describeStep(step)}`}
                    onClick={() => handleRemoveStep(idx)}
                  />
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      <ErrorAlert title="Edit Preview Error" error={previewError || applyError} />

      {/* Live Preview Impact */}
      {previewLoading && (
        <div className="surface-card p-3 small text-secondary">
          Simulating edits on backend...
        </div>
      )}

      {previewResult && !previewLoading && (
        <div className="surface-card p-4">
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
            <div>
              <h3 className="h6 fw-bold mb-0">Preview Before Saving</h3>
              <div className="small text-secondary">
                {formatNumber(previewResult.summary.before_rows)} &rarr;{' '}
                <strong>{formatNumber(previewResult.summary.after_rows)} rows</strong> &middot;{' '}
                <strong>{formatNumber(previewResult.summary.cells_modified)}</strong> cells updated &middot;{' '}
                <strong>{formatNumber(previewResult.summary.duplicates_removed)}</strong> duplicates removed
              </div>
            </div>
            <button
              type="button"
              className="btn btn-teal btn-sm"
              disabled={!previewResult.summary.safe_to_apply || applying || isDatasetArchived}
              onClick={handleApplyNow}
            >
              {applying ? 'Saving...' : 'Apply & Save'}
            </button>
          </div>

          {previewResult.summary.errors?.length > 0 && (
            <div className="alert alert-danger small mb-3">
              {previewResult.summary.errors.join(' · ')}
            </div>
          )}

          {previewResult.sample_rows?.length > 0 && (
            <div className="table-scroll-container">
              <table className="table table-sm table-striped align-middle mb-0 small">
                <thead className="table-light">
                  <tr>
                    {(previewResult.output_schema || []).map((c) => (
                      <th key={c.name} className="text-nowrap">{c.name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {previewResult.sample_rows.slice(0, 8).map((r, idx) => (
                    <tr key={idx}>
                      {(previewResult.output_schema || []).map((c) => (
                        <td key={c.name} className="text-nowrap">
                          {r[c.name] === null ? <span className="text-muted">—</span> : String(r[c.name])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Saved Edit History */}
      <div>
        <h3 className="h6 fw-bold mb-2">Saved Edit History</h3>
        <ErrorAlert error={runsError} onRetry={() => loadRuns()} />
        <DataTable
          loading={runsLoading}
          rows={runs}
          emptyTitle="No edits saved yet"
          emptyDescription="Click any Quick Clean card above to preview and save your first cleaned version."
          columns={[
            {
              key: 'status',
              label: 'Status',
              render: (r) => <StatusBadge status={r.status} label={r.status} />,
            },
            {
              key: 'impact',
              label: 'Changes Applied',
              render: (r) =>
                r.cleaning_summary
                  ? `${formatNumber(r.cleaning_summary.before_rows)} → ${formatNumber(r.cleaning_summary.after_rows)} rows · ${formatNumber(r.cleaning_summary.cells_modified)} cells updated`
                  : r.error_message || '—',
            },
            {
              key: 'created_at',
              label: 'Saved At',
              render: (r) => formatDateTime(r.created_at),
            },
            {
              key: 'actions',
              label: 'Preview',
              headerClassName: 'text-end',
              cellClassName: 'text-end',
              render: (r) =>
                r.status === 'COMPLETED' && (
                  <button
                    type="button"
                    className="btn btn-outline-primary btn-sm"
                    onClick={() => inspectCleanedRows(r.id)}
                  >
                    View Data
                  </button>
                ),
            },
          ]}
        />
      </div>

      {inspectedRunId && (
        <div className="surface-card p-3">
          <div className="d-flex justify-content-between align-items-center mb-2">
            <h4 className="h6 fw-bold mb-0">Cleaned Data Sample</h4>
            <button
              type="button"
              className="btn-close btn-sm"
              aria-label="Close sample rows"
              onClick={() => {
                setInspectedRunId('');
                setRunRowsData(null);
              }}
            />
          </div>
          {runRowsLoading ? (
            <span className="small text-secondary">Loading sample rows...</span>
          ) : (
            runRowsData && (
              <div className="table-scroll-container">
                <table className="table table-sm table-striped mb-0 small">
                  <thead className="table-light">
                    <tr>
                      {(runRowsData.columns || []).map((col) => (
                        <th key={col}>{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(runRowsData.rows || []).map((row, idx) => (
                      <tr key={idx}>
                        {(runRowsData.columns || []).map((col) => (
                          <td key={col}>
                            {row[col] === null ? <span className="text-muted">—</span> : String(row[col])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}
