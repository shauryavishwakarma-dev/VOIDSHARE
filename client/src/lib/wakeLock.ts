/**
 * Screen Wake Lock helper to prevent mobile/laptop sleep during active transfers.
 * Gracefully no-ops on unsupported browsers or when permission is denied.
 */

export async function acquireWakeLock(): Promise<() => Promise<void>> {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
    return async () => {};
  }

  let sentinel: WakeLockSentinel | null = null;
  let releasedByCaller = false;

  const requestLock = async () => {
    if (releasedByCaller || document.visibilityState !== 'visible') return;
    try {
      sentinel = await navigator.wakeLock.request('screen');
    } catch {
      // Ignore if battery saver or OS policy blocks wake lock
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && (!sentinel || sentinel.released)) {
      void requestLock();
    }
  };

  await requestLock();
  document.addEventListener('visibilitychange', onVisibilityChange);

  return async () => {
    releasedByCaller = true;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (sentinel && !sentinel.released) {
      await sentinel.release().catch(() => {});
    }
  };
}
