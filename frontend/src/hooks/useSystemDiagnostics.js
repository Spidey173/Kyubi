import { useCallback, useEffect, useState } from 'react';
import { isCanceledError } from '../api/client';
import { fetchApiHealth, fetchSystemInfo } from '../api/systemApi';
import { useLatestRequest } from './useLatestRequest';

export function useSystemDiagnostics() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [health, setHealth] = useState(null);
  const [systemInfo, setSystemInfo] = useState(null);
  const { begin: beginRefresh } = useLatestRequest();

  const refresh = useCallback(async () => {
    const { signal, isCurrent, cleanup } = beginRefresh();
    setLoading(true);
    setError(null);
    try {
      const [healthData, infoData] = await Promise.all([
        fetchApiHealth({ signal }),
        fetchSystemInfo({ signal }),
      ]);
      if (!isCurrent()) {
        return;
      }
      setHealth(healthData);
      setSystemInfo(infoData);
    } catch (err) {
      if (isCurrent() && !isCanceledError(err)) {
        setError(err?.message || 'Unable to fetch platform diagnostics from the backend.');
      }
    } finally {
      cleanup();
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [beginRefresh]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { loading, error, health, systemInfo, refresh };
}
