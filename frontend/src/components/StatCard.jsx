export function StatCard({ label, value, subtitle = null, badge = null }) {
  return (
    <div className="surface-card stat-card p-3 h-100">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-1 mb-1">
        <span className="metric-strip-label">{label}</span>
        {badge}
      </div>
      <div className="fw-bold fs-4 font-display tabular-nums" style={{ color: 'var(--text-primary)' }}>
        {value}
      </div>
      {subtitle && <div className="small text-secondary mt-1">{subtitle}</div>}
    </div>
  );
}
