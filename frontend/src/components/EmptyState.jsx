export function EmptyState({ title, description, action = null }) {
  return (
    <div className="surface-card empty-state-card p-4 p-md-5 text-center">
      <h2 className="h5 fw-bold mb-2">{title}</h2>
      {description && (
        <p className="text-secondary small mb-3 mx-auto" style={{ maxWidth: 460, lineHeight: 1.55 }}>
          {description}
        </p>
      )}
      {action}
    </div>
  );
}
