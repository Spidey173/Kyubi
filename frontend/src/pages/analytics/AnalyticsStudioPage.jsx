import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import {
  getAnalysisResult,
  getAnalyticsOverview,
  listAnalyticsHistory,
  runAutoAnalysis,
  runCategoricalAnalysis,
  runCorrelationAnalysis,
  runDistributionAnalysis,
  runGroupedAggregation,
  runNumericAnalysis,
  runOutlierAnalysis,
  runRelationshipDiscovery,
  runTrendAnalysis,
} from '../../api/analyticsApi';
import { listCleaningRuns } from '../../api/cleaningApi';
import { listDatasetVersions, listProjectDatasets } from '../../api/datasetsApi';
import { getProject } from '../../api/projectsApi';
import { listWorkspaceProjects } from '../../api/workspacesApi';
import { FilterBuilder } from '../../components/analytics/FilterBuilder';
import {
  buildFilterGroupPayload,
  createEmptyFilterDraft,
} from '../../utils/filterHelpers';
import { AnalyticsResultView } from '../../components/analytics/AnalyticsResultView';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { StatusBadge } from '../../components/StatusBadge';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime, shortDigest } from '../../utils/formatters';

const ANALYSIS_TABS = [
  { key: 'auto_discovery', label: 'Auto Recommendations' },
  { key: 'numeric_summary', label: 'Numeric' },
  { key: 'categorical_summary', label: 'Categorical' },
  { key: 'grouped_aggregation', label: 'Grouped Aggregate' },
  { key: 'time_trend', label: 'Time Trend' },
  { key: 'correlation', label: 'Correlation' },
  { key: 'distribution', label: 'Distribution' },
  { key: 'outlier_analysis', label: 'Outliers' },
  { key: 'relationship_discovery', label: 'Relationships' },
];

const AGG_FUNCTIONS = [
  'COUNT',
  'COUNT_DISTINCT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'MEDIAN',
  'STDDEV',
  'VARIANCE',
];

const TREND_FUNCTIONS = ['COUNT', 'COUNT_DISTINCT', 'SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN'];

export function AnalyticsStudioPage() {
  const { projectId: routeProjectId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { activeWorkspaceId, activeProjectId, selectProject, workspaceEpoch } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const resolvedProjectId = routeProjectId || activeProjectId || '';

  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [datasets, setDatasets] = useState([]);
  const [versions, setVersions] = useState([]);
  const [cleaningRuns, setCleaningRuns] = useState([]);

  const [selectedDatasetId, setSelectedDatasetId] = useState(searchParams.get('datasetId') || '');
  const [selectedVersionId, setSelectedVersionId] = useState(searchParams.get('versionId') || '');
  const [selectedCleaningRunId, setSelectedCleaningRunId] = useState(
    searchParams.get('cleaningRunId') || '',
  );

  const [overview, setOverview] = useState(null);
  const [history, setHistory] = useState({ items: [], total: 0, limit: 10, offset: 0 });
  const [historyTypeFilter, setHistoryTypeFilter] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);

  const [activeMode, setActiveMode] = useState('auto_discovery');
  const [analysisName, setAnalysisName] = useState('');
  const [saveResult, setSaveResult] = useState(true);
  const [filterDraft, setFilterDraft] = useState(() => createEmptyFilterDraft());

  // Mode-specific configuration states
  const [selectedNumCols, setSelectedNumCols] = useState([]);
  const [allowIdentifierMetrics, setAllowIdentifierMetrics] = useState(false);
  const [selectedCatCols, setSelectedCatCols] = useState([]);
  const [catTopN, setCatTopN] = useState(15);

  const [aggGroupBy, setAggGroupBy] = useState([]);
  const [aggMetrics, setAggMetrics] = useState([{ function: 'COUNT', column: '' }]);
  const [aggLimit, setAggLimit] = useState(50);
  const [aggIncludePct, setAggIncludePct] = useState(true);

  const [trendDateCol, setTrendDateCol] = useState('');
  const [trendGranularity, setTrendGranularity] = useState('month');
  const [trendMeasures, setTrendMeasures] = useState([{ function: 'COUNT', column: '' }]);
  const [trendGroupBy, setTrendGroupBy] = useState('');
  const [trendMissingStrategy, setTrendMissingStrategy] = useState('omit');

  const [corrCols, setCorrCols] = useState([]);
  const [corrMethod, setCorrMethod] = useState('both');
  const [corrMinSample, setCorrMinSample] = useState(5);

  const [distCol, setDistCol] = useState('');
  const [distBins, setDistBins] = useState(10);

  const [outlierCols, setOutlierCols] = useState([]);
  const [outlierMethod, setOutlierMethod] = useState('both');

  const [relMax, setRelMax] = useState(15);
  const [relMinCorr, setRelMinCorr] = useState(0.3);

  const [execution, setExecution] = useState(null);
  const [loadingSource, setLoadingSource] = useState(false);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [running, setRunning] = useState(false);
  const [runningRecIdx, setRunningRecIdx] = useState(null);
  const [loadingHistoryId, setLoadingHistoryId] = useState('');
  const [error, setError] = useState(null);
  const { begin: beginOverview, cancel: cancelOverview } = useLatestRequest();
  const { begin: beginHistory, cancel: cancelHistory } = useLatestRequest();

  useEffect(() => {
    if (routeProjectId) {
      selectProject(routeProjectId);
    }
  }, [routeProjectId, selectProject]);

  // Load workspace projects list so global sidebar /analytics lets user switch cleanly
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

  // Load project + datasets when resolvedProjectId changes
  useEffect(() => {
    if (!resolvedProjectId) {
      setProject(null);
      setDatasets([]);
      setLoadingSource(false);
      return undefined;
    }
    const controller = new AbortController();
    setLoadingSource(true);
    setError(null);
    Promise.all([
      getProject(resolvedProjectId, { signal: controller.signal }),
      listProjectDatasets(resolvedProjectId, { limit: 100, offset: 0 }, { signal: controller.signal }),
    ])
      .then(([projRes, dsRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        setProject(projRes);
        const items = dsRes.items || [];
        setDatasets(items);
        setSelectedDatasetId((prev) => {
          if (prev && items.some((d) => d.id === prev)) return prev;
          const qDs = searchParams.get('datasetId');
          if (qDs && items.some((d) => d.id === qDs)) return qDs;
          return items[0]?.id || '';
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) {
          setError(err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingSource(false);
        }
      });
    return () => controller.abort();
  }, [resolvedProjectId, searchParams]);

  // Load versions & cleaning runs when dataset changes
  useEffect(() => {
    if (!selectedDatasetId) {
      setVersions([]);
      setCleaningRuns([]);
      setSelectedVersionId('');
      setSelectedCleaningRunId('');
      return undefined;
    }
    const controller = new AbortController();
    Promise.all([
      listDatasetVersions(selectedDatasetId, { limit: 50, offset: 0 }, { signal: controller.signal }),
      listCleaningRuns(selectedDatasetId, { limit: 50, offset: 0 }, { signal: controller.signal }),
    ])
      .then(([verRes, cleanRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        const verItems = verRes.items || [];
        const completedVersions = verItems.filter(
          (v) => String(v.processing_status).toUpperCase() === 'COMPLETED',
        );
        setVersions(verItems);
        setCleaningRuns(
          (cleanRes.items || []).filter((c) => String(c.status).toUpperCase() === 'COMPLETED'),
        );

        setSelectedVersionId((prev) => {
          if (prev && completedVersions.some((v) => v.id === prev)) return prev;
          const qVer = searchParams.get('versionId');
          if (qVer && completedVersions.some((v) => v.id === qVer)) return qVer;
          const activeVer = completedVersions.find(
            (v) => v.lifecycle_status === 'ACTIVE' || v.is_active,
          );
          return activeVer?.id || completedVersions[0]?.id || '';
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) {
          setError(err);
        }
      });
    return () => controller.abort();
  }, [selectedDatasetId, searchParams]);

  const versionCleaningRuns = useMemo(
    () =>
      cleaningRuns.filter(
        (cr) => !selectedVersionId || cr.source_version_id === selectedVersionId || cr.dataset_version_id === selectedVersionId,
      ),
    [cleaningRuns, selectedVersionId],
  );

  // Load Analytics Overview
  const refreshOverview = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!selectedDatasetId || !selectedVersionId) {
        cancelOverview();
        setOverview(null);
        setLoadingOverview(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginOverview(externalSignal);
      setLoadingOverview(true);
      setError(null);
      try {
        const res = await getAnalyticsOverview(
          selectedDatasetId,
          selectedVersionId,
          {
            cleaning_run_id: selectedCleaningRunId || undefined,
            limit: 10,
          },
          { signal },
        );
        if (!isCurrent()) {
          return;
        }
        setOverview(res);

        // Initialize default mode columns cleanly from column_classifications
        const cls = res.column_classifications || {};
        const nums = (cls.numeric_measures || []).map((c) => c.column_name);
        const cats = (cls.categorical_dimensions || []).map((c) => c.column_name);
        const temps = (cls.temporal_dimensions || []).map((c) => c.column_name);
        const bools = (cls.boolean_columns || []).map((c) => c.column_name);
        const allDims = [...cats, ...bools];

        setSelectedNumCols(nums.slice(0, 6));
        setSelectedCatCols(allDims.slice(0, 4));
        setAggGroupBy(allDims[0] ? [allDims[0]] : []);
        setAggMetrics(
          nums[0]
            ? [
                { function: 'SUM', column: nums[0] },
                { function: 'COUNT', column: '' },
              ]
            : [{ function: 'COUNT', column: '' }],
        );
        setTrendDateCol(temps[0] || '');
        setTrendMeasures(
          nums[0]
            ? [{ function: 'SUM', column: nums[0] }]
            : [{ function: 'COUNT', column: '' }],
        );
        setCorrCols(nums.slice(0, 5));
        setDistCol(nums[0] || allDims[0] || '');
        setOutlierCols(nums.slice(0, 5));
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
        if (isCurrent()) {
          setLoadingOverview(false);
        }
      }
    },
    [beginOverview, cancelOverview, selectedDatasetId, selectedVersionId, selectedCleaningRunId],
  );

  useEffect(() => {
    const controller = new AbortController();
    refreshOverview({ signal: controller.signal });
    return () => controller.abort();
  }, [refreshOverview]);

  // Load paginated analytics history
  const refreshHistory = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!selectedDatasetId || !selectedVersionId) {
        cancelHistory();
        setHistory({ items: [], total: 0, limit: 10, offset: 0 });
        return;
      }
      const { signal, isCurrent, cleanup } = beginHistory(externalSignal);
      try {
        const res = await listAnalyticsHistory(
          selectedDatasetId,
          {
            source_version_id: selectedVersionId,
            source_cleaning_run_id: selectedCleaningRunId || undefined,
            analysis_type: historyTypeFilter || undefined,
            limit: 10,
            offset: historyOffset,
          },
          { signal },
        );
        if (!isCurrent()) {
          return;
        }
        setHistory({
          items: res.items || [],
          total: res.meta?.total ?? (res.items || []).length,
          limit: res.meta?.limit ?? 10,
          offset: res.meta?.offset ?? historyOffset,
        });
      } catch (err) {
        if (isCurrent() && !isCanceledError(err)) {
          setError(err);
        }
      } finally {
        cleanup();
      }
    },
    [
      beginHistory,
      cancelHistory,
      selectedDatasetId,
      selectedVersionId,
      selectedCleaningRunId,
      historyTypeFilter,
      historyOffset,
    ],
  );

  useEffect(() => {
    const controller = new AbortController();
    refreshHistory({ signal: controller.signal });
    return () => controller.abort();
  }, [refreshHistory]);

  const classified = useMemo(() => overview?.column_classifications || {}, [overview]);
  const numericCols = useMemo(
    () => (classified.numeric_measures || []).map((c) => c.column_name),
    [classified],
  );
  const categoricalCols = useMemo(
    () => [
      ...(classified.categorical_dimensions || []).map((c) => c.column_name),
      ...(classified.boolean_columns || []).map((c) => c.column_name),
    ],
    [classified],
  );
  const temporalCols = useMemo(
    () => (classified.temporal_dimensions || []).map((c) => c.column_name),
    [classified],
  );
  const identifierCols = useMemo(
    () => (classified.identifier_columns || []).map((c) => c.column_name),
    [classified],
  );
  const allFilterableColumns = useMemo(() => {
    const seen = new Set();
    const out = [];
    Object.values(classified).forEach((arr) => {
      if (Array.isArray(arr)) {
        arr.forEach((col) => {
          if (col?.column_name && !seen.has(col.column_name)) {
            seen.add(col.column_name);
            out.push(col);
          }
        });
      }
    });
    return out;
  }, [classified]);

  const activeFiltersPayload = useMemo(
    () => buildFilterGroupPayload(filterDraft, allFilterableColumns),
    [filterDraft, allFilterableColumns],
  );

  const toggleMultiCol = (list, setList, name) => {
    if (list.includes(name)) {
      setList(list.filter((c) => c !== name));
    } else {
      setList([...list, name]);
    }
  };

  const dispatchAnalysis = async (mode, overrideConfig = null) => {
    if (!selectedDatasetId || !selectedVersionId) {
      return;
    }
    setRunning(true);
    setError(null);
    const common = {
      cleaning_run_id: selectedCleaningRunId || null,
      analysis_name: analysisName.trim() || undefined,
      save_result: saveResult,
    };

    try {
      let res;
      if (mode === 'auto_discovery') {
        res = await runAutoAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          max_recommendations: 10,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'numeric_summary') {
        res = await runNumericAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          columns: selectedNumCols.length > 0 ? selectedNumCols : undefined,
          allow_identifier_metrics: allowIdentifierMetrics,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'categorical_summary') {
        res = await runCategoricalAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          columns: selectedCatCols.length > 0 ? selectedCatCols : undefined,
          top_n: Number(catTopN) || 15,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'grouped_aggregation') {
        const cleanMetrics = (overrideConfig?.metrics || aggMetrics).map((m) => ({
          function: m.function,
          column: m.function === 'COUNT' && !m.column ? null : m.column || null,
        }));
        res = await runGroupedAggregation(selectedDatasetId, selectedVersionId, {
          ...common,
          group_by: overrideConfig?.group_by || aggGroupBy,
          metrics: cleanMetrics,
          limit: Number(aggLimit) || 50,
          include_percentage: aggIncludePct,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'time_trend') {
        const cleanMeasures = (overrideConfig?.measures || trendMeasures).map((m) => ({
          function: m.function,
          column: m.function === 'COUNT' && !m.column ? null : m.column || null,
          ...(m.alias ? { alias: m.alias } : {}),
        }));
        res = await runTrendAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          date_column: overrideConfig?.date_column || trendDateCol,
          granularity: overrideConfig?.granularity || trendGranularity,
          measures: cleanMeasures,
          group_by_column: trendGroupBy || null,
          missing_periods: trendMissingStrategy,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'correlation') {
        res = await runCorrelationAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          columns: corrCols.length >= 2 ? corrCols : undefined,
          method: corrMethod,
          min_sample_size: Number(corrMinSample) || 5,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'distribution') {
        res = await runDistributionAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          column: overrideConfig?.column || distCol,
          bins: Number(distBins) || 10,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'outlier_analysis') {
        res = await runOutlierAnalysis(selectedDatasetId, selectedVersionId, {
          ...common,
          columns: outlierCols.length > 0 ? outlierCols : undefined,
          method: outlierMethod,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      } else if (mode === 'relationship_discovery') {
        res = await runRelationshipDiscovery(selectedDatasetId, selectedVersionId, {
          ...common,
          max_relationships: Number(relMax) || 15,
          min_correlation: Number(relMinCorr) || 0.3,
          filters: activeFiltersPayload,
          ...(overrideConfig || {}),
        });
      }
      setExecution(res);
      notifySuccess('Analysis Complete', `${res?.analysis?.analysis_name || mode} computed.`);
      refreshHistory();
    } catch (err) {
      if (!isCanceledError(err)) {
        setError(err);
        notifyError('Analysis Failed', err.message);
      }
    } finally {
      setRunning(false);
    }
  };

  const handleRunRecommendation = async (rec, idx) => {
    setRunningRecIdx(idx);
    try {
      await dispatchAnalysis(rec.analysis_type, rec.config || {});
      setActiveMode(rec.analysis_type);
    } finally {
      setRunningRecIdx(null);
    }
  };

  const handleLoadHistoryResult = async (item) => {
    setLoadingHistoryId(item.id);
    setError(null);
    try {
      const res = await getAnalysisResult(selectedDatasetId, item.id);
      setExecution(res);
      setActiveMode(item.analysis_type);
    } catch (err) {
      if (!isCanceledError(err)) {
        setError(err);
        notifyError('Failed Loading Saved Result', err.message);
      }
    } finally {
      setLoadingHistoryId('');
    }
  };

  const historyColumns = [
    {
      key: 'analysis_name',
      label: 'Analysis',
      render: (row) => (
        <div>
          <div className="fw-semibold">{row.analysis_name}</div>
          <div className="small text-muted">{row.analysis_type}</div>
        </div>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: 'created_at',
      label: 'Executed',
      render: (row) => <span className="small text-secondary">{formatDateTime(row.created_at)}</span>,
    },
    {
      key: 'actions',
      label: 'Action',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (row) => (
        <button
          type="button"
          className="btn btn-outline-primary btn-sm"
          disabled={row.status !== 'COMPLETED' || loadingHistoryId === row.id}
          onClick={() => handleLoadHistoryResult(row)}
        >
          {loadingHistoryId === row.id ? 'Loading...' : 'View Result'}
        </button>
      ),
    },
  ];

  const selectedDataset = datasets.find((d) => d.id === selectedDatasetId);
  const selectedVersion = versions.find((v) => v.id === selectedVersionId);

  if (!resolvedProjectId) {
    return (
      <div className="d-flex flex-column gap-3">
        <PageHeader
          title="Analytics Studio"
          subtitle="Select a project to analyze CSV dataset versions and cleaned artifacts."
        />
        {projects.length > 0 ? (
          <div className="surface-card p-3">
            <label htmlFor="analytics-project-picker" className="form-label small fw-semibold">
              Choose Project in Active Workspace
            </label>
            <div className="d-flex flex-wrap gap-2">
              <select
                id="analytics-project-picker"
                className="form-select form-select-sm w-auto"
                defaultValue=""
                onChange={(e) => {
                  if (e.target.value) {
                    navigate(`/projects/${e.target.value}/analytics`);
                  }
                }}
              >
                <option value="">Select project...</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <Link to="/projects" className="btn btn-outline-secondary btn-sm">
                Browse All Projects
              </Link>
            </div>
          </div>
        ) : (
          <EmptyState
            title="No Project Selected"
            description="Select or create a project first to launch the Analytics Studio."
            action={
              <Link to="/projects" className="btn btn-primary btn-sm">
                Go to Projects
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
          { label: 'Analytics Studio' },
        ]}
      />

      <PageHeader
        title="Analytics Studio"
        subtitle="Deterministic DuckDB analytical engine with schema role awareness, AST filtering, and automatic recommendations."
        badges={overview?.source_kind && <StatusBadge status="active" label={overview.source_kind} />}
        actions={
          <div className="d-flex flex-wrap gap-2">
            {projects.length > 1 && (
              <select
                aria-label="Switch project"
                className="form-select form-select-sm w-auto"
                value={resolvedProjectId}
                onChange={(e) => navigate(`/projects/${e.target.value}/analytics`)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <Link to={`/projects/${resolvedProjectId}/dashboards`} className="btn btn-outline-primary btn-sm">
              Project Dashboards
            </Link>
            <Link to={`/projects/${resolvedProjectId}/reports`} className="btn btn-outline-secondary btn-sm">
              Reports &amp; Exports
            </Link>
          </div>
        }
      />

      <ErrorAlert error={error} />

      {/* Dataset + Version + Cleaning Run Source Bar */}
      <section className="surface-card p-3" aria-label="Analytical source selector">
        <div className="row g-3 align-items-end">
          <div className="col-12 col-md-4">
            <label htmlFor="analytics-dataset-select" className="form-label small fw-semibold mb-1">
              Dataset
            </label>
            <select
              id="analytics-dataset-select"
              className="form-select form-select-sm"
              value={selectedDatasetId}
              disabled={loadingSource}
              onChange={(e) => {
                setSelectedDatasetId(e.target.value);
                setSelectedCleaningRunId('');
                setExecution(null);
              }}
            >
              {datasets.length === 0 ? (
                <option value="">No datasets uploaded yet</option>
              ) : (
                datasets.map((ds) => (
                  <option key={ds.id} value={ds.id}>
                    {ds.name} ({ds.status})
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="col-12 col-md-4">
            <label htmlFor="analytics-version-select" className="form-label small fw-semibold mb-1">
              Dataset Version
            </label>
            <select
              id="analytics-version-select"
              className="form-select form-select-sm"
              value={selectedVersionId}
              disabled={!selectedDatasetId}
              onChange={(e) => {
                setSelectedVersionId(e.target.value);
                setSelectedCleaningRunId('');
                setExecution(null);
              }}
            >
              {versions
                .filter((v) => String(v.processing_status).toUpperCase() === 'COMPLETED')
                .map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.version_number}{' '}
                    {v.lifecycle_status === 'ACTIVE' || v.is_active ? '(Active)' : ''} •{' '}
                    {v.row_count ?? 0} rows
                  </option>
                ))}
            </select>
          </div>

          <div className="col-12 col-md-4">
            <label htmlFor="analytics-cleaning-select" className="form-label small fw-semibold mb-1">
              Optional Cleaned Artifact
            </label>
            <select
              id="analytics-cleaning-select"
              className="form-select form-select-sm"
              value={selectedCleaningRunId}
              disabled={!selectedVersionId}
              onChange={(e) => {
                setSelectedCleaningRunId(e.target.value);
                setExecution(null);
              }}
            >
              <option value="">Original Analytical Parquet</option>
              {versionCleaningRuns.map((cr) => (
                <option key={cr.id} value={cr.id}>
                  Cleaning Run ({cr.rows_affected ?? 0} affected) • {formatDateTime(cr.completed_at)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {selectedDataset && selectedVersion && overview && (
          <div className="d-flex flex-wrap gap-3 small text-secondary mt-3 pt-2 border-top">
            <span>
              Selected Source: <strong>{selectedDataset.name}</strong> v{selectedVersion.version_number}
              {selectedCleaningRunId ? ' (Cleaned Artifact)' : ' (Base Version)'}
            </span>
            <span>Checksum: <code>{shortDigest(overview.source_checksum_sha256)}</code></span>
            <span>Numeric Measures: <strong>{numericCols.length}</strong></span>
            <span>Dimensions: <strong>{categoricalCols.length}</strong></span>
            <span>Temporal: <strong>{temporalCols.length}</strong></span>
            {identifierCols.length > 0 && (
              <span className="text-muted">
                Identifiers Excluded from Sums: <strong>{identifierCols.length}</strong>
              </span>
            )}
          </div>
        )}
      </section>

      {!selectedDatasetId || !selectedVersionId ? (
        <EmptyState
          title="No Completed Dataset Version Selected"
          description="Upload and process a CSV dataset in this project before running analytics."
          action={
            <Link to={`/projects/${resolvedProjectId}/datasets/upload`} className="btn btn-primary btn-sm">
              Upload CSV Dataset
            </Link>
          }
        />
      ) : loadingOverview && !overview ? (
        <div className="surface-card p-4">
          <LoadingSpinner label="Inspecting dataset analytical schema..." />
        </div>
      ) : (
        <>
          {/* Engine Mode Selector & Builder Form */}
          <section className="surface-card p-3">
            <ul className="nav nav-pills flex-wrap gap-1 mb-3" role="tablist">
              {ANALYSIS_TABS.map((tab) => (
                <li key={tab.key} className="nav-item">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === tab.key}
                    className={`nav-link btn-sm py-1 px-3 ${activeMode === tab.key ? 'active' : 'text-secondary'}`}
                    onClick={() => setActiveMode(tab.key)}
                  >
                    {tab.label}
                  </button>
                </li>
              ))}
            </ul>

            {activeMode === 'auto_discovery' && (
              <div className="d-flex flex-wrap justify-content-between align-items-center gap-3">
                <p className="small text-secondary mb-0">
                  Run automatic schema classification, starter summaries, and ranked analytical recommendations based on your dataset structure.
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={running}
                  onClick={() => dispatchAnalysis('auto_discovery')}
                >
                  {running ? 'Analyzing...' : 'Run Automatic Analysis'}
                </button>
              </div>
            )}

            {activeMode === 'numeric_summary' && (
              <div className="d-flex flex-column gap-3">
                <div>
                  <div className="small fw-semibold mb-1">Numeric Measure Columns</div>
                  <div className="d-flex flex-wrap gap-2">
                    {numericCols.length === 0 ? (
                      <span className="small text-muted">No non-identifier numeric columns found.</span>
                    ) : (
                      numericCols.map((col) => (
                        <label key={col} className="form-check form-check-inline small border rounded px-2 py-1 bg-white">
                          <input
                            type="checkbox"
                            className="form-check-input me-1"
                            checked={selectedNumCols.includes(col)}
                            onChange={() => toggleMultiCol(selectedNumCols, setSelectedNumCols, col)}
                          />
                          {col}
                        </label>
                      ))
                    )}
                  </div>
                </div>
                <label className="form-check small">
                  <input
                    type="checkbox"
                    className="form-check-input"
                    checked={allowIdentifierMetrics}
                    onChange={(e) => setAllowIdentifierMetrics(e.target.checked)}
                  />
                  Include identifier-like numeric columns (explicit override)
                </label>
              </div>
            )}

            {activeMode === 'categorical_summary' && (
              <div className="row g-3">
                <div className="col-12 col-md-9">
                  <div className="small fw-semibold mb-1">Categorical Columns</div>
                  <div className="d-flex flex-wrap gap-2">
                    {categoricalCols.length === 0 ? (
                      <span className="small text-muted">No categorical dimensions detected.</span>
                    ) : (
                      categoricalCols.map((col) => (
                        <label key={col} className="form-check form-check-inline small border rounded px-2 py-1 bg-white">
                          <input
                            type="checkbox"
                            className="form-check-input me-1"
                            checked={selectedCatCols.includes(col)}
                            onChange={() => toggleMultiCol(selectedCatCols, setSelectedCatCols, col)}
                          />
                          {col}
                        </label>
                      ))
                    )}
                  </div>
                </div>
                <div className="col-12 col-md-3">
                  <label htmlFor="cat-top-n" className="form-label small fw-semibold mb-1">
                    Top Categories (N)
                  </label>
                  <input
                    id="cat-top-n"
                    type="number"
                    min={1}
                    max={100}
                    className="form-control form-control-sm"
                    value={catTopN}
                    onChange={(e) => setCatTopN(e.target.value)}
                  />
                </div>
              </div>
            )}

            {activeMode === 'grouped_aggregation' && (
              <div className="d-flex flex-column gap-3">
                <div>
                  <div className="small fw-semibold mb-1">Group By Columns</div>
                  <div className="d-flex flex-wrap gap-2">
                    {[...categoricalCols, ...temporalCols].map((col) => (
                      <label key={col} className="form-check form-check-inline small border rounded px-2 py-1 bg-white">
                        <input
                          type="checkbox"
                          className="form-check-input me-1"
                          checked={aggGroupBy.includes(col)}
                          onChange={() => toggleMultiCol(aggGroupBy, setAggGroupBy, col)}
                        />
                        {col}
                      </label>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="d-flex justify-content-between align-items-center mb-1">
                    <span className="small fw-semibold">Aggregation Metrics</span>
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() =>
                        setAggMetrics([...aggMetrics, { function: 'COUNT', column: '' }])
                      }
                    >
                      + Add Metric
                    </button>
                  </div>
                  <div className="d-flex flex-column gap-2">
                    {aggMetrics.map((m, idx) => (
                      <div key={idx} className="row g-2 align-items-center">
                        <div className="col-4">
                          <select
                            aria-label={`Metric function ${idx + 1}`}
                            className="form-select form-select-sm"
                            value={m.function}
                            onChange={(e) =>
                              setAggMetrics(
                                aggMetrics.map((item, i) =>
                                  i === idx ? { ...item, function: e.target.value } : item,
                                ),
                              )
                            }
                          >
                            {AGG_FUNCTIONS.map((fn) => (
                              <option key={fn} value={fn}>
                                {fn}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="col-6">
                          <select
                            aria-label={`Metric column ${idx + 1}`}
                            className="form-select form-select-sm"
                            value={m.column || ''}
                            onChange={(e) =>
                              setAggMetrics(
                                aggMetrics.map((item, i) =>
                                  i === idx ? { ...item, column: e.target.value } : item,
                                ),
                              )
                            }
                          >
                            <option value="">All rows (*)</option>
                            {(m.function === 'COUNT' || m.function === 'COUNT_DISTINCT'
                              ? allFilterableColumns.map((c) => c.column_name)
                              : numericCols
                            ).map((col) => (
                              <option key={col} value={col}>
                                {col}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="col-2 text-end">
                          {aggMetrics.length > 1 && (
                            <button
                              type="button"
                              className="btn btn-outline-danger btn-sm"
                              onClick={() =>
                                setAggMetrics(aggMetrics.filter((_, i) => i !== idx))
                              }
                            >
                              ✕
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="row g-2">
                  <div className="col-md-3">
                    <label htmlFor="agg-limit" className="form-label small fw-semibold mb-1">
                      Max Groups
                    </label>
                    <input
                      id="agg-limit"
                      type="number"
                      min={1}
                      max={1000}
                      className="form-control form-control-sm"
                      value={aggLimit}
                      onChange={(e) => setAggLimit(e.target.value)}
                    />
                  </div>
                  <div className="col-md-4 d-flex align-items-end">
                    <label className="form-check small">
                      <input
                        type="checkbox"
                        className="form-check-input"
                        checked={aggIncludePct}
                        onChange={(e) => setAggIncludePct(e.target.checked)}
                      />
                      Include group percentages
                    </label>
                  </div>
                </div>
              </div>
            )}

            {activeMode === 'time_trend' && (
              <div className="row g-3">
                <div className="col-md-3">
                  <label htmlFor="trend-date-col" className="form-label small fw-semibold mb-1">
                    Date / Time Column
                  </label>
                  <select
                    id="trend-date-col"
                    className="form-select form-select-sm"
                    value={trendDateCol}
                    onChange={(e) => setTrendDateCol(e.target.value)}
                  >
                    {temporalCols.length === 0 ? (
                      <option value="">No temporal column</option>
                    ) : (
                      temporalCols.map((col) => (
                        <option key={col} value={col}>
                          {col}
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <div className="col-md-2">
                  <label htmlFor="trend-granularity" className="form-label small fw-semibold mb-1">
                    Granularity
                  </label>
                  <select
                    id="trend-granularity"
                    className="form-select form-select-sm"
                    value={trendGranularity}
                    onChange={(e) => setTrendGranularity(e.target.value)}
                  >
                    {['day', 'week', 'month', 'quarter', 'year'].map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-2">
                  <label htmlFor="trend-fn" className="form-label small fw-semibold mb-1">
                    Measure Function
                  </label>
                  <select
                    id="trend-fn"
                    className="form-select form-select-sm"
                    value={trendMeasures[0]?.function || 'COUNT'}
                    onChange={(e) =>
                      setTrendMeasures([{ ...trendMeasures[0], function: e.target.value }])
                    }
                  >
                    {TREND_FUNCTIONS.map((fn) => (
                      <option key={fn} value={fn}>
                        {fn}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-3">
                  <label htmlFor="trend-col" className="form-label small fw-semibold mb-1">
                    Measure Column
                  </label>
                  <select
                    id="trend-col"
                    className="form-select form-select-sm"
                    value={trendMeasures[0]?.column || ''}
                    onChange={(e) =>
                      setTrendMeasures([{ ...trendMeasures[0], column: e.target.value }])
                    }
                  >
                    <option value="">Row count (*)</option>
                    {numericCols.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-2">
                  <label htmlFor="trend-missing" className="form-label small fw-semibold mb-1">
                    Missing Periods
                  </label>
                  <select
                    id="trend-missing"
                    className="form-select form-select-sm"
                    value={trendMissingStrategy}
                    onChange={(e) => setTrendMissingStrategy(e.target.value)}
                  >
                    <option value="omit">Omit</option>
                    <option value="null">Null gap</option>
                    <option value="zero">Fill Zero</option>
                  </select>
                </div>
                <div className="col-md-4">
                  <label htmlFor="trend-group-by" className="form-label small fw-semibold mb-1">
                    Optional Series Breakdown
                  </label>
                  <select
                    id="trend-group-by"
                    className="form-select form-select-sm"
                    value={trendGroupBy}
                    onChange={(e) => setTrendGroupBy(e.target.value)}
                  >
                    <option value="">Single series</option>
                    {categoricalCols.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {activeMode === 'correlation' && (
              <div className="row g-3">
                <div className="col-md-8">
                  <div className="small fw-semibold mb-1">Numeric Columns (min 2)</div>
                  <div className="d-flex flex-wrap gap-2">
                    {numericCols.map((col) => (
                      <label key={col} className="form-check form-check-inline small border rounded px-2 py-1 bg-white">
                        <input
                          type="checkbox"
                          className="form-check-input me-1"
                          checked={corrCols.includes(col)}
                          onChange={() => toggleMultiCol(corrCols, setCorrCols, col)}
                        />
                        {col}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="col-md-2">
                  <label htmlFor="corr-method" className="form-label small fw-semibold mb-1">
                    Method
                  </label>
                  <select
                    id="corr-method"
                    className="form-select form-select-sm"
                    value={corrMethod}
                    onChange={(e) => setCorrMethod(e.target.value)}
                  >
                    <option value="both">Both</option>
                    <option value="pearson">Pearson</option>
                    <option value="spearman">Spearman</option>
                  </select>
                </div>
                <div className="col-md-2">
                  <label htmlFor="corr-min-n" className="form-label small fw-semibold mb-1">
                    Min Sample N
                  </label>
                  <input
                    id="corr-min-n"
                    type="number"
                    min={3}
                    max={1000}
                    className="form-control form-control-sm"
                    value={corrMinSample}
                    onChange={(e) => setCorrMinSample(e.target.value)}
                  />
                </div>
              </div>
            )}

            {activeMode === 'distribution' && (
              <div className="row g-3">
                <div className="col-md-6">
                  <label htmlFor="dist-col" className="form-label small fw-semibold mb-1">
                    Column
                  </label>
                  <select
                    id="dist-col"
                    className="form-select form-select-sm"
                    value={distCol}
                    onChange={(e) => setDistCol(e.target.value)}
                  >
                    {allFilterableColumns.map((c) => (
                      <option key={c.column_name} value={c.column_name}>
                        {c.column_name} ({c.inferred_type})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-md-3">
                  <label htmlFor="dist-bins" className="form-label small fw-semibold mb-1">
                    Histogram Bins
                  </label>
                  <input
                    id="dist-bins"
                    type="number"
                    min={2}
                    max={100}
                    className="form-control form-control-sm"
                    value={distBins}
                    onChange={(e) => setDistBins(e.target.value)}
                  />
                </div>
              </div>
            )}

            {activeMode === 'outlier_analysis' && (
              <div className="row g-3">
                <div className="col-md-8">
                  <div className="small fw-semibold mb-1">Numeric Columns</div>
                  <div className="d-flex flex-wrap gap-2">
                    {numericCols.map((col) => (
                      <label key={col} className="form-check form-check-inline small border rounded px-2 py-1 bg-white">
                        <input
                          type="checkbox"
                          className="form-check-input me-1"
                          checked={outlierCols.includes(col)}
                          onChange={() => toggleMultiCol(outlierCols, setOutlierCols, col)}
                        />
                        {col}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="col-md-4">
                  <label htmlFor="outlier-method" className="form-label small fw-semibold mb-1">
                    Detection Method
                  </label>
                  <select
                    id="outlier-method"
                    className="form-select form-select-sm"
                    value={outlierMethod}
                    onChange={(e) => setOutlierMethod(e.target.value)}
                  >
                    <option value="both">IQR &amp; Z-Score</option>
                    <option value="iqr">IQR Fences Only</option>
                    <option value="zscore">Z-Score Only</option>
                  </select>
                </div>
              </div>
            )}

            {activeMode === 'relationship_discovery' && (
              <div className="row g-3">
                <div className="col-md-3">
                  <label htmlFor="rel-max" className="form-label small fw-semibold mb-1">
                    Max Relationships
                  </label>
                  <input
                    id="rel-max"
                    type="number"
                    min={1}
                    max={50}
                    className="form-control form-control-sm"
                    value={relMax}
                    onChange={(e) => setRelMax(e.target.value)}
                  />
                </div>
                <div className="col-md-3">
                  <label htmlFor="rel-corr" className="form-label small fw-semibold mb-1">
                    Min |Correlation|
                  </label>
                  <input
                    id="rel-corr"
                    type="number"
                    step="0.05"
                    min="0.05"
                    max="0.99"
                    className="form-control form-control-sm"
                    value={relMinCorr}
                    onChange={(e) => setRelMinCorr(e.target.value)}
                  />
                </div>
              </div>
            )}

            {activeMode !== 'auto_discovery' && (
              <div className="mt-3 d-flex flex-column gap-3">
                <FilterBuilder
                  columns={allFilterableColumns}
                  value={filterDraft}
                  onChange={setFilterDraft}
                  compact
                  title="Row Filters (Backend DuckDB Predicate)"
                />
                <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 pt-2 border-top">
                  <div className="d-flex flex-wrap align-items-center gap-3">
                    <input
                      type="text"
                      aria-label="Custom analysis label"
                      className="form-control form-control-sm w-auto"
                      placeholder="Optional run name..."
                      value={analysisName}
                      onChange={(e) => setAnalysisName(e.target.value)}
                    />
                    <label className="form-check small mb-0">
                      <input
                        type="checkbox"
                        className="form-check-input"
                        checked={saveResult}
                        onChange={(e) => setSaveResult(e.target.checked)}
                      />
                      Save result to analytical history
                    </label>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={running}
                    onClick={() => dispatchAnalysis(activeMode)}
                  >
                    {running ? 'Running Analysis...' : 'Execute Analysis'}
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Active Result */}
          {running && !execution ? (
            <div className="surface-card p-4">
              <LoadingSpinner label="Running DuckDB analytical computation..." />
            </div>
          ) : (
            <AnalyticsResultView
              analysisType={activeMode}
              execution={execution}
              onRunRecommendation={handleRunRecommendation}
              runningRecommendationIdx={runningRecIdx}
            />
          )}

          {/* Saved Analytical History */}
          <section className="surface-card p-3" aria-label="Saved analytical history">
            <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
              <div>
                <h2 className="h5 fw-bold mb-0">Saved Analytical History</h2>
                <div className="small text-secondary">
                  Re-open previously computed analytical results pinned by checksum lineage.
                </div>
              </div>
              <select
                aria-label="Filter saved analyses by type"
                className="form-select form-select-sm w-auto"
                value={historyTypeFilter}
                onChange={(e) => {
                  setHistoryTypeFilter(e.target.value);
                  setHistoryOffset(0);
                }}
              >
                <option value="">All Analysis Types</option>
                {ANALYSIS_TABS.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>

            <DataTable
              columns={historyColumns}
              rows={history.items}
              emptyTitle="No saved analyses for this source"
              emptyDescription="Execute Auto Recommendations or any analytical engine above to persist traceable results."
            />
            <PaginationControls
              total={history.total}
              limit={history.limit}
              offset={history.offset}
              onPageChange={setHistoryOffset}
            />
          </section>
        </>
      )}
    </div>
  );
}
