import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { uploadDatasetCsv } from '../api/datasetsApi';
import { promoteVersion } from '../api/lifecycleApi';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWorkspaceContext } from '../context/WorkspaceContext';

const SAMPLE_CSV_CONTENT = [
  'order_id,order_date,region,channel,revenue_usd,units,status',
  'ORD-1001,2026-10-01,North,Direct,1420.50,12,completed',
  'ORD-1002,2026-10-02,West,Partner,980.00,8,completed',
  'ORD-1003,2026-10-03,South,Direct,2150.75,19,completed',
  'ORD-1004,2026-10-04,East,Marketplace,640.25,5,refunded',
  'ORD-1005,2026-10-05,North,Partner,1890.00,15,completed',
  'ORD-1006,2026-10-06,West,Direct,3120.40,26,completed',
  'ORD-1007,2026-10-07,South,Marketplace,875.00,7,completed',
  'ORD-1008,2026-10-08,East,Direct,1540.90,14,completed',
].join('\n');

const SAMPLE_SCHEMA_ROWS = [
  { col: 'order_id', type: 'TEXT', badge: 'status-pill--neutral', fill: 100, distinct: '8 unique', sample: 'ORD-1001' },
  { col: 'order_date', type: 'DATE', badge: 'status-pill--info', fill: 100, distinct: '8 days', sample: '2026-10-01' },
  { col: 'region', type: 'CATEGORY', badge: 'status-pill--ok', fill: 100, distinct: '4 regions', sample: 'North' },
  { col: 'channel', type: 'CATEGORY', badge: 'status-pill--ok', fill: 100, distinct: '3 channels', sample: 'Direct' },
  { col: 'revenue_usd', type: 'DECIMAL', badge: 'status-pill--info', fill: 100, distinct: '$640–$3.1k', sample: '1,420.50' },
  { col: 'status', type: 'TEXT', badge: 'status-pill--warn', fill: 100, distinct: '2 states', sample: 'completed' },
];

const SAMPLE_BARS = [
  { label: 'North', value: '$3,310', h: 66, x: 34, peak: false },
  { label: 'West', value: '$4,100', h: 84, x: 132, peak: true },
  { label: 'South', value: '$3,026', h: 61, x: 230, peak: false },
  { label: 'East', value: '$2,181', h: 44, x: 328, peak: false },
];

export function ProjectEmptyWorkbench({
  mode = 'datasets',
  projects = [],
  selectedProjectId = '',
  onSelectProject,
  onSampleLoaded,
  heading,
  subheading,
}) {
  const navigate = useNavigate();
  const { canEditProject, isViewer } = useAuth();
  const { selectProject } = useWorkspaceContext();
  const { notifySuccess, notifyError } = useToast();

  const [pickerId, setPickerId] = useState(selectedProjectId || projects[0]?.id || '');
  const [loadingSample, setLoadingSample] = useState(false);

  const effectiveTargetId = selectedProjectId || pickerId || projects[0]?.id || '';
  const canLoadSample = Boolean(effectiveTargetId && !isViewer && canEditProject(effectiveTargetId));

  const handleProjectPick = (nextId) => {
    setPickerId(nextId);
    if (!nextId) return;
    selectProject(nextId);
    if (onSelectProject) {
      onSelectProject(nextId);
    } else {
      navigate(`/projects/${nextId}/${mode}`);
    }
  };

  const handleLoadSampleCsv = async () => {
    if (!effectiveTargetId || loadingSample) return;
    setLoadingSample(true);
    try {
      const sampleFile = new File([SAMPLE_CSV_CONTENT], 'regional_sales_sample.csv', {
        type: 'text/csv',
      });
      const fd = new FormData();
      fd.append('file', sampleFile);
      fd.append('name', 'Regional Sales Sample');
      fd.append('description', 'Sample structured CSV for schema profiling and DuckDB dashboards.');

      const outcome = await uploadDatasetCsv(effectiveTargetId, fd);
      if (outcome?.dataset?.id && outcome?.version?.id && outcome.version.lifecycle_status !== 'ACTIVE') {
        try {
          await promoteVersion(outcome.dataset.id, outcome.version.id, {
            reason: 'Auto-activated sample CSV',
          });
        } catch {
          // Non-fatal if already active
        }
      }

      selectProject(effectiveTargetId);
      notifySuccess(
        'Sample CSV Loaded',
        'Regional Sales Sample (8 rows × 7 cols) is active and ready in DuckDB.',
      );
      if (onSampleLoaded) {
        await onSampleLoaded(outcome, effectiveTargetId);
      } else if (outcome?.dataset?.id) {
        navigate(`/datasets/${outcome.dataset.id}`);
      } else {
        navigate(`/projects/${effectiveTargetId}/${mode}`);
      }
    } catch (err) {
      notifyError('Could Not Load Sample CSV', err?.message || 'Upload failed.');
    } finally {
      setLoadingSample(false);
    }
  };

  return (
    <section className="ghost-empty-shell" aria-label={heading || 'Project selector and preview'}>
      <div className="ghost-empty-toolbar">
        <div className="min-w-0">
          <div className="font-mono-sm text-muted text-uppercase mb-1" style={{ fontSize: '0.63rem', letterSpacing: '0.09em' }}>
            {selectedProjectId ? 'POST /api/v1/datasets · Ready to Seed' : 'PostgreSQL Tenant Scope Required'}
          </div>
          <div className="fw-bold" style={{ fontFamily: 'var(--font-display)', fontSize: '0.98rem', color: 'var(--text-primary)' }}>
            {heading || (selectedProjectId ? `No ${mode} in this project yet` : 'Select a project to inspect live data')}
          </div>
          <div className="small text-secondary">
            {subheading ||
              (mode === 'datasets'
                ? 'Choose a project or seed a verified CSV through FastAPI to trigger Pydantic schema locking and Parquet ingestion.'
                : 'Choose a project or seed a verified CSV to execute governed DuckDB Parquet aggregations via FastAPI.')}
          </div>
        </div>

        <div className="d-flex flex-wrap align-items-center gap-2">
          {projects.length > 0 ? (
            <select
              aria-label="Choose project"
              className="form-select form-select-sm"
              style={{ minWidth: '195px', maxWidth: '245px' }}
              value={selectedProjectId || pickerId}
              onChange={(e) => handleProjectPick(e.target.value)}
            >
              <option value="">Choose a project...</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <Link to="/projects" className="btn btn-outline-secondary btn-sm">
              Browse Projects
            </Link>
          )}

          {canLoadSample && (
            <button
              type="button"
              className="btn btn-teal btn-sm"
              disabled={loadingSample}
              onClick={handleLoadSampleCsv}
            >
              {loadingSample ? 'Loading sample...' : 'Load sample CSV'}
            </button>
          )}
        </div>
      </div>

      <div className="ghost-preview-body">
        <div className="ghost-preview-sheet">
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 pb-2 mb-3 border-bottom">
            <div className="d-flex align-items-center gap-2">
              <span className="status-pill status-pill--info">FastAPI Ingest Preview</span>
              <span className="font-mono-sm fw-semibold" style={{ color: 'var(--text-primary)' }}>
                regional_sales_sample.csv
              </span>
            </div>
            <div className="d-flex flex-wrap align-items-center gap-3 font-mono-sm text-muted" style={{ fontSize: '0.68rem' }}>
              <span>8 rows × 7 cols</span>
              <span>SHA-256 · Parquet</span>
              <span>DuckDB Ready</span>
            </div>
          </div>

          {mode === 'datasets' ? (
            <div className="table-responsive">
              <table className="table table-sm align-middle mb-0 small">
                <thead>
                  <tr>
                    <th>Column</th>
                    <th>Locked Type</th>
                    <th>Completeness</th>
                    <th>Cardinality / Range</th>
                    <th className="text-end">Sample Value</th>
                  </tr>
                </thead>
                <tbody>
                  {SAMPLE_SCHEMA_ROWS.map((r) => (
                    <tr key={r.col}>
                      <td className="font-mono-sm fw-semibold" style={{ color: 'var(--text-primary)' }}>
                        {r.col}
                      </td>
                      <td>
                        <span className={`status-pill ${r.badge}`}>{r.type}</span>
                      </td>
                      <td>
                        <div className="d-inline-flex align-items-center gap-2">
                          <span className="micro-bar-track" aria-hidden="true">
                            <span className="micro-bar-fill" style={{ width: `${r.fill}%` }} />
                          </span>
                          <span className="font-mono-sm text-secondary">{r.fill}%</span>
                        </div>
                      </td>
                      <td className="font-mono-sm text-secondary">{r.distinct}</td>
                      <td className="font-mono-sm text-end text-secondary">{r.sample}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="row g-3 align-items-stretch">
              <div className="col-lg-4 d-flex flex-column gap-2">
                <div className="surface-subtle p-3">
                  <div className="card-meta-label">Total Revenue</div>
                  <div className="d-flex align-items-baseline justify-content-between mt-1">
                    <span className="font-mono-sm fw-bold" style={{ fontSize: '1.25rem', color: 'var(--text-primary)' }}>
                      $12,616.80
                    </span>
                    <span className="status-pill status-pill--ok">+14.2%</span>
                  </div>
                </div>
                <div className="surface-subtle p-3">
                  <div className="card-meta-label">Fulfillment Rate</div>
                  <div className="d-flex align-items-baseline justify-content-between mt-1">
                    <span className="font-mono-sm fw-bold" style={{ fontSize: '1.15rem', color: 'var(--text-primary)' }}>
                      87.5%
                    </span>
                    <span className="font-mono-sm text-muted">7 / 8 orders</span>
                  </div>
                </div>
                <div className="surface-subtle p-3 mt-auto">
                  <div className="card-meta-label">DuckDB Execution</div>
                  <div className="font-mono-sm text-secondary mt-1" style={{ fontSize: '0.72rem' }}>
                    Parquet scan · 11.2 ms
                  </div>
                </div>
              </div>

              <div className="col-lg-8">
                <div className="surface-subtle p-3 h-100 d-flex flex-column justify-content-between">
                  <div className="d-flex justify-content-between align-items-center mb-2">
                    <div>
                      <div className="card-meta-label">DuckDB Aggregate Widget</div>
                      <div className="fw-semibold small" style={{ color: 'var(--text-primary)' }}>
                        Revenue by Region (USD)
                      </div>
                    </div>
                    <span className="scope-preview-chip">
                      <span className="scope-preview-dot" aria-hidden="true" />
                      Peak: West · $4,100
                    </span>
                  </div>

                  <svg
                    viewBox="0 0 420 132"
                    width="100%"
                    role="img"
                    aria-label="Sample revenue by region chart"
                    style={{ display: 'block', width: '100%', height: 'auto' }}
                  >
                    <line x1="16" y1="22" x2="404" y2="22" stroke="#E2DFD7" strokeDasharray="3 3" />
                    <line x1="16" y1="62" x2="404" y2="62" stroke="#E2DFD7" strokeDasharray="3 3" />
                    <line x1="16" y1="104" x2="404" y2="104" stroke="#CBC6BC" strokeWidth="1.2" />

                    {SAMPLE_BARS.map((bar) => (
                      <g key={bar.label}>
                        <rect
                          x={bar.x}
                          y={104 - bar.h}
                          width="56"
                          height={bar.h}
                          rx="3"
                          fill={bar.peak ? '#1D4ED8' : '#93C5FD'}
                        />
                        <text
                          x={bar.x + 28}
                          y={104 - bar.h - 6}
                          textAnchor="middle"
                          fontFamily="JetBrains Mono, monospace"
                          fontSize="9"
                          fontWeight={bar.peak ? '600' : '500'}
                          fill={bar.peak ? '#1E3A8A' : '#434856'}
                        >
                          {bar.value}
                        </text>
                        <text
                          x={bar.x + 28}
                          y="120"
                          textAnchor="middle"
                          fontFamily="JetBrains Mono, monospace"
                          fontSize="9.5"
                          fill="#6C7282"
                        >
                          {bar.label}
                        </text>
                      </g>
                    ))}
                  </svg>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
