import { Link } from 'react-router-dom';

export function NotFoundPage() {
  return (
    <div className="surface-card p-4 p-md-5" style={{ maxWidth: 560 }}>
      <div className="utility-header-eyebrow">404 · Route Not Found</div>
      <h1 className="h4 fw-bold mb-2">Page Not Found</h1>
      <p className="text-secondary mb-4" style={{ lineHeight: 1.55 }}>
        The requested route does not exist or is outside the active modules for your workspace role.
      </p>
      <div className="d-flex flex-wrap gap-2">
        <Link to="/" className="btn btn-primary btn-sm">
          Return to Projects
        </Link>
        <Link to="/workspaces" className="btn btn-outline-secondary btn-sm">
          Go to Workspaces
        </Link>
      </div>
    </div>
  );
}
