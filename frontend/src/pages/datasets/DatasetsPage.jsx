import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getDatasetVersion, listProjectDatasets } from '../../api/datasetsApi';
import { listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { ProjectEmptyWorkbench } from '../../components/ProjectEmptyWorkbench';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime, formatNumber } from '../../utils/formatters';

const PAGE_LIMIT = 15;

export function DatasetsPage() {
  const { projectId: routeProjectId } = useParams();
  const navigate = useNavigate();
  const { canEditProject } = useAuth();
  const {
    activeWorkspaceId,
    activeWorkspace,
    activeProjectId,
    selectProject,
    workspaceEpoch,
  } = useWorkspaceContext();

  const effectiveProjectId = routeProjectId || activeProjectId;
  const canUpload = effectiveProjectId ? canEditProject(effectiveProjectId) : false;

  const [workspaceProjects, setWorkspaceProjects] = useState([]);
  const [datasets, setDatasets] = useState([]);
  const [versionMetaById, setVersionMetaById] = useState({});
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortOrder, setSortOrder] = useState('desc');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  useEffect(() => {
    if (routeProjectId && routeProjectId !== activeProjectId) {
      selectProject(routeProjectId);
    }
  }, [routeProjectId, activeProjectId, selectProject]);

  useEffect(() => {
    setDatasets([]);
    setVersionMetaById({});
    setTotal(0);
    setOffset(0);
    setError(null);
  }, [activeWorkspaceId, workspaceEpoch]);

  useEffect(() => {
    if (!activeWorkspaceId) {
      setWorkspaceProjects([]);
      return undefined;
    }
    const controller = new AbortController();
    listWorkspaceProjects(activeWorkspaceId, { limit: 100, offset: 0 }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setWorkspaceProjects(res.items || []);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isCanceledError(err)) {
          setWorkspaceProjects([]);
        }
      });
    return () => controller.abort();
  }, [activeWorkspaceId, workspaceEpoch]);

  const loadDatasets = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!effectiveProjectId) {
        cancelLoad();
        setDatasets([]);
        setVersionMetaById({});
        setTotal(0);
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const res = await listProjectDatasets(
          effectiveProjectId,
          {
            search: search.trim() || undefined,
            status: statusFilter || undefined,
            sort_by: sortBy,
            sort_order: sortOrder,
            limit: PAGE_LIMIT,
            offset,
          },
          { signal },
        );
        if (!isCurrent()) return;
        const list = res.items || [];
        setDatasets(list);
        setTotal(res.meta?.total ?? 0);

        const activeItems = list.filter((d) => d.active_version_id);
        if (activeItems.length > 0) {
          const results = await Promise.allSettled(
            activeItems.map((d) =>
              getDatasetVersion(d.id, d.active_version_id, { signal }).then((v) => ({
                datasetId: d.id,
                version: v,
              })),
            ),
          );
          if (!isCurrent()) return;
          const nextMap = {};
          for (const outcome of results) {
            if (outcome.status === 'fulfilled') {
              nextMap[outcome.value.datasetId] = outcome.value.version;
            }
          }
          setVersionMetaById(nextMap);
        } else {
          setVersionMetaById({});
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
    [beginLoad, cancelLoad, effectiveProjectId, search, statusFilter, sortBy, sortOrder, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadDatasets({ signal: controller.signal });
    return () => controller.abort();
  }, [loadDatasets]);

  const handleSort = (columnKey) => {
    setOffset(0);
    if (sortBy === columnKey) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(columnKey);
      setSortOrder('asc');
    }
  };

  const selectedProject = workspaceProjects.find((p) => p.id === effectiveProjectId) || null;
  const activeVersionCount = datasets.filter((d) => Boolean(d.active_version_id)).length;
  const totalRowsLoaded = Object.values(versionMetaById).reduce(
    (sum, ver) => sum + (Number(ver?.row_count) || 0),
    0,
  );

  const columns = [
    {
      key: 'name',
      label: 'Dataset',
      sortKey: 'name',
      render: (ds) => (
        <div>
          <Link to={`/datasets/${ds.id}`} className="fw-semibold text-decoration-none">
            {ds.name}
          </Link>
          {ds.description && <div className="text-muted small">{ds.description}</div>}
        </div>
      ),
    },
    {
      key: 'status',
      label: 'Lifecycle Status',
      render: (ds) => <StatusBadge status={ds.status} label={ds.status} />,
    },
    {
      key: 'active_version',
      label: 'Active Version',
      render: (ds) => {
        const activeVer = versionMetaById[ds.id];
        if (!ds.active_version_id) {
          return <StatusBadge status="neutral" label="None active" />;
        }
        return (
          <StatusBadge
            status="active"
            label={activeVer ? `v${activeVer.version_number} ACTIVE` : 'Active'}
          />
        );
      },
    },
    {
      key: 'dimensions',
      label: 'Rows / Columns',
      render: (ds) => {
        const activeVer = versionMetaById[ds.id];
        if (!activeVer) {
          return <span className="text-muted">Inspect versions</span>;
        }
        return (
          <span className="font-mono-sm">
            {formatNumber(activeVer.row_count)} &times; {formatNumber(activeVer.column_count)}
          </span>
        );
      },
    },
    {
      key: 'updated_at',
      label: 'Updated',
      sortKey: 'updated_at',
      render: (ds) => (
        <div>
          <div className="font-mono-sm">{formatDateTime(ds.updated_at)}</div>
          <div className="text-muted font-mono-sm">Rev {ds.lifecycle_revision}</div>
        </div>
      ),
    },
    {
      key: 'actions',
      label: 'Actions',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (ds) => (
        <div className="d-inline-flex gap-2">
          <Link to={`/datasets/${ds.id}`} className="btn btn-outline-secondary btn-sm">
            Inspect
          </Link>
          {canUpload && ds.status === 'active' && (
            <Link
              to={`/projects/${ds.project_id}/datasets/upload?datasetId=${ds.id}`}
              className="btn btn-outline-secondary btn-sm"
            >
              + New Version
            </Link>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="container-fluid px-0">
      <Breadcrumbs
        items={[
          { label: 'Projects', to: '/projects' },
          ...(selectedProject
            ? [{ label: selectedProject.name, to: `/projects/${selectedProject.id}` }]
            : []),
          { label: 'Datasets' },
        ]}
      />

      <PageHeader
        eyebrow="04 / FastAPI Ingest · Parquet Storage"
        title="CSV Datasets"
        subtitle={
          selectedProject
            ? `Versioned CSV ingestion, SHA-256 checksums, Pydantic schema locks, and DuckDB Parquet tables in "${selectedProject.name}".`
            : activeWorkspace
              ? `Choose a project in "${activeWorkspace.name}" to inspect FastAPI CSV ingestion and Parquet tables.`
              : 'Select a workspace and project to inspect datasets.'
        }
        actions={
          <div className="d-flex flex-wrap align-items-center gap-2">
            {workspaceProjects.length > 0 && (
              <select
                aria-label="Filter by project"
                className="form-select form-select-sm"
                style={{ minWidth: '190px' }}
                value={effectiveProjectId || ''}
                onChange={(e) => {
                  const nextProj = e.target.value;
                  selectProject(nextProj);
                  setOffset(0);
                  if (nextProj) {
                    navigate(`/projects/${nextProj}/datasets`);
                  }
                }}
              >
                <option value="">Select a project...</option>
                {workspaceProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.status})
                  </option>
                ))}
              </select>
            )}
            {effectiveProjectId && canUpload && (
              <Link
                to={`/projects/${effectiveProjectId}/datasets/upload`}
                className="btn btn-teal btn-sm"
              >
                + Upload CSV
              </Link>
            )}
            {effectiveProjectId && !canUpload && (
              <span className="role-chip role-chip--viewer">Read-Only</span>
            )}
          </div>
        }
        metrics={
          effectiveProjectId
            ? [
                { label: 'Total Datasets', value: String(total), hint: 'PostgreSQL' },
                { label: 'Active Versions', value: String(activeVersionCount), hint: 'Immutable' },
                { label: 'Rows Indexed', value: formatNumber(totalRowsLoaded), hint: 'DuckDB Parquet' },
                { label: 'Project', value: selectedProject?.name || 'Active' },
              ]
            : null
        }
      />

      {!effectiveProjectId ? (
        <ProjectEmptyWorkbench
          mode="datasets"
          projects={workspaceProjects}
          selectedProjectId=""
          onSelectProject={(nextId) => {
            setOffset(0);
            navigate(`/projects/${nextId}/datasets`);
          }}
        />
      ) : (
        <>
          <ErrorAlert error={error} onRetry={() => loadDatasets()} />

          <SearchFilterBar
            search={search}
            searchLabel="Search Datasets"
            searchPlaceholder="Filter datasets by name or description..."
            onSearchChange={(val) => {
              setOffset(0);
              setSearch(val);
            }}
            filters={[
              {
                id: 'ds-status-filter',
                label: 'Status',
                value: statusFilter,
                onChange: (val) => {
                  setOffset(0);
                  setStatusFilter(val);
                },
                options: [
                  { value: '', label: 'All statuses' },
                  { value: 'active', label: 'Active' },
                  { value: 'archived', label: 'Archived' },
                ],
              },
            ]}
            onReset={() => {
              setSearch('');
              setStatusFilter('');
              setOffset(0);
            }}
          />

          {!loading && datasets.length === 0 && !search && !statusFilter ? (
            <ProjectEmptyWorkbench
              mode="datasets"
              projects={workspaceProjects}
              selectedProjectId={effectiveProjectId}
              heading="No CSV datasets in this project yet"
              subheading="Upload a CSV file or load the sample dataset to preview schema inference and profiling."
              onSampleLoaded={async () => {
                await loadDatasets();
              }}
            />
          ) : (
            <DataTable
              columns={columns}
              rows={datasets}
              loading={loading}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSort={handleSort}
              caption="Project CSV datasets"
              emptyTitle="No datasets match your filters"
              emptyDescription="Try clearing the search query or status filter."
            />
          )}

          <PaginationControls
            total={total}
            limit={PAGE_LIMIT}
            offset={offset}
            onPageChange={setOffset}
          />
        </>
      )}
    </div>
  );
}
