import { Bar, Line } from 'react-chartjs-2';
import {
  DEFAULT_SERIES_PALETTE,
  ensureChartsRegistered,
  formatDisplayValue,
  hexWithAlpha,
} from '../../utils/chartSetup';
import { StatusBadge } from '../StatusBadge';
import { shortDigest } from '../../utils/formatters';

ensureChartsRegistered();

function ResultWarnings({ warnings = [], disclaimer = null, note = null }) {
  return (
    <>
      {Array.isArray(warnings) && warnings.length > 0 && (
        <div className="alert alert-warning small mb-3" role="status">
          <strong>Analytical Warnings:</strong>
          <ul className="mb-0 ps-3 mt-1">
            {warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {(disclaimer || note) && (
        <div className="small text-muted border-top pt-2 mt-3">{disclaimer || note}</div>
      )}
    </>
  );
}

function AutoDiscoveryResult({ result, onRunRecommendation, runningRecommendationIdx }) {
  const recs = Array.isArray(result?.recommended_analyses) ? result.recommended_analyses : [];
  const qc = result?.quality_context;
  const cols = Array.isArray(result?.columns) ? result.columns : [];

  return (
    <div className="d-flex flex-column gap-3">
      {qc && (
        <div className="surface-subtle p-3 rounded border">
          <div className="small fw-semibold mb-2">Dataset Quality Context</div>
          <div className="d-flex flex-wrap gap-3 small">
            <span>Rows: <strong>{Number(qc.total_rows ?? 0).toLocaleString()}</strong></span>
            <span>Missing: <strong>{qc.missing_percentage != null ? `${Number(qc.missing_percentage).toFixed(2)}%` : '—'}</strong></span>
            <span>Duplicates: <strong>{Number(qc.duplicate_rows ?? 0).toLocaleString()}</strong></span>
            <span>Columns w/ Issues: <strong>{qc.columns_with_issues ?? 0}</strong></span>
            <span>Total Quality Issues: <strong>{qc.issue_count ?? 0}</strong></span>
          </div>
        </div>
      )}

      <div>
        <h3 className="h6 fw-bold mb-2">Recommended Analytical Views ({recs.length})</h3>
        {recs.length === 0 ? (
          <div className="alert alert-info small mb-0">
            The backend could not generate automatic analytical views for this dataset state (e.g., empty rows or identifier-only columns). Inspect warnings or configure a manual analysis below.
          </div>
        ) : (
          <div className="row g-3">
            {recs.map((rec, idx) => (
              <div key={`${rec.analysis_type}-${idx}`} className="col-12 col-lg-6">
                <div className="surface-card p-3 h-100 d-flex flex-column justify-content-between gap-2">
                  <div>
                    <div className="d-flex justify-content-between align-items-start gap-2 mb-1">
                      <span className="fw-semibold">{rec.title}</span>
                      <StatusBadge status="info" label={rec.analysis_type} />
                    </div>
                    <p className="small text-secondary mb-2">{rec.reason}</p>
                    {rec.config && (
                      <div className="small text-muted">
                        Target config:{' '}
                        <code>
                          {JSON.stringify(
                            Object.fromEntries(
                              Object.entries(rec.config).filter(([, v]) => v !== null && v !== undefined),
                            ),
                          )}
                        </code>
                      </div>
                    )}
                  </div>
                  {onRunRecommendation && (
                    <div className="text-end pt-2 border-top">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={runningRecommendationIdx === idx}
                        onClick={() => onRunRecommendation(rec, idx)}
                      >
                        {runningRecommendationIdx === idx ? 'Executing...' : 'Open & Run Analysis'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {cols.length > 0 && (
        <div>
          <h3 className="h6 fw-bold mb-2">Detected Column Roles</h3>
          <div className="table-scroll-container" style={{ maxHeight: 260 }}>
            <table className="table table-sm table-hover small mb-0">
              <thead className="table-light">
                <tr>
                  <th>Column</th>
                  <th>Inferred Type</th>
                  <th>Role</th>
                  <th>Identifier?</th>
                  <th className="text-end">Distinct</th>
                  <th className="text-end">Missing %</th>
                </tr>
              </thead>
              <tbody>
                {cols.map((c) => (
                  <tr key={c.column_name}>
                    <td className="fw-semibold">{c.column_name}</td>
                    <td>{c.inferred_type}</td>
                    <td>
                      <StatusBadge status="neutral" label={c.analytical_role} />
                    </td>
                    <td>{c.is_identifier_like ? 'Yes' : 'No'}</td>
                    <td className="text-end">{Number(c.distinct_count ?? 0).toLocaleString()}</td>
                    <td className="text-end">
                      {c.missing_percentage != null ? `${Number(c.missing_percentage).toFixed(1)}%` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function NumericSummaryResult({ result }) {
  const cols = Array.isArray(result?.columns) ? result.columns : [];
  if (cols.length === 0) {
    return <div className="small text-muted">No eligible numeric columns summarized.</div>;
  }

  const chartData = {
    labels: cols.map((c) => c.column_name),
    datasets: [
      {
        label: 'Mean',
        data: cols.map((c) => c.mean),
        backgroundColor: hexWithAlpha(DEFAULT_SERIES_PALETTE[0], 0.8),
      },
      {
        label: 'Median',
        data: cols.map((c) => c.median),
        backgroundColor: hexWithAlpha(DEFAULT_SERIES_PALETTE[1], 0.8),
      },
    ],
  };

  return (
    <div className="d-flex flex-column gap-3">
      <div style={{ height: 240 }}>
        <Bar
          data={chartData}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom' } },
          }}
        />
      </div>

      <div className="table-scroll-container">
        <table className="table table-sm table-hover small mb-0">
          <thead className="table-light">
            <tr>
              <th>Column</th>
              <th className="text-end">Valid</th>
              <th className="text-end">Missing</th>
              <th className="text-end">Min</th>
              <th className="text-end">Mean</th>
              <th className="text-end">Median</th>
              <th className="text-end">Max</th>
              <th className="text-end">Std Dev</th>
              <th className="text-end">IQR</th>
              <th className="text-end">Outliers</th>
            </tr>
          </thead>
          <tbody>
            {cols.map((c) => (
              <tr key={c.column_name}>
                <td className="fw-semibold">{c.column_name}</td>
                <td className="text-end">{formatDisplayValue(c.valid_count)}</td>
                <td className="text-end">{formatDisplayValue(c.missing_count)}</td>
                <td className="text-end">{formatDisplayValue(c.min)}</td>
                <td className="text-end">{formatDisplayValue(c.mean)}</td>
                <td className="text-end">{formatDisplayValue(c.median)}</td>
                <td className="text-end">{formatDisplayValue(c.max)}</td>
                <td className="text-end">{formatDisplayValue(c.stddev)}</td>
                <td className="text-end">{formatDisplayValue(c.iqr)}</td>
                <td className="text-end">{formatDisplayValue(c.outlier_count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CategoricalSummaryResult({ result }) {
  const cols = Array.isArray(result?.columns) ? result.columns : [];
  if (cols.length === 0) {
    return <div className="small text-muted">No categorical columns summarized.</div>;
  }

  return (
    <div className="row g-3">
      {cols.map((col, idx) => {
        const topVals = Array.isArray(col.top_values) ? col.top_values : [];
        const color = DEFAULT_SERIES_PALETTE[idx % DEFAULT_SERIES_PALETTE.length];
        return (
          <div key={col.column_name} className="col-12 col-lg-6">
            <div className="surface-subtle border rounded p-3 h-100">
              <div className="d-flex justify-content-between align-items-center mb-2">
                <h4 className="h6 fw-bold mb-0">{col.column_name}</h4>
                <span className="small text-muted">
                  Distinct: <strong>{Number(col.distinct_count ?? 0).toLocaleString()}</strong>
                </span>
              </div>
              {topVals.length > 0 && (
                <div style={{ height: 210 }} className="mb-2">
                  <Bar
                    data={{
                      labels: topVals.map((v) => String(v.value ?? 'NULL')),
                      datasets: [
                        {
                          label: 'Row Count',
                          data: topVals.map((v) => v.count),
                          backgroundColor: hexWithAlpha(color, 0.85),
                        },
                      ],
                    }}
                    options={{
                      responsive: true,
                      maintainAspectRatio: false,
                      plugins: { legend: { display: false } },
                    }}
                  />
                </div>
              )}
              <div className="small text-secondary">
                Non-null: {Number(col.non_null_count ?? 0).toLocaleString()} • Missing:{' '}
                {Number(col.missing_count ?? 0).toLocaleString()}
                {col.remaining_distinct_count > 0 &&
                  ` • ${col.remaining_distinct_count} more distinct (${col.remaining_row_count} rows)`}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function GroupedAggregationResult({ result }) {
  const groupCols = Array.isArray(result?.group_by) ? result.group_by : [];
  const metrics = Array.isArray(result?.metrics) ? result.metrics : [];
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const primaryDim = groupCols[0];

  if (rows.length === 0) {
    return <div className="small text-muted">Zero grouped rows matched.</div>;
  }

  const labels = rows.map((r) => groupCols.map((g) => String(r[g] ?? 'NULL')).join(' / '));
  const datasets = metrics.map((m, idx) => {
    const color = DEFAULT_SERIES_PALETTE[idx % DEFAULT_SERIES_PALETTE.length];
    return {
      label: `${m.function}(${m.column || '*'})`,
      data: rows.map((r) => r[m.alias]),
      backgroundColor: hexWithAlpha(color, 0.85),
    };
  });

  return (
    <div className="d-flex flex-column gap-3">
      {primaryDim && datasets.length > 0 && (
        <div style={{ height: 260 }}>
          <Bar
            data={{ labels: labels.slice(0, 25), datasets: datasets.map((d) => ({ ...d, data: d.data.slice(0, 25) })) }}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              plugins: { legend: { position: 'bottom' } },
            }}
          />
        </div>
      )}

      <div className="table-scroll-container" style={{ maxHeight: 320 }}>
        <table className="table table-sm table-hover small mb-0">
          <thead className="table-light">
            <tr>
              {groupCols.map((g) => (
                <th key={g}>{g}</th>
              ))}
              <th className="text-end">Rows</th>
              {metrics.map((m) => (
                <th key={m.alias} className="text-end">
                  {m.alias}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => (
              <tr key={idx}>
                {groupCols.map((g) => (
                  <td key={g} className="fw-medium">
                    {formatDisplayValue(row[g])}
                  </td>
                ))}
                <td className="text-end">{formatDisplayValue(row._group_count)}</td>
                {metrics.map((m) => (
                  <td key={m.alias} className="text-end">
                    {formatDisplayValue(row[m.alias])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TrendResult({ result }) {
  const points = Array.isArray(result?.points) ? result.points : [];
  const measures = Array.isArray(result?.measures) ? result.measures : [];
  const groupCol = result?.group_by_column;

  if (points.length === 0) {
    return <div className="small text-muted">No valid dates found for this trend query.</div>;
  }

  let labels;
  let datasets;
  if (groupCol) {
    labels = Array.from(new Set(points.map((p) => p.period)));
    const groups = Array.from(new Set(points.map((p) => p.series_group || 'Unknown')));
    const alias = measures[0]?.alias;
    const lookup = new Map(points.map((p) => [`${p.period}::${p.series_group}`, p[alias]]));
    datasets = groups.map((g, idx) => {
      const color = DEFAULT_SERIES_PALETTE[idx % DEFAULT_SERIES_PALETTE.length];
      return {
        label: g,
        data: labels.map((lb) => lookup.get(`${lb}::${g}`) ?? null),
        borderColor: color,
        backgroundColor: hexWithAlpha(color, 0.2),
        tension: 0.2,
      };
    });
  } else {
    labels = points.map((p) => p.period);
    datasets = measures.map((m, idx) => {
      const color = DEFAULT_SERIES_PALETTE[idx % DEFAULT_SERIES_PALETTE.length];
      return {
        label: m.alias,
        data: points.map((p) => p[m.alias]),
        borderColor: color,
        backgroundColor: hexWithAlpha(color, 0.2),
        tension: 0.2,
      };
    });
  }

  return (
    <div className="d-flex flex-column gap-3">
      <div className="small text-secondary d-flex flex-wrap gap-3">
        <span>Date Column: <strong>{result.date_column}</strong></span>
        <span>Granularity: <strong>{result.granularity}</strong></span>
        <span>Valid Dates: <strong>{Number(result.valid_date_count ?? 0).toLocaleString()}</strong></span>
        <span>Invalid Dates: <strong>{Number(result.invalid_date_count ?? 0).toLocaleString()}</strong></span>
      </div>
      <div style={{ height: 260 }}>
        <Line
          data={{ labels, datasets }}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom' } },
          }}
        />
      </div>
      <div className="table-scroll-container" style={{ maxHeight: 240 }}>
        <table className="table table-sm table-hover small mb-0">
          <thead className="table-light">
            <tr>
              <th>Period</th>
              {groupCol && <th>{groupCol}</th>}
              <th className="text-end">Observations</th>
              {measures.map((m) => (
                <th key={m.alias} className="text-end">
                  {m.alias}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {points.map((pt, idx) => (
              <tr key={idx}>
                <td className="fw-medium">{pt.period}</td>
                {groupCol && <td>{pt.series_group}</td>}
                <td className="text-end">{formatDisplayValue(pt.observation_count)}</td>
                {measures.map((m) => (
                  <td key={m.alias} className="text-end">
                    {formatDisplayValue(pt[m.alias])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CorrelationResult({ result }) {
  const cols = Array.isArray(result?.columns) ? result.columns : [];
  const pearson = result?.pearson_matrix || {};
  const spearman = result?.spearman_matrix || {};
  const activeMatrix = Object.keys(pearson).length > 0 ? pearson : spearman;
  const pairs = Array.isArray(result?.pairs) ? result.pairs : [];

  return (
    <div className="d-flex flex-column gap-3">
      {cols.length > 0 && Object.keys(activeMatrix).length > 0 && (
        <div>
          <h4 className="h6 fw-bold mb-2">
            Correlation Matrix ({Object.keys(pearson).length > 0 ? 'Pearson r' : 'Spearman rho'})
          </h4>
          <div className="table-scroll-container">
            <table className="table table-bordered table-sm small text-center mb-0">
              <thead className="table-light">
                <tr>
                  <th className="text-start">Column</th>
                  {cols.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {cols.map((rowCol) => (
                  <tr key={rowCol}>
                    <th className="text-start bg-light">{rowCol}</th>
                    {cols.map((colCol) => {
                      const val = activeMatrix?.[rowCol]?.[colCol];
                      const alpha =
                        typeof val === 'number' ? Math.min(0.8, Math.max(0.08, Math.abs(val) * 0.65)) : 0;
                      const bg =
                        typeof val === 'number'
                          ? val >= 0
                            ? `rgba(15, 118, 110, ${alpha})`
                            : `rgba(220, 38, 38, ${alpha})`
                          : 'transparent';
                      return (
                        <td key={colCol} style={{ backgroundColor: bg }}>
                          {val != null ? Number(val).toFixed(3) : '—'}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {pairs.length > 0 && (
        <div className="table-scroll-container" style={{ maxHeight: 240 }}>
          <table className="table table-sm table-hover small mb-0">
            <thead className="table-light">
              <tr>
                <th>Column A</th>
                <th>Column B</th>
                <th className="text-end">Sample N</th>
                <th className="text-end">Pearson r</th>
                <th className="text-end">Spearman rho</th>
                <th>Strength</th>
              </tr>
            </thead>
            <tbody>
              {pairs.map((p, idx) => (
                <tr key={idx}>
                  <td className="fw-medium">{p.column_a}</td>
                  <td className="fw-medium">{p.column_b}</td>
                  <td className="text-end">{formatDisplayValue(p.sample_count)}</td>
                  <td className="text-end">{p.pearson_r != null ? Number(p.pearson_r).toFixed(4) : '—'}</td>
                  <td className="text-end">
                    {p.spearman_rho != null ? Number(p.spearman_rho).toFixed(4) : '—'}
                  </td>
                  <td>
                    <StatusBadge status="info" label={p.strength || 'n/a'} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function DistributionResult({ result }) {
  if (result?.distribution_kind === 'categorical' && result?.categorical) {
    return <CategoricalSummaryResult result={{ columns: [result.categorical] }} />;
  }
  const num = result?.numeric;
  if (!num) {
    return <div className="small text-muted">No distribution payload available.</div>;
  }
  const bins = Array.isArray(num.bins) ? num.bins : [];
  return (
    <div className="d-flex flex-column gap-3">
      <div className="d-flex flex-wrap gap-3 small">
        <span>Min: <strong>{formatDisplayValue(num.min)}</strong></span>
        <span>Q25: <strong>{formatDisplayValue(num.quantiles?.q25)}</strong></span>
        <span>Median: <strong>{formatDisplayValue(num.median)}</strong></span>
        <span>Q75: <strong>{formatDisplayValue(num.quantiles?.q75)}</strong></span>
        <span>Max: <strong>{formatDisplayValue(num.max)}</strong></span>
        <span>Mean: <strong>{formatDisplayValue(num.mean)}</strong></span>
        <span>Std Dev: <strong>{formatDisplayValue(num.stddev)}</strong></span>
        <span>Outliers: <strong>{formatDisplayValue(num.outlier_count)}</strong></span>
      </div>
      {bins.length > 0 && (
        <div style={{ height: 250 }}>
          <Bar
            data={{
              labels: bins.map((b) => `${b.lower_bound}–${b.upper_bound}`),
              datasets: [
                {
                  label: 'Observation Count',
                  data: bins.map((b) => b.count),
                  backgroundColor: hexWithAlpha(DEFAULT_SERIES_PALETTE[0], 0.8),
                  borderColor: DEFAULT_SERIES_PALETTE[0],
                  borderWidth: 1,
                },
              ],
            }}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              plugins: { legend: { display: false } },
            }}
          />
        </div>
      )}
    </div>
  );
}

function OutliersResult({ result }) {
  const cols = Array.isArray(result?.columns) ? result.columns : [];
  if (cols.length === 0) {
    return <div className="small text-muted">No numeric columns checked for outliers.</div>;
  }
  return (
    <div className="d-flex flex-column gap-3">
      <div className="table-scroll-container">
        <table className="table table-sm table-hover small mb-0">
          <thead className="table-light">
            <tr>
              <th>Column</th>
              <th className="text-end">Valid N</th>
              <th className="text-end">Anomalies</th>
              <th className="text-end">Anomaly %</th>
              <th>IQR Fences</th>
              <th>Z-Score Bounds</th>
              <th>Sample Values</th>
            </tr>
          </thead>
          <tbody>
            {cols.map((c) => (
              <tr key={c.column_name}>
                <td className="fw-semibold">{c.column_name}</td>
                <td className="text-end">{formatDisplayValue(c.valid_count)}</td>
                <td className="text-end">{formatDisplayValue(c.anomaly_count)}</td>
                <td className="text-end">{c.anomaly_percentage != null ? `${c.anomaly_percentage}%` : '—'}</td>
                <td>
                  {c.iqr_summary
                    ? `[${formatDisplayValue(c.iqr_summary.lower_fence)}, ${formatDisplayValue(c.iqr_summary.upper_fence)}]`
                    : '—'}
                </td>
                <td>
                  {c.zscore_summary?.lower_bound != null
                    ? `[${formatDisplayValue(c.zscore_summary.lower_bound)}, ${formatDisplayValue(c.zscore_summary.upper_bound)}]`
                    : '—'}
                </td>
                <td>
                  {Array.isArray(c.examples) && c.examples.length > 0
                    ? c.examples
                        .slice(0, 3)
                        .map((ex) => `${ex.value} (#${ex.row_position})`)
                        .join(', ')
                    : 'None'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RelationshipResult({ result }) {
  const rels = Array.isArray(result?.relationships) ? result.relationships : [];
  if (rels.length === 0) {
    return (
      <div className="alert alert-info small mb-0">
        No significant column relationships exceeded the configured strength thresholds.
      </div>
    );
  }
  return (
    <div className="table-scroll-container">
      <table className="table table-sm table-hover small mb-0">
        <thead className="table-light">
          <tr>
            <th>Type</th>
            <th>Columns</th>
            <th>Method</th>
            <th className="text-end">Strength</th>
            <th>Explanation</th>
          </tr>
        </thead>
        <tbody>
          {rels.map((rel, idx) => (
            <tr key={idx}>
              <td>
                <StatusBadge status="info" label={rel.relationship_type} />
              </td>
              <td className="fw-semibold">{Array.isArray(rel.columns) ? rel.columns.join(', ') : ''}</td>
              <td>{rel.method}</td>
              <td className="text-end">
                {rel.strength_score != null ? Number(rel.strength_score).toFixed(4) : '—'} (
                {rel.strength_metric})
              </td>
              <td>{rel.explanation}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AnalyticsResultView({
  analysisType,
  execution,
  onRunRecommendation = null,
  runningRecommendationIdx = null,
}) {
  if (!execution || !execution.result) {
    return null;
  }
  const result = execution.result;
  const effectiveType = execution.analysis?.analysis_type || analysisType;
  const checksum = execution.analysis?.source_checksum_sha256 || execution.source_checksum_sha256;

  return (
    <div className="surface-card p-3">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 border-bottom pb-2 mb-3">
        <div>
          <h2 className="h5 fw-bold mb-0">
            {execution.analysis?.analysis_name || 'Analytical Result'}
          </h2>
          <div className="small text-secondary mt-1 d-flex flex-wrap gap-3">
            <span>Engine: <strong>{execution.analysis?.engine_name || 'duckdb'}</strong></span>
            {result.matched_rows != null && (
              <span>Matched Rows: <strong>{Number(result.matched_rows).toLocaleString()}</strong></span>
            )}
            {result.filter_rules_applied > 0 && (
              <span>Filter Rules Active: <strong>{result.filter_rules_applied}</strong></span>
            )}
            {checksum && (
              <span>
                Source SHA-256: <code>{shortDigest(checksum)}</code>
              </span>
            )}
          </div>
        </div>
        <div className="d-flex align-items-center gap-2">
          <StatusBadge status="completed" label={effectiveType} />
        </div>
      </div>

      {effectiveType === 'auto_discovery' && (
        <AutoDiscoveryResult
          result={result}
          onRunRecommendation={onRunRecommendation}
          runningRecommendationIdx={runningRecommendationIdx}
        />
      )}
      {effectiveType === 'numeric_summary' && <NumericSummaryResult result={result} />}
      {effectiveType === 'categorical_summary' && <CategoricalSummaryResult result={result} />}
      {effectiveType === 'grouped_aggregation' && <GroupedAggregationResult result={result} />}
      {effectiveType === 'time_trend' && <TrendResult result={result} />}
      {effectiveType === 'correlation' && <CorrelationResult result={result} />}
      {effectiveType === 'distribution' && <DistributionResult result={result} />}
      {effectiveType === 'outlier_analysis' && <OutliersResult result={result} />}
      {effectiveType === 'relationship_discovery' && <RelationshipResult result={result} />}

      <ResultWarnings
        warnings={result.warnings}
        disclaimer={result.disclaimer}
        note={result.note}
      />
    </div>
  );
}
