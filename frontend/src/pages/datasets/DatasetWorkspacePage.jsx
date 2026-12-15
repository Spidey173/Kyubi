import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { isCanceledError } from '../../api/client';
import { getDataset, listDatasetVersions } from '../../api/datasetsApi';
import { getActiveVersion } from '../../api/lifecycleApi';
import { Breadcrumbs } from '../../components/Breadcrumbs';
import { ErrorAlert } from '../../components/ErrorAlert';
import { LoadingSpinner } from '../../components/LoadingSpinner';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge } from '../../components/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { useWorkspaceContext } from '../../context/WorkspaceContext';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { DatasetCleaningTab } from './tabs/DatasetCleaningTab';
import { DatasetCompareTab } from './tabs/DatasetCompareTab';
import { DatasetDependenciesTab } from './tabs/DatasetDependenciesTab';
import { DatasetEventsTab } from './tabs/DatasetEventsTab';
import { DatasetLineageTab } from './tabs/DatasetLineageTab';
import { DatasetOverviewTab } from './tabs/DatasetOverviewTab';
import { DatasetProfileTab } from './tabs/DatasetProfileTab';
import { DatasetQualityTab } from './tabs/DatasetQualityTab';
import { DatasetVersionsTab } from './tabs/DatasetVersionsTab';

const ADVANCED_TABS = [
  { id: 'compare', label: 'Version Compare' },
  { id: 'lineage', label: 'Lineage' },
  { id: 'dependencies', label: 'Dependencies & Archive' },
  { id: 'events', label: 'Audit Log' },
];

export function DatasetWorkspacePage() {
  const { datasetId, tab: routeTab } = useParams();
  const { canEditProject } = useAuth();
  const { selectProject, selectWorkspace } = useWorkspaceContext();

  const [activeTab, setActiveTab] = useState(routeTab || 'overview');
  const [showMoreTabs, setShowMoreTabs] = useState(
    ADVANCED_TABS.some((t) => t.id === routeTab),
  );
  const [dataset, setDataset] = useState(null);
  const [versions, setVersions] = useState([]);
  const [activeVersionState, setActiveVersionState] = useState(null);
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [compareIds, setCompareIds] = useState({ source: '', target: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  useEffect(() => {
    if (routeTab) {
      setActiveTab(routeTab);
      if (ADVANCED_TABS.some((t) => t.id === routeTab)) {
        setShowMoreTabs(true);
      }
    }
  }, [routeTab]);

  const loadDatasetContext = useCallback(
    async ({ signal: externalSignal } = {}) => {
      if (!datasetId) {
        cancelLoad();
        setLoading(false);
        return;
      }
      const { signal, isCurrent, cleanup } = beginLoad(externalSignal);
      setLoading(true);
      setError(null);
      try {
        const [dsRes, versRes, activeRes] = await Promise.all([
          getDataset(datasetId, { signal }),
          listDatasetVersions(datasetId, { limit: 50, offset: 0 }, { signal }),
          getActiveVersion(datasetId, { signal }),
        ]);
        if (!isCurrent()) return;
        const verList = versRes.items || [];
        setDataset(dsRes);
        setVersions(verList);
        setActiveVersionState(activeRes);

        setSelectedVersionId((prev) => {
          if (prev && verList.some((v) => v.id === prev)) return prev;
          return activeRes?.active_version?.id || verList[0]?.id || '';
        });

        if (dsRes.workspace_id) selectWorkspace(dsRes.workspace_id);
        if (dsRes.project_id) selectProject(dsRes.project_id);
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
    [beginLoad, cancelLoad, datasetId, selectProject, selectWorkspace],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadDatasetContext({ signal: controller.signal });
    return () => controller.abort();
  }, [loadDatasetContext]);

  if (loading && !dataset) {
    return (
      <div className="surface-card p-4">
        <LoadingSpinner label="Loading dataset workspace..." />
      </div>
    );
  }

  const canEdit = dataset?.project_id ? canEditProject(dataset.project_id) : false;

  const coreTabs = [
    { id: 'overview', label: 'Overview' },
    ...(canEdit ? [{ id: 'cleaning', label: 'Edit & Clean' }] : []),
    { id: 'profile', label: 'Data Profile' },
    { id: 'quality', label: 'Quality' },
    { id: 'versions', label: 'Versions' },
  ];

  const selectedVersion =
    versions.find((v) => v.id === selectedVersionId) ||
    activeVersionState?.active_version ||
    versions[0] ||
    null;

  const showVersionPicker = ['profile', 'quality', 'cleaning', 'lineage'].includes(activeTab);

  return (
    <div className="container-fluid px-0">
      <Breadcrumbs
        items={[
          { label: 'Datasets', to: dataset ? `/projects/${dataset.project_id}/datasets` : '/datasets' },
          { label: dataset?.name || 'Dataset Workspace' },
        ]}
      />

      <PageHeader
        title={dataset?.name || 'Dataset Workspace'}
        subtitle={
          dataset?.description ||
          (canEdit
            ? 'Inspect, clean, and manage CSV versions for analytics and dashboards.'
            : 'Read-only view of dataset schema, quality profile, and versions.')
        }
        badges={
          dataset && (
            <>
              <StatusBadge status={dataset.status} label={dataset.status} />
              {activeVersionState?.has_active_version ? (
                <StatusBadge
                  status="active"
                  label={`Active: v${activeVersionState.active_version.version_number}`}
                />
              ) : (
                <StatusBadge status="neutral" label="No active version" />
              )}
            </>
          )
        }
        actions={
          dataset && (
            <>
              {canEdit && dataset.status === 'active' && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm ${activeTab === 'cleaning' ? 'btn-teal' : 'btn-accent-soft'}`}
                    onClick={() => setActiveTab('cleaning')}
                  >
                    Edit &amp; Clean Data
                  </button>
                  <Link
                    to={`/projects/${dataset.project_id}/datasets/upload?datasetId=${dataset.id}`}
                    className="btn btn-teal btn-sm"
                  >
                    + New Version
                  </Link>
                </>
              )}
              <Link
                to={`/projects/${dataset.project_id}/dashboards`}
                className="btn btn-outline-primary btn-sm"
              >
                Dashboards
              </Link>
            </>
          )
        }
      />

      <ErrorAlert error={error} onRetry={() => loadDatasetContext()} />

      {dataset && (
        <>
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
            <div className="nav-tabs-clean align-items-center" role="tablist" aria-label="Dataset sections">
              {coreTabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === t.id}
                  className={`tab-pill-btn ${activeTab === t.id ? 'active' : ''}`}
                  onClick={() => setActiveTab(t.id)}
                >
                  {t.label}
                </button>
              ))}

              {showMoreTabs &&
                ADVANCED_TABS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === t.id}
                    className={`tab-pill-btn ${activeTab === t.id ? 'active' : ''}`}
                    onClick={() => setActiveTab(t.id)}
                  >
                    {t.label}
                  </button>
                ))}

              <button
                type="button"
                className="btn btn-link btn-sm text-decoration-none text-secondary px-2"
                onClick={() => setShowMoreTabs((prev) => !prev)}
              >
                {showMoreTabs ? 'Less ▴' : 'More ▾'}
              </button>
            </div>

            {showVersionPicker && versions.length > 1 && (
              <div className="d-flex align-items-center gap-2">
                <label htmlFor="target-version-select" className="small fw-semibold text-secondary mb-0">
                  Version:
                </label>
                <select
                  id="target-version-select"
                  className="form-select form-select-sm"
                  style={{ width: 'auto' }}
                  value={selectedVersion?.id || ''}
                  onChange={(e) => setSelectedVersionId(e.target.value)}
                >
                  {versions.map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.version_number} ({v.lifecycle_status})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {activeTab === 'overview' && (
            <DatasetOverviewTab
              dataset={dataset}
              activeVersionState={activeVersionState}
              versions={versions}
              onSelectTab={setActiveTab}
            />
          )}
          {activeTab === 'versions' && (
            <DatasetVersionsTab
              dataset={dataset}
              versions={versions}
              activeVersionState={activeVersionState}
              onReload={loadDatasetContext}
              onQuickCompare={(srcId, tgtId) => {
                setCompareIds({ source: srcId, target: tgtId });
                setShowMoreTabs(true);
                setActiveTab('compare');
              }}
            />
          )}
          {activeTab === 'profile' && (
            <DatasetProfileTab
              datasetId={dataset.id}
              version={selectedVersion}
              isDatasetArchived={dataset.status === 'archived'}
            />
          )}
          {activeTab === 'quality' && (
            <DatasetQualityTab datasetId={dataset.id} version={selectedVersion} />
          )}
          {activeTab === 'cleaning' && (
            <DatasetCleaningTab
              datasetId={dataset.id}
              version={selectedVersion}
              isDatasetArchived={dataset.status === 'archived'}
            />
          )}
          {activeTab === 'compare' && (
            <DatasetCompareTab
              datasetId={dataset.id}
              versions={versions}
              initialSourceId={compareIds.source}
              initialTargetId={compareIds.target}
            />
          )}
          {activeTab === 'lineage' && (
            <DatasetLineageTab datasetId={dataset.id} version={selectedVersion} />
          )}
          {activeTab === 'dependencies' && (
            <DatasetDependenciesTab dataset={dataset} onReload={loadDatasetContext} />
          )}
          {activeTab === 'events' && <DatasetEventsTab datasetId={dataset.id} />}
        </>
      )}
    </div>
  );
}
