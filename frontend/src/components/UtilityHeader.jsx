export function UtilityHeader({
  eyebrow = null,
  title,
  subtitle,
  badges = null,
  actions = null,
  metrics = null,
}) {
  return (
    <>
      <header className="utility-header">
        <div className="min-w-0">
          {eyebrow && <div className="utility-header-eyebrow">{eyebrow}</div>}
          <div className="d-flex flex-wrap align-items-center gap-2">
            <h1 className="utility-header-title">{title}</h1>
            {badges}
          </div>
          {subtitle && <p className="utility-header-subtitle">{subtitle}</p>}
        </div>
        {actions && <div className="utility-header-actions">{actions}</div>}
      </header>

      {Array.isArray(metrics) && metrics.length > 0 && (
        <div className="metric-strip" role="region" aria-label="Key metrics">
          {metrics.map((m) => (
            <div key={m.label} className="metric-strip-item">
              <span className="metric-strip-label">{m.label}</span>
              <div className="metric-strip-value-row">
                <span className="metric-strip-value">{m.value}</span>
                {m.hint && <span className="metric-strip-hint">{m.hint}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
