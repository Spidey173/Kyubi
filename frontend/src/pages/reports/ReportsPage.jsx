import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { listCleaningRuns } from '../../api/cleaningApi';
import { listProjectDashboards } from '../../api/dashboardsApi';
import { listDatasetVersions, listProjectDatasets } from '../../api/datasetsApi';
import {
  cancelExportJob,
  cleanupExpiredExports,
  createDashboardExport,
  createDatasetExport,
  downloadExportArtifact,
  listProjectExports,
  listReportAuditEvents,
  previewDatasetExport,
} from '../../api/exportsApi';
import { getProject } from '../../api/projectsApi';
import { listWorkspaceProjects } from '../../api/workspacesApi';
import { FilterBuilder } from '../../components/analytics/FilterBuilder';
import {
  buildFilterGroupPayload,
  createEmptyFilterDraft,
} from '../../utils/filterHelpers';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { StatusBadge } from '../../components/StatusBadge';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { triggerBlobDownload } from '../../utils/download';
import { formatBytes, formatDateTime, shortDigest } from '../../utils/formatters';

const REPORT_TYPES = [
  { value: 'overview', label: 'Dataset Overview' },
  { value: 'numeric', label: 'Numeric Summary' },
  { value: 'categorical', label: 'Categorical Breakdown' },
  { value: 'grouped_aggregation', label: 'Grouped Aggregation' },
  { value: 'trend', label: 'Time Trend' },
  { value: 'correlation', label: 'Correlation Matrix' },
  { value: 'distribution', label: 'Distribution Histogram' },
  { value: 'outliers', label: 'Outlier Summary' },
  { value: 'relationships', label: 'Relationship Discovery' },
  { value: 'quality', label: 'Data Quality Report' },
  { value: 'version_comparison', label: 'Version Comparison' },
];

const ACTIVE_POLL_STATUSES = new Set(['PENDING', 'PROCESSING']);

export function ReportsPage() {
  const { projectId: routeProjectId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { activeWorkspaceId, activeProjectId, selectProject, workspaceEpoch } = useWorkspaceContext();
  const { notifySuccess, notifyError, notifyInfo } = useToast();

  const resolvedProjectId = routeProjectId || activeProjectId || '';
  const initialDashboardParam = searchParams.get('dashboardId') || '';

  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [datasets, setDatasets] = useState([]);
  const [dashboards, setDashboards] = useState([]);
  const [versions, setVersions] = useState([]);
  const [cleaningRuns, setCleaningRuns] = useState([]);

  const [activeTab, setActiveTab] = useState(initialDashboardParam ? 'dashboard_export' : 'dataset_export');

  // Dataset export state
  const [dsId, setDsId] = useState(searchParams.get('datasetId') || '');
  const [verId, setVerId] = useState(searchParams.get('versionId') || '');
  const [cleanId, setCleanId] = useState('');
  const [exportScope, setExportScope] = useState('dataset_rows');
  const [exportFormat, setExportFormat] = useState('csv');
  const [selectedColumns, setSelectedColumns] = useState([]);
  const [filterDraft, setFilterDraft] = useState(() => createEmptyFilterDraft());
  const [sortBy, setSortBy] = useState('');
  const [sortOrder, setSortOrder] = useState('asc');
  const [rowLimit, setRowLimit] = useState('');
  const [reportTitle, setReportTitle] = useState('');
  const [preferAsync, setPreferAsync] = useState(false);

  // Analytical report options
  const [reportType, setReportType] = useState('overview');
  const [catCol, setCatCol] = useState('');
  const [distCol, setDistCol] = useState('');
  const [dateCol, setDateCol] = useState('');
  const [granularity, setGranularity] = useState('month');
  const [targetVerId, setTargetVerId] = useState('');
  const [groupCol, setGroupCol] = useState('');
  const [metricFn, setMetricFn] = useState('COUNT');
  const [metricCol, setMetricCol] = useState('');

  const [previewEstimate, setPreviewEstimate] = useState(null);

  // Dashboard export state
  const [dashId, setDashId] = useState(initialDashboardParam);
  const [dashFormat, setDashFormat] = useState('pdf');
  const [dashSnapshot, setDashSnapshot] = useState('auto');
  const [dashOrientation, setDashOrientation] = useState('landscape');
  const [dashTitle, setDashTitle] = useState('');
  const [dashIncludeMeta, setDashIncludeMeta] = useState(true);

  // Jobs & audit state
  const [jobs, setJobs] = useState({ items: [], total: 0, limit: 20, offset: 0 });
  const [jobStatusFilter, setJobStatusFilter] = useState('');
  const [jobTypeFilter, setJobTypeFilter] = useState('');
  const [jobOffset, setJobOffset] = useState(0);

  const [auditEvents, setAuditEvents] = useState({ items: [], total: 0, limit: 20, offset: 0 });
  const [auditError, setAuditError] = useState(null);

  const [busyAction, setBusyAction] = useState('');
  const [downloadingId, setDownloadingId] = useState('');
  const [error, setError] = useState(null);
  const { begin: beginJobs, cancel: cancelJobs } = useLatestRequest();
  const { begin: beginAudit, cancel: cancelAudit } = useLatestRequest();

  useEffect(() => {
    if (routeProjectId) selectProject(routeProjectId);
  }, [routeProjectId, selectProject]);

  useEffect(() => {
    if (!activeWorkspaceId) {
      setProjects([]);
      return undefined;
    }
    const controller = new AbortController();
    listWorkspaceProjects(activeWorkspaceId, { limit: 100, offset: 0 }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setProjects(res.items || []);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) {
          setProjects([]);
        }
      });
    return () => controller.abort();
  }, [activeWorkspaceId, workspaceEpoch]);

  useEffect(() => {
    if (!resolvedProjectId) return undefined;
    const controller = new AbortController();
    Promise.all([
      getProject(resolvedProjectId, { signal: controller.signal }),
      listProjectDatasets(resolvedProjectId, { limit: 100, offset: 0 }, { signal: controller.signal }),
      listProjectDashboards(resolvedProjectId, { limit: 100, offset: 0 }, { signal: controller.signal }),
    ])
      .then(([projRes, dsRes, dashRes]) => {
        if (controller.signal.aborted) return;
        setProject(projRes);
        const dsItems = dsRes.items || [];
        const dashItems = dashRes.items || [];
        setDatasets(dsItems);
        setDashboards(dashItems);
        setDsId((prev) => (prev && dsItems.some((d) => d.id === prev) ? prev : dsItems[0]?.id || ''));
        setDashId((prev) => (prev && dashItems.some((d) => d.id === prev) ? prev : dashItems[0]?.id || ''));
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) setError(err);
      });
    return () => controller.abort();
  }, [resolvedProjectId]);

  useEffect(() => {
    if (!dsId) {
      setVersions([]);
      setCleaningRuns([]);
      setVerId('');
      return undefined;
    }
    const controller = new AbortController();
    Promise.all([
      listDatasetVersions(dsId, { limit: 50, offset: 0 }, { signal: controller.signal }),
      listCleaningRuns(dsId, { limit: 50, offset: 0 }, { signal: controller.signal }),
    ])
      .then(([verRes, cleanRes]) => {
        if (controller.signal.aborted) return;
        const completed = (verRes.items || []).filter(
          (v) => String(v.processing_status).toUpperCase() === 'COMPLETED',
        );
        setVersions(completed);
        setCleaningRuns(
          (cleanRes.items || []).filter((c) => String(c.status).toUpperCase() === 'COMPLETED'),
        );
        const active =
          completed.find((v) => v.lifecycle_status === 'ACTIVE' || v.is_active) || completed[0];
        setVerId(active?.id || '');
        setTargetVerId(completed.length > 1 ? completed[1].id : active?.id || '');
        setCleanId('');
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) setError(err);
      });
    return () => controller.abort();
  }, [dsId]);

  const currentVersion = useMemo(
    () => versions.find((v) => v.id === verId) || null,
    [versions, verId],
  );

  const availableSchemaColumns = useMemo(() => {
    const rawCols = currentVersion?.schema_metadata?.columns;
    if (!Array.isArray(rawCols)) return [];
    return rawCols.map((c) => ({
      column_name: c.name || c.column_name,
      inferred_type: c.inferred_type || c.dtype || 'text',
    }));
  }, [currentVersion]);

  const colNames = useMemo(
    () => availableSchemaColumns.map((c) => c.column_name).filter(Boolean),
    [availableSchemaColumns],
  );

  useEffect(() => {
    setCatCol((prev) => (prev && colNames.includes(prev) ? prev : colNames[0] || ''));
    setDistCol((prev) => (prev && colNames.includes(prev) ? prev : colNames[0] || ''));
    setDateCol((prev) => (prev && colNames.includes(prev) ? prev : colNames[0] || ''));
    setGroupCol((prev) => (prev && colNames.includes(prev) ? prev : colNames[0] || ''));
    setSelectedColumns([]);
    setPreviewEstimate(null);
  }, [verId, colNames]);

  const loadJobs = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!resolvedProjectId) {
        cancelJobs();
        return;
      }
      const { signal, isCurrent, cleanup } = beginJobs(externalSignal);
      try {
        const res = await listProjectExports(
          resolvedProjectId,
          {
            export_type: jobTypeFilter || undefined,
            status: jobStatusFilter || undefined,
            limit: 20,
            offset: jobOffset,
          },
          { signal },
        );
        if (!isCurrent()) return;
        setJobs({
          items: res.items || [],
          total: res.meta?.total ?? (res.items || []).length,
          limit: res.meta?.limit ?? 20,
          offset: res.meta?.offset ?? jobOffset,
        });
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) setError(err);
      } finally {
        cleanup();
      }
    },
    [beginJobs, cancelJobs, resolvedProjectId, jobTypeFilter, jobStatusFilter, jobOffset],
  );

  const loadAudit = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!resolvedProjectId) {
        cancelAudit();
        return;
      }
      const { signal, isCurrent, cleanup } = beginAudit(externalSignal);
      setAuditError(null);
      try {
        const res = await listReportAuditEvents(
          resolvedProjectId,
          { limit: 20, offset: 0 },
          { signal },
        );
        if (!isCurrent()) return;
        setAuditEvents({
          items: res.items || [],
          total: res.meta?.total ?? (res.items || []).length,
          limit: res.meta?.limit ?? 20,
          offset: 0,
        });
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) setAuditError(err);
      } finally {
        cleanup();
      }
    },
    [beginAudit, cancelAudit, resolvedProjectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadJobs({ signal: controller.signal });
    if (activeTab === 'audit') {
      loadAudit({ signal: controller.signal });
    }
    return () => controller.abort();
  }, [loadJobs, loadAudit, activeTab]);

  // Bounded polling while any job is PENDING/RUNNING
  useEffect(() => {
    const hasPending = jobs.items.some((j) => ACTIVE_POLL_STATUSES.has(j.status));
    if (!hasPending) return undefined;
    const timer = window.setInterval(() => {
      loadJobs();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [jobs.items, loadJobs]);

  const buildDatasetExportPayload = () => {
    const base = {
      version_id: verId,
      cleaning_run_id: exportScope === 'raw_original' ? null : cleanId || null,
      export_scope: exportScope,
      export_format: exportScope === 'raw_original' ? 'csv' : exportFormat,
      report_title: reportTitle.trim() || null,
      prefer_async: preferAsync,
    };

    if (exportScope !== 'raw_original') {
      const filters = buildFilterGroupPayload(filterDraft, availableSchemaColumns);
      if (selectedColumns.length > 0) base.selected_columns = selectedColumns;
      if (filters) base.filters = filters;
      if (sortBy) {
        base.sort_by = sortBy;
        base.sort_order = sortOrder;
      }
      if (rowLimit) base.limit = Number(rowLimit);
    }

    if (exportScope === 'analytical_report') {
      const spec = { report_type: reportType };
      if (reportType === 'categorical') spec.categorical_column = catCol;
      if (reportType === 'grouped_aggregation') {
        spec.group_by = groupCol ? [groupCol] : [];
        spec.metrics = [{ function: metricFn, column: metricCol || null }];
      }
      if (reportType === 'trend') {
        spec.date_column = dateCol;
        spec.granularity = granularity;
        spec.metrics = [{ function: metricFn, column: metricCol || null }];
      }
      if (reportType === 'distribution') spec.distribution_column = distCol;
      if (reportType === 'version_comparison') spec.target_version_id = targetVerId;
      base.analytical_report = spec;
    }

    return base;
  };

  const handlePreviewDatasetExport = async () => {
    if (!dsId || !verId) return;
    setBusyAction('previewExport');
    setError(null);
    try {
      const res = await previewDatasetExport(dsId, buildDatasetExportPayload());
      setPreviewEstimate(res);
    } catch (err) {
      setError(err);
      notifyError('Preview Validation Failed', err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleDownloadJob = async (job) => {
    setDownloadingId(job.id);
    setError(null);
    try {
      const { blob, filename } = await downloadExportArtifact(job.id);
      triggerBlobDownload(blob, filename || job.output_filename || `export-${job.id}`);
      notifySuccess('Download Ready', `Downloaded ${filename || job.output_filename}.`);
    } catch (err) {
      setError(err);
      notifyError('Download Failed', err.message);
    } finally {
      setDownloadingId('');
    }
  };

  const handleCreateDatasetExport = async (e) => {
    e.preventDefault();
    if (!dsId || !verId) return;
    setBusyAction('createDatasetExport');
    setError(null);
    try {
      const job = await createDatasetExport(dsId, buildDatasetExportPayload());
      notifySuccess(
        'Export Created',
        `Export job status: ${job.status} (${job.output_filename}).`,
      );
      await loadJobs();
      if (job.status === 'COMPLETED' && job.download_path) {
        await handleDownloadJob(job);
      }
    } catch (err) {
      setError(err);
      notifyError('Dataset Export Failed', err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleCreateDashboardExport = async (e) => {
    e.preventDefault();
    if (!dashId) return;
    setBusyAction('createDashExport');
    setError(null);
    try {
      const job = await createDashboardExport(dashId, {
        export_format: dashFormat,
        snapshot: dashSnapshot,
        orientation: dashOrientation,
        page_size: 'letter',
        include_metadata: dashIncludeMeta,
        include_descriptions: true,
        report_title: dashTitle.trim() || null,
      });
      notifySuccess('Dashboard Export Created', `Export job status: ${job.status}.`);
      await loadJobs();
      if (job.status === 'COMPLETED' && job.download_path) {
        await handleDownloadJob(job);
      }
    } catch (err) {
      setError(err);
      notifyError('Dashboard Export Failed', err.message);
    } finally {
      setBusyAction('');
    }
  };

  const handleCancelJob = async (job) => {
    setBusyAction(`cancel-${job.id}`);
    try {
      await cancelExportJob(job.id);
      notifyInfo('Export Cancelled', `Cancelled job ${job.output_filename}.`);
      loadJobs();
    } catch (err) {
      setError(err);
    } finally {
      setBusyAction('');
    }
  };

  const handleCleanupExpired = async () => {
    if (!resolvedProjectId) return;
    setBusyAction('cleanup');
    try {
      const res = await cleanupExpiredExports(resolvedProjectId);
      notifySuccess(
        'Cleanup Complete',
        `Expired jobs: ${res.expired_jobs_count}, deleted files: ${res.deleted_artifacts_count}.`,
      );
      loadJobs();
    } catch (err) {
      setError(err);
      notifyError('Cleanup Failed', err.message);
    } finally {
      setBusyAction('');
    }
  };

  const jobColumns = [
    {
      key: 'output_filename',
      label: 'Output Artifact',
      render: (row) => (
        <div>
          <div className="fw-semibold">{row.report_title || row.output_filename}</div>
          <div className="small text-muted">
            {row.export_type} {row.report_type ? `• ${row.report_type}` : ''} •{' '}
            {String(row.export_format || '').toUpperCase()}
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (row) => (
        <div>
          <StatusBadge status={row.status} />
          {row.error_message && <div className="small text-danger mt-1">{row.error_message}</div>}
        </div>
      ),
    },
    {
      key: 'size',
      label: 'Size & Rows',
      render: (row) => (
        <div className="small text-secondary">
          <div>{formatBytes(row.artifact_size_bytes)}</div>
          <div>{row.row_count != null ? `${Number(row.row_count).toLocaleString()} rows` : '—'}</div>
        </div>
      ),
    },
    {
      key: 'checksum',
      label: 'Artifact Checksum',
      render: (row) => (
        <code className="small">
          {row.artifact_checksum_sha256 ? shortDigest(row.artifact_checksum_sha256) : '—'}
        </code>
      ),
    },
    {
      key: 'created_at',
      label: 'Created',
      render: (row) => <span className="small text-secondary">{formatDateTime(row.created_at)}</span>,
    },
    {
      key: 'actions',
      label: 'Actions',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (row) => (
        <div className="d-inline-flex gap-1">
          {row.status === 'COMPLETED' && row.download_path && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={downloadingId === row.id}
              onClick={() => handleDownloadJob(row)}
            >
              {downloadingId === row.id ? 'Downloading...' : 'Download'}
            </button>
          )}
          {ACTIVE_POLL_STATUSES.has(row.status) && (
            <button
              type="button"
              className="btn btn-outline-danger btn-sm"
              disabled={busyAction === `cancel-${row.id}`}
              onClick={() => handleCancelJob(row)}
            >
              Cancel
            </button>
          )}
        </div>
      ),
    },
  ];

  if (!resolvedProjectId) {
    return (
      <div className="d-flex flex-column gap-3">
        <PageHeader title="Reports &amp; Exports" subtitle="Select a project to export datasets and dashboards." />
        {projects.length > 0 ? (
          <div className="surface-card p-3">
            <label htmlFor="rep-project-picker" className="form-label small fw-semibold">
              Choose Project in Active Workspace
            </label>
            <select
              id="rep-project-picker"
              className="form-select form-select-sm w-auto"
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) navigate(`/projects/${e.target.value}/reports`);
              }}
            >
              <option value="">Select project...</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <EmptyState
            title="No Project Selected"
            description="Open a project first to run exports and inspect report audit logs."
            action={
              <Link to="/projects" className="btn btn-primary btn-sm">
                Browse Projects
              </Link>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div className="d-flex flex-column gap-3">
      <Breadcrumbs
        items={[
          { label: 'Projects', to: '/projects' },
          { label: project?.name || 'Project', to: `/projects/${resolvedProjectId}` },
          { label: 'Reports & Exports' },
        ]}
      />

      <PageHeader
        title="Reports &amp; Exports"
        subtitle="Generate verified CSV, XLSX, and PDF dataset/analytical/dashboard exports backed by immutable source lineage."
        actions={
          <button
            type="button"
            className="btn btn-outline-secondary btn-sm"
            disabled={busyAction === 'cleanup'}
            onClick={handleCleanupExpired}
          >
            {busyAction === 'cleanup' ? 'Cleaning...' : 'Cleanup Expired Artifacts'}
          </button>
        }
      />

      <ErrorAlert error={error} />

      {/* Generator Tabs */}
      <section className="surface-card p-3">
        <ul className="nav nav-tabs mb-3" role="tablist">
          <li className="nav-item">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'dataset_export'}
              className={`nav-link small ${activeTab === 'dataset_export' ? 'active fw-semibold' : 'text-secondary'}`}
              onClick={() => setActiveTab('dataset_export')}
            >
              Dataset &amp; Analytical Export
            </button>
          </li>
          <li className="nav-item">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'dashboard_export'}
              className={`nav-link small ${activeTab === 'dashboard_export' ? 'active fw-semibold' : 'text-secondary'}`}
              onClick={() => setActiveTab('dashboard_export')}
            >
              Dashboard Snapshot Export
            </button>
          </li>
          <li className="nav-item">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'audit'}
              className={`nav-link small ${activeTab === 'audit' ? 'active fw-semibold' : 'text-secondary'}`}
              onClick={() => setActiveTab('audit')}
            >
              Audit Events
            </button>
          </li>
        </ul>

        {activeTab === 'dataset_export' && (
          <form onSubmit={handleCreateDatasetExport} className="d-flex flex-column gap-3">
            <div className="row g-2">
              <div className="col-md-4">
                <label htmlFor="exp-ds" className="form-label small fw-semibold mb-1">
                  Dataset
                </label>
                <select
                  id="exp-ds"
                  className="form-select form-select-sm"
                  value={dsId}
                  onChange={(e) => setDsId(e.target.value)}
                >
                  {datasets.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-md-4">
                <label htmlFor="exp-ver" className="form-label small fw-semibold mb-1">
                  Version
                </label>
                <select
                  id="exp-ver"
                  className="form-select form-select-sm"
                  value={verId}
                  onChange={(e) => setVerId(e.target.value)}
                >
                  {versions.map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.version_number}{' '}
                      {v.lifecycle_status === 'ACTIVE' || v.is_active ? '(Active)' : ''} •{' '}
                      {v.row_count ?? 0} rows
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-md-4">
                <label htmlFor="exp-clean" className="form-label small fw-semibold mb-1">
                  Optional Cleaning Run
                </label>
                <select
                  id="exp-clean"
                  className="form-select form-select-sm"
                  disabled={exportScope === 'raw_original'}
                  value={cleanId}
                  onChange={(e) => setCleanId(e.target.value)}
                >
                  <option value="">Original Analytical Parquet</option>
                  {cleaningRuns
                    .filter(
                      (cr) =>
                        !verId ||
                        cr.source_version_id === verId ||
                        cr.dataset_version_id === verId,
                    )
                    .map((cr) => (
                      <option key={cr.id} value={cr.id}>
                        Cleaning Run ({cr.rows_affected ?? 0} affected)
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div className="row g-2">
              <div className="col-md-4">
                <label htmlFor="exp-scope" className="form-label small fw-semibold mb-1">
                  Export Scope
                </label>
                <select
                  id="exp-scope"
                  className="form-select form-select-sm"
                  value={exportScope}
                  onChange={(e) => {
                    const nextScope = e.target.value;
                    setExportScope(nextScope);
                    if (nextScope === 'raw_original') {
                      setExportFormat('csv');
                      setCleanId('');
                    }
                  }}
                >
                  <option value="dataset_rows">Processed / Filtered Rows</option>
                  <option value="analytical_report">Analytical Report (Phase 5 Engine)</option>
                  <option value="raw_original">Original Uploaded CSV (Immutable)</option>
                </select>
              </div>
              <div className="col-md-3">
                <label htmlFor="exp-fmt" className="form-label small fw-semibold mb-1">
                  Format
                </label>
                <select
                  id="exp-fmt"
                  className="form-select form-select-sm"
                  disabled={exportScope === 'raw_original'}
                  value={exportScope === 'raw_original' ? 'csv' : exportFormat}
                  onChange={(e) => setExportFormat(e.target.value)}
                >
                  <option value="csv">CSV (.csv)</option>
                  <option value="xlsx">Excel Workbook (.xlsx)</option>
                  <option value="pdf">PDF Document (.pdf)</option>
                </select>
              </div>
              <div className="col-md-5">
                <label htmlFor="exp-title" className="form-label small fw-semibold mb-1">
                  Optional Report Title
                </label>
                <input
                  id="exp-title"
                  type="text"
                  className="form-control form-control-sm"
                  placeholder="Custom report heading..."
                  value={reportTitle}
                  onChange={(e) => setReportTitle(e.target.value)}
                />
              </div>
            </div>

            {exportScope === 'analytical_report' && (
              <div className="surface-subtle p-3 rounded border row g-2 mx-0">
                <div className="col-md-4">
                  <label htmlFor="exp-rep-type" className="form-label small fw-semibold mb-1">
                    Analytical Report Type
                  </label>
                  <select
                    id="exp-rep-type"
                    className="form-select form-select-sm"
                    value={reportType}
                    onChange={(e) => setReportType(e.target.value)}
                  >
                    {REPORT_TYPES.map((rt) => (
                      <option key={rt.value} value={rt.value}>
                        {rt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {reportType === 'categorical' && (
                  <div className="col-md-4">
                    <label htmlFor="rep-cat-col" className="form-label small fw-semibold mb-1">
                      Categorical Column *
                    </label>
                    <select
                      id="rep-cat-col"
                      className="form-select form-select-sm"
                      value={catCol}
                      onChange={(e) => setCatCol(e.target.value)}
                    >
                      {colNames.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {reportType === 'distribution' && (
                  <div className="col-md-4">
                    <label htmlFor="rep-dist-col" className="form-label small fw-semibold mb-1">
                      Distribution Column *
                    </label>
                    <select
                      id="rep-dist-col"
                      className="form-select form-select-sm"
                      value={distCol}
                      onChange={(e) => setDistCol(e.target.value)}
                    >
                      {colNames.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {(reportType === 'grouped_aggregation' || reportType === 'trend') && (
                  <>
                    <div className="col-md-3">
                      <label htmlFor="rep-dim-or-date" className="form-label small fw-semibold mb-1">
                        {reportType === 'trend' ? 'Date Column *' : 'Group By Column *'}
                      </label>
                      <select
                        id="rep-dim-or-date"
                        className="form-select form-select-sm"
                        value={reportType === 'trend' ? dateCol : groupCol}
                        onChange={(e) =>
                          reportType === 'trend' ? setDateCol(e.target.value) : setGroupCol(e.target.value)
                        }
                      >
                        {colNames.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                    {reportType === 'trend' && (
                      <div className="col-md-2">
                        <label htmlFor="rep-gran" className="form-label small fw-semibold mb-1">
                          Granularity
                        </label>
                        <select
                          id="rep-gran"
                          className="form-select form-select-sm"
                          value={granularity}
                          onChange={(e) => setGranularity(e.target.value)}
                        >
                          {['day', 'week', 'month', 'quarter', 'year'].map((g) => (
                            <option key={g} value={g}>
                              {g}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="col-md-2">
                      <label htmlFor="rep-m-fn" className="form-label small fw-semibold mb-1">
                        Metric Fn
                      </label>
                      <select
                        id="rep-m-fn"
                        className="form-select form-select-sm"
                        value={metricFn}
                        onChange={(e) => setMetricFn(e.target.value)}
                      >
                        {['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN'].map((fn) => (
                          <option key={fn} value={fn}>
                            {fn}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="col-md-3">
                      <label htmlFor="rep-m-col" className="form-label small fw-semibold mb-1">
                        Metric Column
                      </label>
                      <select
                        id="rep-m-col"
                        className="form-select form-select-sm"
                        value={metricCol}
                        onChange={(e) => setMetricCol(e.target.value)}
                      >
                        <option value="">All rows (*)</option>
                        {colNames.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                )}

                {reportType === 'version_comparison' && (
                  <div className="col-md-4">
                    <label htmlFor="rep-target-ver" className="form-label small fw-semibold mb-1">
                      Target Comparison Version *
                    </label>
                    <select
                      id="rep-target-ver"
                      className="form-select form-select-sm"
                      value={targetVerId}
                      onChange={(e) => setTargetVerId(e.target.value)}
                    >
                      {versions.map((v) => (
                        <option key={v.id} value={v.id}>
                          v{v.version_number}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}

            {exportScope !== 'raw_original' && (
              <>
                {colNames.length > 0 && (
                  <div>
                    <div className="small fw-semibold mb-1">
                      Column Projection (leave unchecked for all columns)
                    </div>
                    <div className="d-flex flex-wrap gap-2">
                      {colNames.map((c) => (
                        <label
                          key={c}
                          className="form-check form-check-inline small border rounded px-2 py-1 bg-white"
                        >
                          <input
                            type="checkbox"
                            className="form-check-input me-1"
                            checked={selectedColumns.includes(c)}
                            onChange={() =>
                              setSelectedColumns((prev) =>
                                prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c],
                              )
                            }
                          />
                          {c}
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <FilterBuilder
                  columns={availableSchemaColumns}
                  value={filterDraft}
                  onChange={setFilterDraft}
                  compact
                  title="Export Filter Rules"
                />

                <div className="row g-2">
                  <div className="col-md-3">
                    <label htmlFor="exp-sort-col" className="form-label small mb-1">
                      Sort Column
                    </label>
                    <select
                      id="exp-sort-col"
                      className="form-select form-select-sm"
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value)}
                    >
                      <option value="">Default order</option>
                      {colNames.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-md-2">
                    <label htmlFor="exp-sort-dir" className="form-label small mb-1">
                      Direction
                    </label>
                    <select
                      id="exp-sort-dir"
                      className="form-select form-select-sm"
                      value={sortOrder}
                      onChange={(e) => setSortOrder(e.target.value)}
                    >
                      <option value="asc">Ascending</option>
                      <option value="desc">Descending</option>
                    </select>
                  </div>
                  <div className="col-md-2">
                    <label htmlFor="exp-limit" className="form-label small mb-1">
                      Max Rows
                    </label>
                    <input
                      id="exp-limit"
                      type="number"
                      min={1}
                      max={1000000}
                      className="form-control form-control-sm"
                      placeholder="All"
                      value={rowLimit}
                      onChange={(e) => setRowLimit(e.target.value)}
                    />
                  </div>
                  <div className="col-md-4 d-flex align-items-end">
                    <label className="form-check small">
                      <input
                        type="checkbox"
                        className="form-check-input"
                        checked={preferAsync}
                        onChange={(e) => setPreferAsync(e.target.checked)}
                      />
                      Prefer background export job
                    </label>
                  </div>
                </div>
              </>
            )}

            <div className="d-flex flex-wrap justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-outline-primary btn-sm"
                disabled={!dsId || !verId || busyAction === 'previewExport'}
                onClick={handlePreviewDatasetExport}
              >
                {busyAction === 'previewExport' ? 'Validating...' : 'Preview Export Estimate'}
              </button>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!dsId || !verId || Boolean(busyAction)}
              >
                {busyAction === 'createDatasetExport' ? 'Generating...' : 'Generate & Export'}
              </button>
            </div>

            {previewEstimate && (
              <div
                className={`alert ${previewEstimate.valid ? 'alert-info' : 'alert-danger'} small mb-0`}
                role="status"
              >
                <div className="d-flex flex-wrap gap-3">
                  <span>Status: <strong>{previewEstimate.valid ? 'Valid' : 'Blocked'}</strong></span>
                  <span>
                    Estimated Rows: <strong>{Number(previewEstimate.estimated_row_count).toLocaleString()}</strong>
                  </span>
                  <span>Estimated Size: <strong>{formatBytes(previewEstimate.estimated_size_bytes)}</strong></span>
                  <span>Mode: <strong>{previewEstimate.recommended_execution_mode}</strong></span>
                  <span>Checksum: <code>{shortDigest(previewEstimate.source_checksum_sha256)}</code></span>
                </div>
                {previewEstimate.errors?.length > 0 && (
                  <ul className="mb-0 ps-3 mt-1">
                    {previewEstimate.errors.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </form>
        )}

        {activeTab === 'dashboard_export' && (
          <form onSubmit={handleCreateDashboardExport} className="row g-3">
            <div className="col-md-4">
              <label htmlFor="dexp-dash" className="form-label small fw-semibold mb-1">
                Dashboard *
              </label>
              <select
                id="dexp-dash"
                className="form-select form-select-sm"
                value={dashId}
                onChange={(e) => setDashId(e.target.value)}
              >
                {dashboards.length === 0 ? (
                  <option value="">No dashboards found</option>
                ) : (
                  dashboards.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.status})
                    </option>
                  ))
                )}
              </select>
            </div>
            <div className="col-md-2">
              <label htmlFor="dexp-fmt" className="form-label small fw-semibold mb-1">
                Format
              </label>
              <select
                id="dexp-fmt"
                className="form-select form-select-sm"
                value={dashFormat}
                onChange={(e) => setDashFormat(e.target.value)}
              >
                <option value="pdf">PDF</option>
                <option value="xlsx">XLSX</option>
                <option value="csv">CSV</option>
              </select>
            </div>
            <div className="col-md-2">
              <label htmlFor="dexp-snap" className="form-label small fw-semibold mb-1">
                Snapshot
              </label>
              <select
                id="dexp-snap"
                className="form-select form-select-sm"
                value={dashSnapshot}
                onChange={(e) => setDashSnapshot(e.target.value)}
              >
                <option value="auto">Auto</option>
                <option value="published">Published Only</option>
                <option value="draft">Draft Snapshot</option>
              </select>
            </div>
            <div className="col-md-2">
              <label htmlFor="dexp-orient" className="form-label small fw-semibold mb-1">
                PDF Orientation
              </label>
              <select
                id="dexp-orient"
                className="form-select form-select-sm"
                value={dashOrientation}
                onChange={(e) => setDashOrientation(e.target.value)}
              >
                <option value="landscape">Landscape</option>
                <option value="portrait">Portrait</option>
              </select>
            </div>
            <div className="col-md-4">
              <label htmlFor="dexp-title" className="form-label small fw-semibold mb-1">
                Custom Report Title
              </label>
              <input
                id="dexp-title"
                type="text"
                className="form-control form-control-sm"
                value={dashTitle}
                onChange={(e) => setDashTitle(e.target.value)}
              />
            </div>
            <div className="col-md-4 d-flex align-items-end">
              <label className="form-check small">
                <input
                  type="checkbox"
                  className="form-check-input"
                  checked={dashIncludeMeta}
                  onChange={(e) => setDashIncludeMeta(e.target.checked)}
                />
                Include revision &amp; dataset metadata
              </label>
            </div>
            <div className="col-12 d-flex justify-content-end">
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!dashId || Boolean(busyAction)}
              >
                {busyAction === 'createDashExport' ? 'Exporting...' : 'Export Dashboard Report'}
              </button>
            </div>
          </form>
        )}

        {activeTab === 'audit' && (
          <div>
            <ErrorAlert title="Audit Access Restricted" error={auditError} />
            {!auditError && (
              <DataTable
                columns={[
                  { key: 'event_type', label: 'Event Type', render: (r) => <StatusBadge status="info" label={r.event_type} /> },
                  { key: 'status', label: 'Status' },
                  { key: 'details', label: 'Summary', render: (r) => <code className="small">{JSON.stringify(r.details)}</code> },
                  { key: 'created_at', label: 'Timestamp', render: (r) => formatDateTime(r.created_at) },
                ]}
                rows={auditEvents.items}
                emptyTitle="No report or share audit events recorded"
              />
            )}
          </div>
        )}
      </section>

      {/* Export Jobs Table */}
      <section className="surface-card p-3" aria-label="Export jobs and downloads">
        <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
          <h2 className="h5 fw-bold mb-0">Export Jobs &amp; Artifacts</h2>
          <div className="d-flex flex-wrap gap-2">
            <select
              aria-label="Filter export jobs by type"
              className="form-select form-select-sm w-auto"
              value={jobTypeFilter}
              onChange={(e) => {
                setJobTypeFilter(e.target.value);
                setJobOffset(0);
              }}
            >
              <option value="">All Sources</option>
              <option value="dataset_raw">Raw CSV Exports</option>
              <option value="dataset_rows">Dataset Row Exports</option>
              <option value="dataset_analytics">Analytical Reports</option>
              <option value="dashboard">Dashboard Exports</option>
            </select>
            <select
              aria-label="Filter export jobs by status"
              className="form-select form-select-sm w-auto"
              value={jobStatusFilter}
              onChange={(e) => {
                setJobStatusFilter(e.target.value);
                setJobOffset(0);
              }}
            >
              <option value="">All Statuses</option>
              {['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'].map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => loadJobs()}>
              Refresh
            </button>
          </div>
        </div>

        <DataTable
          columns={jobColumns}
          rows={jobs.items}
          emptyTitle="No export jobs in this project"
          emptyDescription="Generate a dataset, analytical report, or dashboard snapshot export above."
        />
        <PaginationControls
          total={jobs.total}
          limit={jobs.limit}
          offset={jobs.offset}
          onPageChange={setJobOffset}
        />
      </section>
    </div>
  );
}
