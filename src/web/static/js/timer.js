export const MAX_ELAPSED_MS = 100 * 365 * 24 * 60 * 60 * 1000;

export function normalizeElapsedMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_ELAPSED_MS)
    throw new RangeError('elapsed time must be a finite nonnegative millisecond value');
  return Math.floor(value);
}

function timerMilliseconds(value) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  )
    throw new RangeError('timer value must be a finite nonnegative number');
  return Math.floor(value);
}

export function createGameTimer({ elapsedMs = 0, now = () => performance.now() } = {}) {
  let accumulatedMs = timerMilliseconds(elapsedMs);
  let activeSince = null;

  return {
    get running() {
      return activeSince !== null;
    },
    elapsed() {
      const elapsed =
        activeSince === null ? accumulatedMs : accumulatedMs + Math.max(0, now() - activeSince);
      return timerMilliseconds(elapsed);
    },
    resume() {
      if (activeSince !== null) return false;
      activeSince = now();
      return true;
    },
    pause() {
      if (activeSince === null) return false;
      accumulatedMs += Math.max(0, now() - activeSince);
      activeSince = null;
      return true;
    },
    reset(value = 0) {
      accumulatedMs = timerMilliseconds(value);
      activeSince = null;
    },
  };
}

export function bindPageLifecycle(
  timer,
  document,
  window,
  onChange = () => {},
  shouldRun = () => true,
) {
  const synchronize = () => {
    const changed =
      document.visibilityState === 'hidden' || !shouldRun() ? timer.pause() : timer.resume();
    if (changed) onChange(timer.elapsed());
  };
  const onVisibilityChange = () => synchronize();
  const onPageHide = () => {
    if (timer.pause()) onChange(timer.elapsed());
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', synchronize);
  synchronize();

  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', synchronize);
  };
}
