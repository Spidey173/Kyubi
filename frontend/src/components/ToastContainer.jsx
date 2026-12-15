import { useToast } from '../context/ToastContext';

const VARIANT_CLASSES = {
  ok: 'border-success bg-white',
  error: 'border-danger bg-white',
  warn: 'border-warning bg-white',
  info: 'border-primary bg-white',
};

export function ToastContainer() {
  const { toasts, dismiss } = useToast();

  return (
    <div className="toast-region" aria-live="polite" aria-atomic="true">
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={`surface-card toast-card p-3 border-start border-4 ${
            VARIANT_CLASSES[t.variant] || VARIANT_CLASSES.info
          }`}
        >
          <div className="d-flex justify-content-between align-items-start gap-2">
            <div className="min-w-0">
              {t.title && <div className="fw-semibold small">{t.title}</div>}
              {t.message && <div className="text-secondary small">{t.message}</div>}
            </div>
            <button
              type="button"
              className="btn-close btn-sm flex-shrink-0"
              aria-label="Dismiss notification"
              onClick={() => dismiss(t.id)}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
