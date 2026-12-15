import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { createWorkspaceProject, listWorkspaceProjects } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { UtilityHeader } from '../../components/UtilityHeader';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime } from '../../utils/formatters';

const PAGE_LIMIT = 15;

const HEADER_COPY = {
  admin: {
    title: 'Projects & Roles',
    subtitle: 'Provision multi-tenant PostgreSQL projects, enforce RBAC policies, and oversee FastAPI CSV pipelines.',
    permLabel: 'Admin',
  },
  editor: {
    title: 'Assigned Projects',
    subtitle: 'Stream CSVs through FastAPI, lock Pydantic schemas, and execute DuckDB Parquet queries.',
    permLabel: 'Editor',
  },
  viewer: {
    title: 'Shared Projects',
    subtitle: 'Inspect RBAC-governed DuckDB query views and approved exports in read-only mode.',
    permLabel: 'Read-Only',
  },
};

export function ProjectsPage() {
  const { workspaceId: routeWorkspaceId } = useParams();
  const {
    themeKey,
    isAdmin,
    isViewer,
    getProjectRole,
  } = useAuth();
  const {
    activeWorkspaceId,
    activeWorkspace,
    activeProjectId,
    selectWorkspace,
    selectProject,
    workspaceEpoch,
  } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const effectiveWorkspaceId = routeWorkspaceId || activeWorkspaceId;
  const copy = HEADER_COPY[themeKey] || HEADER_COPY.viewer;

  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortOrder, setSortOrder] = useState('desc');
  const [viewMode, setViewMode] = useState('cards');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const [showCreate, setShowCreate] = useState(false);
  const [projName, setProjName] = useState('');
  const [projSlug, setProjSlug] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);

  useEffect(() => {
    if (routeWorkspaceId && routeWorkspaceId !== activeWorkspaceId) {
      selectWorkspace(routeWorkspaceId);
    }
  }, [routeWorkspaceId, activeWorkspaceId, selectWorkspace]);

  useEffect(() => {
    setItems([]);
    setTotal(0);
    setOffset(0);
    setError(null);
  }, [effectiveWorkspaceId, workspaceEpoch]);

  const loadProjects = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!effectiveWorkspaceId) {
        cancelLoad();
        setItems([]);
        setTotal(0);
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const res = await listWorkspaceProjects(
          effectiveWorkspaceId,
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
        setItems(res.items || []);
        setTotal(res.meta?.total ?? 0);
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
    [beginLoad, cancelLoad, effectiveWorkspaceId, search, statusFilter, sortBy, sortOrder, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadProjects({ signal: controller.signal });
    return () => controller.abort();
  }, [loadProjects]);

  const handleSort = (columnKey) => {
    setOffset(0);
    if (sortBy === columnKey) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(columnKey);
      setSortOrder('asc');
    }
  };

  const handleCreateProject = async (e) => {
    e.preventDefault();
    if (creating || !effectiveWorkspaceId) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createWorkspaceProject(effectiveWorkspaceId, {
        name: projName.trim(),
        ...(projSlug.trim() ? { slug: projSlug.trim() } : {}),
        ...(projDesc.trim() ? { description: projDesc.trim() } : {}),
      });
      selectProject(created.id);
      notifySuccess('Project Created', `"${created.name}" is ready in this workspace.`);
      setProjName('');
      setProjSlug('');
      setProjDesc('');
      setShowCreate(false);
      await loadProjects();
    } catch (err) {
      setCreateError(err);
      notifyError('Unable to Create Project', err.message);
    } finally {
      setCreating(false);
    }
  };

  const renderRoleChip = (projectId) => {
    const role = (getProjectRole(projectId) || (isAdmin ? 'ADMIN' : 'VIEWER')).toUpperCase();
    const cls =
      role === 'ADMIN'
        ? 'role-chip--admin'
        : role === 'EDITOR'
        ? 'role-chip--editor'
        : 'role-chip--viewer';
    return <span className={`role-chip ${cls}`}>{role}</span>;
  };

  const activeProjectsCount = items.filter((p) => p.status === 'active').length;

  const columns = [
    {
      key: 'name',
      label: 'Project',
      sortKey: 'name',
      render: (p) => (
        <div>
          <Link
            to={`/projects/${p.id}`}
            onClick={() => selectProject(p.id)}
            className="fw-semibold text-decoration-none"
          >
            {p.name}
          </Link>
          <div className="text-muted font-mono-sm">{p.slug}</div>
        </div>
      ),
    },
    {
      key: 'role',
      label: 'Your Role',
      render: (p) => renderRoleChip(p.id),
    },
    {
      key: 'status',
      label: 'Status',
      render: (p) => <StatusBadge status={p.status} label={p.status} />,
    },
    {
      key: 'updated_at',
      label: 'Updated',
      sortKey: 'updated_at',
      render: (p) => <span className="text-secondary font-mono-sm">{formatDateTime(p.updated_at)}</span>,
    },
    {
      key: 'actions',
      label: 'Actions',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (p) => (
        <div className="d-inline-flex gap-2">
          {isViewer ? (
            <Link
              to={`/projects/${p.id}/dashboards`}
              onClick={() => selectProject(p.id)}
              className="btn btn-teal btn-sm"
            >
              Dashboards
            </Link>
          ) : (
            <>
              <Link
                to={`/projects/${p.id}/datasets`}
                onClick={() => selectProject(p.id)}
                className={`btn btn-sm ${p.id === activeProjectId ? 'btn-teal' : 'btn-outline-secondary'}`}
              >
                Datasets
              </Link>
              <Link
                to={`/projects/${p.id}`}
                onClick={() => selectProject(p.id)}
                className="btn btn-outline-secondary btn-sm"
              >
                {isAdmin ? 'Roles' : 'Open'}
              </Link>
            </>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="container-fluid px-0">
      {isAdmin && (
        <Breadcrumbs
          items={[
            { label: 'Workspaces', to: '/workspaces' },
            ...(activeWorkspace
              ? [{ label: activeWorkspace.name, to: `/workspaces/${activeWorkspace.id}` }]
              : []),
            { label: 'Projects & Roles' },
          ]}
        />
      )}

      <UtilityHeader
        eyebrow="01 / PostgreSQL · Projects & RBAC"
        title={copy.title}
        subtitle={copy.subtitle}
        actions={
          <>
            {isAdmin && effectiveWorkspaceId && (
              <>
                <Link to="/tasks" className="btn btn-outline-secondary btn-sm">
                  Tasks &amp; Alerts
                </Link>
                <button
                  type="button"
                  className="btn btn-teal btn-sm"
                  onClick={() => setShowCreate((prev) => !prev)}
                >
                  {showCreate ? 'Cancel' : '+ New Project'}
                </button>
              </>
            )}
            {!isAdmin && activeProjectId && (
              <>
                <Link
                  to={`/projects/${activeProjectId}/${isViewer ? 'dashboards' : 'datasets'}`}
                  className="btn btn-outline-secondary btn-sm"
                >
                  {isViewer ? 'Dashboards' : 'CSV Datasets'}
                </Link>
                <Link to="/my-tasks" className="btn btn-teal btn-sm">
                  My Tasks
                </Link>
              </>
            )}
          </>
        }
        metrics={[
          { label: isAdmin ? 'Total Projects' : 'Assigned Projects', value: String(total), hint: 'Scoped' },
          { label: 'Active (Page)', value: String(activeProjectsCount), hint: 'Live' },
          { label: 'Access Level', value: copy.permLabel, hint: 'RBAC' },
          { label: 'Tenant', value: activeWorkspace?.name || 'None' },
        ]}
      />

      {isViewer && (
        <div className="readonly-notice-banner" role="status">
          <span className="font-mono-sm fw-bold">READ-ONLY</span>
          <span>
            Viewing <strong>{activeWorkspace?.name || 'this workspace'}</strong> as a Viewer.
            Upload, edit, and role-management actions are restricted.
          </span>
        </div>
      )}

      {!effectiveWorkspaceId ? (
        <EmptyState
          title="No Workspace Selected"
          description={
            isAdmin
              ? 'Choose an existing workspace or create a new one before managing projects.'
              : 'You have not been added to a workspace yet. Please ask your Admin for access.'
          }
          action={
            isAdmin && (
              <Link to="/workspaces" className="btn btn-teal btn-sm">
                Go to Workspaces
              </Link>
            )
          }
        />
      ) : (
        <>
          {isAdmin && showCreate && (
            <div className="surface-card p-3 mb-4">
              <h2 className="h6 fw-bold mb-3">Create New Analytics Project</h2>
              <ErrorAlert title="Project Creation Failed" error={createError} />
              <form onSubmit={handleCreateProject} className="row g-3">
                <div className="col-md-4">
                  <label htmlFor="proj-create-name" className="form-label small fw-semibold">
                    Project Name <span className="text-danger">*</span>
                  </label>
                  <input
                    id="proj-create-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={150}
                    className="form-control form-control-sm"
                    placeholder="e.g. Regional KPIs"
                    value={projName}
                    onChange={(e) => setProjName(e.target.value)}
                  />
                </div>
                <div className="col-md-3">
                  <label htmlFor="proj-create-slug" className="form-label small fw-semibold">
                    Slug (optional)
                  </label>
                  <input
                    id="proj-create-slug"
                    type="text"
                    minLength={2}
                    maxLength={80}
                    className="form-control form-control-sm"
                    placeholder="regional-kpis"
                    value={projSlug}
                    onChange={(e) => setProjSlug(e.target.value)}
                  />
                </div>
                <div className="col-md-5">
                  <label htmlFor="proj-create-desc" className="form-label small fw-semibold">
                    Description
                  </label>
                  <input
                    id="proj-create-desc"
                    type="text"
                    maxLength={2000}
                    className="form-control form-control-sm"
                    placeholder="Structured CSV dataset workspace"
                    value={projDesc}
                    onChange={(e) => setProjDesc(e.target.value)}
                  />
                </div>
                <div className="col-12 d-flex justify-content-end gap-2">
                  <button
                    type="button"
                    className="btn btn-outline-secondary btn-sm"
                    disabled={creating}
                    onClick={() => setShowCreate(false)}
                  >
                    Close
                  </button>
                  <button type="submit" className="btn btn-teal btn-sm" disabled={creating}>
                    {creating ? 'Creating...' : 'Create Project'}
                  </button>
                </div>
              </form>
            </div>
          )}

          <ErrorAlert error={error} onRetry={() => loadProjects()} />

          <div className="d-flex flex-wrap align-items-end justify-content-between gap-2 mb-3">
            <div className="flex-grow-1">
              <SearchFilterBar
                search={search}
                searchLabel="Search Projects"
                searchPlaceholder="Filter accessible projects..."
                onSearchChange={(val) => {
                  setOffset(0);
                  setSearch(val);
                }}
                filters={[
                  {
                    id: 'proj-status-filter',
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
            </div>

            <div className="btn-group mb-3" role="group" aria-label="View mode">
              <button
                type="button"
                className={`btn btn-sm ${viewMode === 'cards' ? 'btn-teal' : 'btn-outline-secondary'}`}
                onClick={() => setViewMode('cards')}
              >
                Cards
              </button>
              <button
                type="button"
                className={`btn btn-sm ${viewMode === 'table' ? 'btn-teal' : 'btn-outline-secondary'}`}
                onClick={() => setViewMode('table')}
              >
                Table
              </button>
            </div>
          </div>

          {viewMode === 'cards' ? (
            loading ? (
              <div className="surface-card p-4" aria-busy="true">
                <LoadingSpinner label="Loading projects..." />
              </div>
            ) : items.length === 0 ? (
              <EmptyState
                title="No accessible projects found"
                description="Only projects you are authorized to access in this workspace appear here."
                action={
                  isAdmin && (
                    <button
                      type="button"
                      className="btn btn-teal btn-sm"
                      onClick={() => setShowCreate(true)}
                    >
                      Create First Project
                    </button>
                  )
                }
              />
            ) : (
              <div className="row g-3 mb-4">
                {items.map((p) => (
                  <div key={p.id} className="col-md-6 col-xl-4">
                    <article className="project-card">
                      <div className="d-flex justify-content-between align-items-start gap-2 mb-2">
                        <div className="min-w-0">
                          <Link
                            to={`/projects/${p.id}`}
                            onClick={() => selectProject(p.id)}
                            className="h6 fw-bold text-decoration-none d-block text-truncate mb-0"
                            style={{ fontFamily: 'var(--font-display)', color: 'var(--text-primary)' }}
                          >
                            {p.name}
                          </Link>
                          <div className="text-muted font-mono-sm text-truncate">{p.slug}</div>
                        </div>
                        {renderRoleChip(p.id)}
                      </div>

                      <p className="text-secondary small flex-grow-1 mb-3">
                        {p.description || 'Structured CSV analytics project with automated profiling and dashboards.'}
                      </p>

                      <div className="d-flex justify-content-between align-items-center mb-3 pt-2 border-top">
                        <StatusBadge status={p.status} label={p.status} />
                        <span className="text-muted font-mono-sm" style={{ fontSize: '0.72rem' }}>
                          {formatDateTime(p.updated_at)}
                        </span>
                      </div>

                      <div className="d-flex flex-wrap gap-2">
                        {isViewer ? (
                          <Link
                            to={`/projects/${p.id}/dashboards`}
                            onClick={() => selectProject(p.id)}
                            className="btn btn-teal btn-sm flex-grow-1"
                          >
                            View Dashboards
                          </Link>
                        ) : (
                          <>
                            <Link
                              to={`/projects/${p.id}/datasets`}
                              onClick={() => selectProject(p.id)}
                              className="btn btn-teal btn-sm flex-grow-1"
                            >
                              Datasets
                            </Link>
                            <Link
                              to={`/projects/${p.id}/dashboards`}
                              onClick={() => selectProject(p.id)}
                              className="btn btn-outline-secondary btn-sm"
                            >
                              Dashboards
                            </Link>
                            <Link
                              to={`/projects/${p.id}`}
                              onClick={() => selectProject(p.id)}
                              className="btn btn-outline-secondary btn-sm"
                            >
                              {isAdmin ? 'Roles' : 'Open'}
                            </Link>
                          </>
                        )}
                      </div>
                    </article>
                  </div>
                ))}
              </div>
            )
          ) : (
            <DataTable
              columns={columns}
              rows={items}
              loading={loading}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSort={handleSort}
              caption="Workspace analytics projects"
              emptyTitle="No accessible projects found"
              emptyDescription="Only projects you are authorized to access in this workspace appear here."
              emptyAction={
                isAdmin && (
                  <button
                    type="button"
                    className="btn btn-teal btn-sm"
                    onClick={() => setShowCreate(true)}
                  >
                    Create Project
                  </button>
                )
              }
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
