/**
 * Lightweight domain-agnostic SVG relationship diagram visualizing dataset provenance
 * and downstream dependencies without heavy external graph libraries.
 */
export function LineageGraph({
  versionNumber,
  rawFilename,
  hasProfile,
  cleaningRunsCount,
  analysesCount,
  visibleWidgetsCount,
  redactedWidgetsCount,
  publishedRevisionsCount,
  exportJobsCount,
}) {
  const nodes = [
    {
      x: 20,
      y: 70,
      title: 'Raw CSV Upload',
      sub: rawFilename || 'Immutable source',
      fill: '#f1f5f9',
      stroke: '#64748b',
    },
    {
      x: 200,
      y: 70,
      title: `Version v${versionNumber}`,
      sub: 'Analytical Parquet',
      fill: '#ccfbf1',
      stroke: '#0f766e',
    },
    {
      x: 380,
      y: 16,
      title: 'Quality Profile',
      sub: hasProfile ? 'Computed' : 'Pending',
      fill: hasProfile ? '#dcfce7' : '#f8fafc',
      stroke: hasProfile ? '#166534' : '#94a3b8',
    },
    {
      x: 380,
      y: 70,
      title: `Cleaning (${cleaningRunsCount})`,
      sub: 'Derived Parquet',
      fill: cleaningRunsCount > 0 ? '#dbeafe' : '#f8fafc',
      stroke: cleaningRunsCount > 0 ? '#1d4ed8' : '#94a3b8',
    },
    {
      x: 380,
      y: 124,
      title: `Analyses (${analysesCount})`,
      sub: 'Saved results',
      fill: analysesCount > 0 ? '#fef3c7' : '#f8fafc',
      stroke: analysesCount > 0 ? '#92400e' : '#94a3b8',
    },
    {
      x: 560,
      y: 42,
      title: `Widgets (${visibleWidgetsCount + redactedWidgetsCount})`,
      sub:
        redactedWidgetsCount > 0
          ? `${visibleWidgetsCount} visible / ${redactedWidgetsCount} redacted`
          : 'Dashboard bindings',
      fill: visibleWidgetsCount + redactedWidgetsCount > 0 ? '#e0e7ff' : '#f8fafc',
      stroke: visibleWidgetsCount + redactedWidgetsCount > 0 ? '#4338ca' : '#94a3b8',
    },
    {
      x: 560,
      y: 102,
      title: `Pub Revs (${publishedRevisionsCount})`,
      sub: `Exports: ${exportJobsCount ?? 0}`,
      fill: publishedRevisionsCount > 0 ? '#dcfce7' : '#f8fafc',
      stroke: publishedRevisionsCount > 0 ? '#166534' : '#94a3b8',
    },
  ];

  const edges = [
    [160, 92, 200, 92],
    [340, 82, 380, 38],
    [340, 92, 380, 92],
    [340, 102, 380, 146],
    [520, 92, 560, 64],
    [520, 146, 560, 124],
  ];

  return (
    <div className="surface-card p-3">
      <div className="table-scroll-container">
        <svg
          viewBox="0 0 725 180"
          width="100%"
          style={{ minWidth: '580px', maxHeight: '210px' }}
          role="img"
          aria-label={`Lineage diagram for dataset version v${versionNumber}`}
        >
          {edges.map(([x1, y1, x2, y2], idx) => (
            <line
              key={idx}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke="#94a3b8"
              strokeWidth="1.75"
            />
          ))}
          {nodes.map((n) => (
            <g key={n.title} transform={`translate(${n.x}, ${n.y})`}>
              <rect
                width="140"
                height="44"
                rx="8"
                fill={n.fill}
                stroke={n.stroke}
                strokeWidth="1.5"
              />
              <text x="10" y="19" fontSize="11" fontWeight="700" fill="#0f172a">
                {n.title}
              </text>
              <text x="10" y="34" fontSize="9.5" fill="#475569">
                {n.sub.slice(0, 22)}
              </text>
            </g>
          ))}
        </svg>
      </div>
    </div>
  );
}
