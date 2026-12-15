/**
 * Run an optimistic UI state update with automatic rollback on server failure.
 *
 * 1. Captures/applies the optimistic UI change synchronously before the network call.
 * 2. Awaits the server mutation (`commit`).
 * 3. Reverts to the prior UI state (`rollback`) if `commit` rejects.
 */
export async function runOptimisticUpdate({
  apply,
  commit,
  rollback,
  onSuccess,
  onError,
  rethrow = false,
}) {
  const snapshot = apply();
  try {
    const result = await commit();
    if (onSuccess) {
      await onSuccess(result, snapshot);
    }
    return result;
  } catch (err) {
    if (rollback) {
      rollback(snapshot, err);
    }
    if (onError) {
      onError(err, snapshot);
    }
    if (rethrow) {
      throw err;
    }
    return undefined;
  }
}
