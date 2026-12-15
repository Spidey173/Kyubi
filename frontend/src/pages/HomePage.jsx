import { ErrorAlert } from '../components/ErrorAlert';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { StatusBadge } from '../components/StatusBadge';
import { useSystemDiagnostics } from '../hooks/useSystemDiagnostics';

export function HomePage() {
  const { loading, error, health, systemInfo, refresh } = useSystemDiagnostics();

  const appCheck = health?.application;
  const dbCheck = health?.database;
  const storageCheck = health?.storage;

  return (
    <div className="container-fluid px-0">
      <div className="d-flex flex-wrap justify-content-between align-items-center mb-4 gap-2">
        <div>
          <h1 className="h3 fw-bold mb-1">Platform Foundation Console</h1>
          <p className="text-secondary mb-0">
            Live backend connectivity, separate database health diagnostics, and multi-tenant architecture overview.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-outline-secondary btn-sm"
          onClick={refresh}
          disabled={loading}
        >
          {loading ? 'Checking...' : 'Refresh Diagnostics'}
        </button>
      </div>

      {loading && !health && !error && (
        <div className="mb-3">
          <LoadingSpinner label="Connecting to backend diagnostics..." />
        </div>
      )}

      <ErrorAlert
        title="Backend Connection Issue"
        message={error}
        onRetry={refresh}
      />

      <div className="row g-3 mb-4">
        <div className="col-md-4">
          <div className="surface-card p-3 h-100">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <span className="text-muted small fw-semibold text-uppercase">Application Health</span>
              <StatusBadge
                status={appCheck?.status || (error ? 'offline' : 'neutral')}
                label={appCheck?.status === 'healthy' ? 'Online' : error ? 'Offline' : 'Checking'}
              />
            </div>
            <div className="fw-semibold fs-5">
              {appCheck ? appCheck.service : 'Unavailable'}
            </div>
            <div className="small text-muted mt-1">
              {appCheck ? `v${appCheck.version} · ${appCheck.environment}` : 'Awaiting API response'}
            </div>
          </div>
        </div>

        <div className="col-md-4">
          <div className="surface-card p-3 h-100">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <span className="text-muted small fw-semibold text-uppercase">Database Connectivity</span>
              <StatusBadge
                status={dbCheck?.status || 'neutral'}
                label={dbCheck?.status || 'Unknown'}
              />
            </div>
            <div className="fw-semibold fs-5">
              {dbCheck?.latency_ms != null ? `${dbCheck.latency_ms} ms` : 'No Probe Data'}
            </div>
            <div className="small text-muted mt-1">
              {dbCheck?.detail || 'PostgreSQL / SQLAlchemy connectivity probe'}
            </div>
          </div>
        </div>

        <div className="col-md-4">
          <div className="surface-card p-3 h-100">
            <div className="d-flex justify-content-between align-items-center mb-2">
              <span className="text-muted small fw-semibold text-uppercase">Storage Abstraction</span>
              <StatusBadge
                status={storageCheck?.status || 'neutral'}
                label={storageCheck?.status || 'Unknown'}
              />
            </div>
            <div className="fw-semibold fs-5 text-capitalize">
              {storageCheck?.metadata?.backend || systemInfo?.storage_backend || 'Unknown'}
            </div>
            <div className="small text-muted mt-1">
              {storageCheck?.detail || 'Streaming storage readiness check'}
            </div>
          </div>
        </div>
      </div>

      <div className="row g-4">
        <div className="col-12">
          <div className="surface-card p-4">
            <h2 className="h5 fw-bold mb-3">Multi-Tenant Platform Hierarchy</h2>
            <p className="small text-secondary mb-3">
              Strict tenant isolation at the workspace tier with independent project-level RBAC
              roles (ADMIN, EDITOR, VIEWER).
            </p>
            <div>
              {(systemInfo?.hierarchy || [
                'Platform',
                'Company / Workspace',
                'Users & Projects',
                'Project Members (ADMIN | EDITOR | VIEWER)',
                'Datasets & Dataset Versions',
                'Data Quality Reports',
                'Dashboards & Charts',
                'Exports',
              ]).map((node, index) => (
                <div
                  key={node}
                  className="hierarchy-node"
                  style={{ marginLeft: `${Math.min(index * 10, 40)}px` }}
                >
                  {node}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
