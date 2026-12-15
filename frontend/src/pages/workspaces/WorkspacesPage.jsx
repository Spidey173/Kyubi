import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { createWorkspace, listWorkspaces } from '../../api/workspacesApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/ErrorAlert';
import { PageHeader } from '../../components/PageHeader';
import { PaginationControls } from '../../components/PaginationControls';
import { SearchFilterBar } from '../../components/SearchFilterBar';
import { StatusBadge } from '../../components/StatusBadge';
import { useToast } from '../../context/ToastContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { formatDateTime } from '../../utils/formatters';

const PAGE_LIMIT = 15;

export function WorkspacesPage() {
  const { activeWorkspaceId, activeWorkspace, selectWorkspace, refreshWorkspaces } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortOrder, setSortOrder] = useState('desc');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad } = useLatestRequest();

  const [showCreate, setShowCreate] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [slugInput, setSlugInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);

  const loadWorkspaces = useCallback(
    async ({ signal: externalSignal } = {}) => {
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const res = await listWorkspaces(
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
        if (!isCurrent()) {
          return;
        }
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
    [beginLoad, search, statusFilter, sortBy, sortOrder, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadWorkspaces({ signal: controller.signal });
    return () => controller.abort();
  }, [loadWorkspaces]);

  const handleSort = (columnKey) => {
    setOffset(0);
    if (sortBy === columnKey) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(columnKey);
      setSortOrder('asc');
    }
  };

  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    if (creating) {
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const payload = {
        name: nameInput.trim(),
        ...(slugInput.trim() ? { slug: slugInput.trim() } : {}),
        ...(descInput.trim() ? { description: descInput.trim() } : {}),
      };
      const created = await createWorkspace(payload);
      notifySuccess('Workspace Created', `Switched active tenant to "${created.name}".`);
      setNameInput('');
      setSlugInput('');
      setDescInput('');
      setShowCreate(false);
      await refreshWorkspaces();
      selectWorkspace(created.id);
      await loadWorkspaces();
    } catch (err) {
      setCreateError(err);
      notifyError('Unable to Create Workspace', err.message);
    } finally {
      setCreating(false);
    }
  };

  const activeCount = items.filter((w) => w.status === 'active').length;

  const columns = [
    {
      key: 'name',
      label: 'Workspace',
      sortKey: 'name',
      render: (row) => (
        <div>
          <Link to={`/workspaces/${row.id}`} className="fw-semibold text-decoration-none">
            {row.name}
          </Link>
          <div className="text-muted font-mono-sm">{row.slug}</div>
        </div>
      ),
    },
    {
      key: 'description',
      label: 'Description',
      render: (row) => (
        <span className="text-secondary">{row.description || 'No description'}</span>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (row) => <StatusBadge status={row.status} label={row.status} />,
    },
    {
      key: 'created_at',
      label: 'Created',
      sortKey: 'created_at',
      render: (row) => <span className="text-secondary font-mono-sm">{formatDateTime(row.created_at)}</span>,
    },
    {
      key: 'actions',
      label: 'Actions',
      headerClassName: 'text-end',
      cellClassName: 'text-end',
      render: (row) => {
        const isCurrent = row.id === activeWorkspaceId;
        return (
          <div className="d-inline-flex gap-2">
            <button
              type="button"
              className={`btn btn-sm ${isCurrent ? 'btn-teal' : 'btn-outline-secondary'}`}
              disabled={isCurrent}
              onClick={() => {
                selectWorkspace(row.id);
                notifySuccess('Active Workspace Updated', `Selected "${row.name}".`);
              }}
            >
              {isCurrent ? 'Active' : 'Select'}
            </button>
            <Link to={`/workspaces/${row.id}`} className="btn btn-outline-secondary btn-sm">
              Details
            </Link>
          </div>
        );
      },
    },
  ];

  return (
    <div className="container-fluid px-0">
      <Breadcrumbs items={[{ label: 'Platform', to: '/' }, { label: 'Workspaces' }]} />

      <PageHeader
        eyebrow="02 / PostgreSQL Multi-Tenancy"
        title="Workspaces & Team"
        subtitle="Row-level tenant boundaries isolating teams, SQLAlchemy models, Parquet datasets, and governed views."
        actions={
          <button
            type="button"
            className="btn btn-teal btn-sm"
            onClick={() => setShowCreate((prev) => !prev)}
          >
            {showCreate ? 'Cancel Create' : '+ New Workspace'}
          </button>
        }
        metrics={[
          { label: 'Total Workspaces', value: String(total), hint: 'PostgreSQL' },
          { label: 'Active (Page)', value: String(activeCount), hint: 'Online' },
          { label: 'Selected Tenant', value: activeWorkspace?.name || 'None', hint: 'Scoped' },
        ]}
      />

      {showCreate && (
        <div className="surface-card p-3 mb-4">
          <h2 className="h6 fw-bold mb-3">Create Workspace</h2>
          <ErrorAlert title="Creation Failed" error={createError} />
          <form onSubmit={handleCreateSubmit} className="row g-3">
            <div className="col-md-5">
              <label htmlFor="ws-create-name" className="form-label small fw-semibold">
                Workspace Name <span className="text-danger">*</span>
              </label>
              <input
                id="ws-create-name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                className="form-control form-control-sm"
                placeholder="e.g. Acme Analytics"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
              />
            </div>
            <div className="col-md-3">
              <label htmlFor="ws-create-slug" className="form-label small fw-semibold">
                Slug (optional)
              </label>
              <input
                id="ws-create-slug"
                type="text"
                minLength={2}
                maxLength={80}
                className="form-control form-control-sm"
                placeholder="acme-analytics"
                value={slugInput}
                onChange={(e) => setSlugInput(e.target.value)}
              />
            </div>
            <div className="col-md-4">
              <label htmlFor="ws-create-desc" className="form-label small fw-semibold">
                Description
              </label>
              <input
                id="ws-create-desc"
                type="text"
                maxLength={2000}
                className="form-control form-control-sm"
                placeholder="Organization analytics workspace"
                value={descInput}
                onChange={(e) => setDescInput(e.target.value)}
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
                {creating ? 'Creating...' : 'Create Workspace'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ErrorAlert error={error} onRetry={() => loadWorkspaces()} />

      <SearchFilterBar
        search={search}
        searchLabel="Search Workspaces"
        searchPlaceholder="Filter by name or slug..."
        onSearchChange={(val) => {
          setOffset(0);
          setSearch(val);
        }}
        filters={[
          {
            id: 'ws-status-filter',
            label: 'Status',
            value: statusFilter,
            onChange: (val) => {
              setOffset(0);
              setStatusFilter(val);
            },
            options: [
              { value: '', label: 'All statuses' },
              { value: 'active', label: 'Active' },
              { value: 'suspended', label: 'Suspended' },
            ],
          },
        ]}
        onReset={() => {
          setSearch('');
          setStatusFilter('');
          setOffset(0);
        }}
      />

      <DataTable
        columns={columns}
        rows={items}
        loading={loading}
        sortBy={sortBy}
        sortOrder={sortOrder}
        onSort={handleSort}
        caption="Accessible workspaces"
        emptyTitle="No workspaces found"
        emptyDescription="Create a workspace to organize projects and upload structured CSV datasets."
        emptyAction={
          <button type="button" className="btn btn-teal btn-sm" onClick={() => setShowCreate(true)}>
            Create First Workspace
          </button>
        }
      />

      <PaginationControls
        total={total}
        limit={PAGE_LIMIT}
        offset={offset}
        onPageChange={setOffset}
      />
    </div>
  );
}
