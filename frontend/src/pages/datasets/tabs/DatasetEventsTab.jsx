import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../../../api/client';
import { listLifecycleEvents } from '../../../api/lifecycleApi';
import { DataTable } from '../../../components/DataTable';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { PaginationControls } from '../../../components/PaginationControls';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import { formatDateTime } from '../../../utils/formatters';

const PAGE_LIMIT = 20;

export function DatasetEventsTab({ datasetId }) {
  const [events, setEvents] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { begin: beginLoad, cancel: cancelLoad } = useLatestRequest();

  const loadEvents = useCallback(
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
        const res = await listLifecycleEvents(
          datasetId,
          {
            event_type: eventTypeFilter || undefined,
            limit: PAGE_LIMIT,
            offset,
          },
          { signal },
        );
        if (!isCurrent()) {
          return;
        }
        setEvents(res.items || []);
        setTotal(res.meta?.total ?? 0);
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
    [beginLoad, cancelLoad, datasetId, eventTypeFilter, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadEvents({ signal: controller.signal });
    return () => controller.abort();
  }, [loadEvents]);

  return (
    <div className="d-flex flex-column gap-3">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div>
          <h2 className="h5 fw-bold mb-1">Lifecycle Audit History</h2>
          <p className="text-secondary small mb-0">
            Immutable record of dataset uploads, promotions, rollbacks, archival, and deletion guards (ADMIN / EDITOR).
          </p>
        </div>
        <select
          aria-label="Filter lifecycle event type"
          className="form-select form-select-sm"
          style={{ width: 'auto' }}
          value={eventTypeFilter}
          onChange={(e) => {
            setOffset(0);
            setEventTypeFilter(e.target.value);
          }}
        >
          <option value="">All Event Types</option>
          <option value="DATASET_CREATED">DATASET_CREATED</option>
          <option value="VERSION_UPLOADED">VERSION_UPLOADED</option>
          <option value="VERSION_PROMOTED">VERSION_PROMOTED</option>
          <option value="VERSION_ROLLED_BACK">VERSION_ROLLED_BACK</option>
          <option value="VERSION_ARCHIVED">VERSION_ARCHIVED</option>
          <option value="DATASET_ARCHIVED">DATASET_ARCHIVED</option>
          <option value="DATASET_RESTORED">DATASET_RESTORED</option>
          <option value="DATASET_DELETION_BLOCKED">DATASET_DELETION_BLOCKED</option>
        </select>
      </div>

      <ErrorAlert error={error} onRetry={() => loadEvents()} />

      {!error && (
        <>
          <DataTable
            loading={loading}
            rows={events}
            emptyTitle="No lifecycle events recorded"
            columns={[
              {
                key: 'event_type',
                label: 'Event',
                render: (e) => (
                  <span className="badge text-bg-light border fw-semibold">{e.event_type}</span>
                ),
              },
              {
                key: 'reason',
                label: 'Reason / Details',
                render: (e) => e.reason || '—',
              },
              {
                key: 'resulting_state',
                label: 'Resulting State',
                render: (e) => (
                  <code className="small text-secondary">{JSON.stringify(e.resulting_state || {})}</code>
                ),
              },
              {
                key: 'created_at',
                label: 'Timestamp',
                render: (e) => formatDateTime(e.created_at),
              },
            ]}
          />

          <PaginationControls
            total={total}
            limit={PAGE_LIMIT}
            offset={offset}
            onPageChange={setOffset}
          />
        </>
      )}
    </div>
  );
}
