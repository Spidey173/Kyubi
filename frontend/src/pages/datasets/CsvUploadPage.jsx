import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import {
  listProjectDatasets,
  previewDatasetCsv,
  uploadDatasetCsv,
} from '../../api/datasetsApi';
import { promoteVersion } from '../../api/lifecycleApi';
import { getProject } from '../../api/projectsApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { StatusBadge } from '../../components/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatBytes, formatNumber } from '../../utils/formatters';

const CLIENT_MAX_FILE_BYTES = 50 * 1024 * 1024;

export function CsvUploadPage() {
  const { projectId } = useParams();
  const [searchParams] = useSearchParams();
  const initialDatasetId = searchParams.get('datasetId') || '';

  const { canEditProject } = useAuth();
  const { selectProject, selectWorkspace } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const fileInputRef = useRef(null);
  const { begin: beginPreview, cancel: cancelPreview } = useLatestRequest();

  const [project, setProject] = useState(null);
  const [projectLoadError, setProjectLoadError] = useState(null);
  const [existingDatasets, setExistingDatasets] = useState([]);
  const [targetMode, setTargetMode] = useState(initialDatasetId ? 'version' : 'new');
  const [targetDatasetId, setTargetDatasetId] = useState(initialDatasetId);
  const [datasetName, setDatasetName] = useState('');
  const [datasetDescription, setDatasetDescription] = useState('');

  const [showAdvanced, setShowAdvanced] = useState(Boolean(initialDatasetId));
  const [encodingOverride, setEncodingOverride] = useState('');
  const [delimiterOverride, setDelimiterOverride] = useState('');
  const [hasHeaderOverride, setHasHeaderOverride] = useState('');
  const [autoActivate, setAutoActivate] = useState(true);

  const [selectedFile, setSelectedFile] = useState(null);
  const [clientFileError, setClientFileError] = useState(null);
  const [dragging, setDragging] = useState(false);

  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [previewData, setPreviewData] = useState(null);

  const [uploading, setUploading] = useState(false);
  const [uploadProgressPct, setUploadProgressPct] = useState(0);
  const [uploadError, setUploadError] = useState(null);
  const [uploadOutcome, setUploadOutcome] = useState(null);
  const [activated, setActivated] = useState(false);

  const canUpload = projectId ? canEditProject(projectId) : false;

  useEffect(() => {
    if (!projectId) return undefined;
    selectProject(projectId);
    setProjectLoadError(null);
    const controller = new AbortController();
    Promise.all([
      getProject(projectId, { signal: controller.signal }),
      listProjectDatasets(projectId, { status: 'active', limit: 100, offset: 0 }, { signal: controller.signal }),
    ])
      .then(([projRes, dsRes]) => {
        if (controller.signal.aborted) return;
        setProject(projRes);
        if (projRes?.workspace_id) {
          selectWorkspace(projRes.workspace_id);
        }
        setExistingDatasets(dsRes.items || []);
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) {
          setProjectLoadError(err);
        }
      });
    return () => {
      controller.abort();
      cancelPreview();
    };
  }, [projectId, selectProject, selectWorkspace, cancelPreview]);

  const runPreview = useCallback(
    async (file, overrides = {}) => {
      if (!file || !projectId) return;
      const { signal, isCurrent, cleanup } = beginPreview();
      setPreviewing(true);
      setPreviewError(null);
      setPreviewData(null);
      try {
        const fd = new FormData();
        fd.append('file', file);
        const enc = overrides.encoding ?? encodingOverride;
        const delim = overrides.delimiter ?? delimiterOverride;
        const hdr = overrides.hasHeader ?? hasHeaderOverride;
        if (enc) fd.append('encoding', enc);
        if (delim) fd.append('delimiter', delim);
        if (hdr === 'true' || hdr === 'false') fd.append('has_header', hdr);

        const data = await previewDatasetCsv(projectId, fd, { signal });
        if (isCurrent()) {
          setPreviewData(data);
        }
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setPreviewError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setPreviewing(false);
        }
      }
    },
    [beginPreview, projectId, encodingOverride, delimiterOverride, hasHeaderOverride],
  );

  const handleFileChosen = useCallback(
    (file) => {
      cancelPreview();
      setPreviewData(null);
      setPreviewError(null);
      setUploadError(null);
      setUploadOutcome(null);
      setActivated(false);
      if (!file) {
        setSelectedFile(null);
        setClientFileError(null);
        return;
      }
      if (!file.name.toLowerCase().endsWith('.csv')) {
        setSelectedFile(null);
        setClientFileError('Please choose a .csv file.');
        return;
      }
      if (file.size === 0) {
        setSelectedFile(null);
        setClientFileError('This CSV file is empty (0 bytes).');
        return;
      }
      if (file.size > CLIENT_MAX_FILE_BYTES) {
        setSelectedFile(null);
        setClientFileError(`File is larger than ${formatBytes(CLIENT_MAX_FILE_BYTES)}.`);
        return;
      }
      setClientFileError(null);
      setSelectedFile(file);
      const prettyName = file.name
        .replace(/\.csv$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim()
        .slice(0, 120);
      setDatasetName((prev) => prev || prettyName);
      // Automatically inspect the CSV immediately on selection
      runPreview(file);
    },
    [cancelPreview, runPreview],
  );

  const handleUploadSubmit = async (e) => {
    e.preventDefault();
    if (!selectedFile || !projectId || uploading) return;
    if (targetMode === 'new' && datasetName.trim().length < 2) {
      setUploadError({ message: 'Please enter a dataset name (at least 2 characters).' });
      return;
    }
    if (targetMode === 'version' && !targetDatasetId) {
      setUploadError({ message: 'Please select which existing dataset to update.' });
      return;
    }

    setUploading(true);
    setUploadProgressPct(0);
    setUploadError(null);
    setActivated(false);
    try {
      const fd = new FormData();
      fd.append('file', selectedFile);
      if (encodingOverride) fd.append('encoding', encodingOverride);
      if (delimiterOverride) fd.append('delimiter', delimiterOverride);
      if (hasHeaderOverride === 'true' || hasHeaderOverride === 'false') {
        fd.append('has_header', hasHeaderOverride);
      }
      if (targetMode === 'version') {
        fd.append('dataset_id', targetDatasetId);
      } else {
        fd.append('name', datasetName.trim());
        if (datasetDescription.trim()) {
          fd.append('description', datasetDescription.trim());
        }
      }

      const outcome = await uploadDatasetCsv(projectId, fd, {
        onUploadProgress: (evt) => {
          if (evt.total) {
            setUploadProgressPct(Math.min(95, Math.round((evt.loaded / evt.total) * 100)));
          }
        },
      });

      let isNowActive = outcome.version.lifecycle_status === 'ACTIVE';
      if (autoActivate && !isNowActive) {
        try {
          await promoteVersion(outcome.dataset.id, outcome.version.id, {
            reason: 'Auto-activated on CSV upload',
          });
          isNowActive = true;
        } catch {
          // Non-fatal: upload succeeded even if promotion needs manual action
        }
      }

      setUploadProgressPct(100);
      setActivated(isNowActive);
      setUploadOutcome(outcome);
      notifySuccess(
        'CSV Uploaded & Ready',
        `"${outcome.dataset.name}" (v${outcome.version.version_number}) is ready for analytics and dashboards.`,
      );
    } catch (err) {
      setUploadError(err);
      notifyError('CSV Upload Failed', err.message);
    } finally {
      setUploading(false);
    }
  };

  const resetForm = () => {
    setSelectedFile(null);
    setPreviewData(null);
    setPreviewError(null);
    setUploadOutcome(null);
    setUploadError(null);
    setDatasetName('');
    setDatasetDescription('');
    setActivated(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const previewSchema = previewData?.schema || previewData?.detected_schema || [];
  const canSubmit =
    Boolean(selectedFile) &&
    !uploading &&
    !previewing &&
    (previewData ? previewData.can_import : true) &&
    (targetMode === 'version' ? Boolean(targetDatasetId) : datasetName.trim().length >= 2);

  return (
    <div className="container-fluid px-0" style={{ maxWidth: '980px' }}>
      <Breadcrumbs
        items={[
          { label: 'Projects', to: '/projects' },
          ...(project ? [{ label: project.name, to: `/projects/${project.id}` }] : []),
          { label: 'Datasets', to: `/projects/${projectId}/datasets` },
          { label: 'Upload CSV' },
        ]}
      />

      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
        <div>
          <h1 className="h4 fw-bold mb-1">Upload CSV Dataset</h1>
          <p className="text-secondary small mb-0">
            Drop a CSV file, check the quick preview, and upload in one click.
          </p>
        </div>
        <Link to={`/projects/${projectId}/datasets`} className="btn btn-outline-secondary btn-sm">
          &larr; Back to Datasets
        </Link>
      </div>

      <ErrorAlert title="Project Access Error" error={projectLoadError} />

      {!canUpload ? (
        <div className="readonly-notice-banner" role="status">
          <span className="fw-bold">READ-ONLY</span>
          <span>
            Only <strong>Admin</strong> and <strong>Editor</strong> roles can upload CSV files to this project.
          </span>
        </div>
      ) : uploadOutcome ? (
        <div className="surface-card p-4">
          <div className="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
            <div>
              <span className="status-pill status-pill--ok mb-2">Upload Complete</span>
              <h2 className="h5 fw-bold mb-1">{uploadOutcome.dataset.name}</h2>
              <p className="text-secondary small mb-0">
                Version v{uploadOutcome.version.version_number} ({uploadOutcome.version.original_filename}) &middot;{' '}
                {formatNumber(uploadOutcome.version.row_count)} rows &times;{' '}
                {formatNumber(uploadOutcome.version.column_count)} columns
                {activated ? ' · Active & live for dashboards' : ''}
              </p>
            </div>
            <StatusBadge status={activated ? 'active' : uploadOutcome.version.lifecycle_status} label={activated ? 'ACTIVE' : uploadOutcome.version.lifecycle_status} />
          </div>

          <div className="d-flex flex-wrap gap-2 pt-3 border-top">
            <Link
              to={`/datasets/${uploadOutcome.dataset.id}/cleaning`}
              className="btn btn-teal btn-sm"
            >
              Edit &amp; Clean Data
            </Link>
            <Link
              to={`/projects/${projectId}/dashboards`}
              className="btn btn-accent-soft btn-sm"
            >
              Open Dashboards
            </Link>
            <Link
              to={`/datasets/${uploadOutcome.dataset.id}`}
              className="btn btn-outline-secondary btn-sm"
            >
              View Dataset Details
            </Link>
            <button type="button" className="btn btn-outline-secondary btn-sm ms-auto" onClick={resetForm}>
              + Upload Another CSV
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleUploadSubmit} className="d-flex flex-column gap-3">
          {/* Main Dropzone Card */}
          <div className="surface-card p-4">
            <div
              className={`upload-dropzone ${dragging ? 'is-dragging' : ''}`}
              role="button"
              tabIndex={0}
              aria-label="Select or drop a CSV file"
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                handleFileChosen(e.dataTransfer?.files?.[0] || null);
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                className="d-none"
                aria-label="CSV file input"
                onChange={(e) => handleFileChosen(e.target.files?.[0] || null)}
              />

              {selectedFile ? (
                <div className="d-flex flex-column align-items-center gap-1">
                  <span className="status-pill status-pill--info mb-1">CSV Selected</span>
                  <div className="fw-bold text-dark fs-6">{selectedFile.name}</div>
                  <div className="small text-secondary">
                    {formatBytes(selectedFile.size)} &middot; Click or drop another file to replace
                  </div>
                </div>
              ) : (
                <div className="py-2">
                  <div className="fw-bold fs-6 text-dark mb-1">
                    Drop your CSV file here, or click to browse
                  </div>
                  <div className="small text-secondary">
                    Works with any CSV (comma, semicolon, tab, or pipe) up to 50 MB
                  </div>
                </div>
              )}
            </div>

            {clientFileError && (
              <div className="alert alert-danger small mt-3 mb-0" role="alert">
                {clientFileError}
              </div>
            )}

            {/* Simple Name Input + Primary Upload Action */}
            <div className="row g-3 mt-3 align-items-end">
              {targetMode === 'new' ? (
                <div className="col-md-7">
                  <label className="form-label small fw-semibold" htmlFor="upload-dataset-name">
                    Dataset Name <span className="text-danger">*</span>
                  </label>
                  <input
                    id="upload-dataset-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={150}
                    className="form-control"
                    placeholder="e.g. Q1 Sales Report"
                    value={datasetName}
                    onChange={(e) => setDatasetName(e.target.value)}
                  />
                </div>
              ) : (
                <div className="col-md-7">
                  <label className="form-label small fw-semibold" htmlFor="upload-existing-ds">
                    Update Existing Dataset <span className="text-danger">*</span>
                  </label>
                  <select
                    id="upload-existing-ds"
                    required
                    className="form-select"
                    value={targetDatasetId}
                    onChange={(e) => setTargetDatasetId(e.target.value)}
                  >
                    <option value="">Choose a dataset...</option>
                    {existingDatasets.map((ds) => (
                      <option key={ds.id} value={ds.id}>
                        {ds.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="col-md-5 d-grid">
                <button type="submit" className="btn btn-teal py-2" disabled={!canSubmit}>
                  {uploading
                    ? `Uploading... ${uploadProgressPct}%`
                    : autoActivate
                    ? 'Upload & Activate CSV'
                    : 'Upload CSV'}
                </button>
              </div>
            </div>

            {uploading && (
              <div className="mt-3">
                <div className="progress" style={{ height: '8px' }}>
                  <div
                    className="progress-bar bg-success"
                    style={{ width: `${uploadProgressPct}%` }}
                  />
                </div>
              </div>
            )}

            <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mt-3 pt-3 border-top">
              <div className="form-check form-switch mb-0">
                <input
                  id="auto-activate-switch"
                  type="checkbox"
                  className="form-check-input"
                  checked={autoActivate}
                  onChange={(e) => setAutoActivate(e.target.checked)}
                />
                <label className="form-check-label small text-secondary" htmlFor="auto-activate-switch">
                  Make active immediately for Analytics &amp; Dashboards
                </label>
              </div>

              <button
                type="button"
                className="btn btn-link btn-sm text-decoration-none p-0 fw-medium"
                onClick={() => setShowAdvanced((prev) => !prev)}
              >
                {showAdvanced ? 'Hide advanced options ▲' : 'Advanced options (update version, delimiter) ▼'}
              </button>
            </div>

            {showAdvanced && (
              <div className="row g-3 mt-2 pt-3 border-top">
                <div className="col-md-4">
                  <label className="form-label small fw-semibold" htmlFor="upload-target-mode">
                    Upload Mode
                  </label>
                  <select
                    id="upload-target-mode"
                    className="form-select form-select-sm"
                    value={targetMode}
                    onChange={(e) => setTargetMode(e.target.value)}
                  >
                    <option value="new">Create new dataset</option>
                    <option value="version">Add new version to existing dataset</option>
                  </select>
                </div>
                {targetMode === 'new' && (
                  <div className="col-md-8">
                    <label className="form-label small fw-semibold" htmlFor="upload-dataset-desc">
                      Description (optional)
                    </label>
                    <input
                      id="upload-dataset-desc"
                      type="text"
                      maxLength={2000}
                      className="form-control form-control-sm"
                      placeholder="Short note about this dataset"
                      value={datasetDescription}
                      onChange={(e) => setDatasetDescription(e.target.value)}
                    />
                  </div>
                )}
                <div className="col-md-4">
                  <label className="form-label small fw-semibold" htmlFor="upload-encoding">
                    Encoding
                  </label>
                  <select
                    id="upload-encoding"
                    className="form-select form-select-sm"
                    value={encodingOverride}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEncodingOverride(val);
                      if (selectedFile) runPreview(selectedFile, { encoding: val });
                    }}
                  >
                    <option value="">Auto-detect</option>
                    <option value="utf-8">UTF-8</option>
                    <option value="utf-8-sig">UTF-8 with BOM</option>
                    <option value="cp1252">Windows CP1252</option>
                  </select>
                </div>
                <div className="col-md-4">
                  <label className="form-label small fw-semibold" htmlFor="upload-delimiter">
                    Delimiter
                  </label>
                  <select
                    id="upload-delimiter"
                    className="form-select form-select-sm"
                    value={delimiterOverride}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDelimiterOverride(val);
                      if (selectedFile) runPreview(selectedFile, { delimiter: val });
                    }}
                  >
                    <option value="">Auto-detect</option>
                    <option value=",">Comma (,)</option>
                    <option value=";">Semicolon (;)</option>
                    <option value={'\t'}>Tab (\t)</option>
                    <option value="|">Pipe (|)</option>
                  </select>
                </div>
                <div className="col-md-4">
                  <label className="form-label small fw-semibold" htmlFor="upload-has-header">
                    Header Row
                  </label>
                  <select
                    id="upload-has-header"
                    className="form-select form-select-sm"
                    value={hasHeaderOverride}
                    onChange={(e) => {
                      const val = e.target.value;
                      setHasHeaderOverride(val);
                      if (selectedFile) runPreview(selectedFile, { hasHeader: val });
                    }}
                  >
                    <option value="">Auto-detect</option>
                    <option value="true">First row is header</option>
                    <option value="false">No header row</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          <ErrorAlert title="Preview Error" error={previewError} />
          <ErrorAlert title="Upload Failed" error={uploadError} />

          {/* Automatic Live Preview */}
          {previewing && (
            <div className="surface-card p-3">
              <LoadingSpinner label="Checking CSV columns and sample rows..." />
            </div>
          )}

          {previewData && (
            <div className="surface-card p-4">
              <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                <div>
                  <h2 className="h6 fw-bold mb-0">Live Data Preview</h2>
                  <div className="small text-secondary">
                    {previewData.column_count} columns &middot; {previewData.row_count_sampled} sample rows inspected &middot;{' '}
                    {previewData.detected_encoding}
                  </div>
                </div>
                <StatusBadge
                  status={previewData.can_import ? 'ok' : 'error'}
                  label={previewData.can_import ? 'Ready to Upload' : 'Fix Errors First'}
                />
              </div>

              {previewData.errors?.length > 0 && (
                <div className="alert alert-danger small" role="alert">
                  <strong>Blocking Errors:</strong>
                  <ul className="mb-0 mt-1 ps-3">
                    {previewData.errors.map((err, idx) => (
                      <li key={idx}>{err.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {previewData.warnings?.length > 0 && (
                <div className="alert alert-warning small" role="status">
                  {previewData.warnings.map((w) => w.message).join(' · ')}
                </div>
              )}

              {previewData.sample_rows?.length > 0 && (
                <div className="table-scroll-container">
                  <table className="table table-sm table-striped align-middle mb-0 small">
                    <thead className="table-light">
                      <tr>
                        {previewSchema.map((c) => (
                          <th key={c.name} className="text-nowrap">
                            <div>{c.name}</div>
                            <span className="fw-normal text-muted" style={{ fontSize: '0.68rem' }}>
                              {c.inferred_type}
                            </span>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewData.sample_rows.slice(0, 6).map((row, idx) => (
                        <tr key={idx}>
                          {previewSchema.map((c) => (
                            <td key={c.name} className="text-nowrap">
                              {row[c.name] ?? <span className="text-muted">—</span>}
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
        </form>
      )}
    </div>
  );
}
