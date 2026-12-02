export const VIEW_PATHS = Object.freeze({
  game: '/',
  stats: '/stats',
  settings: '/settings',
});

const PATH_VIEWS = new Map([
  ...Object.entries(VIEW_PATHS).map(([view, path]) => [path, view]),
  ['/views/game', 'game'],
  ['/views/stats', 'stats'],
  ['/views/settings', 'settings'],
]);

export function viewForPath(pathname) {
  return PATH_VIEWS.get(pathname) || null;
}

export function bindLocalNavigation({ document, window, onNavigate }) {
  const initialView = viewForPath(window.location.pathname);

  function navigate(view, updateHistory) {
    const path = VIEW_PATHS[view];
    if (!path) return;
    if (updateHistory && window.location.pathname !== path) {
      const previousState = window.history.state;
      window.history.pushState(
        { ...(previousState && typeof previousState === 'object' ? previousState : {}), view },
        '',
        path,
      );
    }
    onNavigate(view);
  }

  function onClick(event) {
    const link = event.target.closest?.('.nav-link, .brand');
    if (!link) return;

    const view = link.dataset.view || (link.classList.contains('brand') ? 'game' : null);
    if (!VIEW_PATHS[view]) return;

    event.preventDefault();
    navigate(view, true);
  }

  function onPopState() {
    const view = viewForPath(window.location.pathname);
    if (view) onNavigate(view);
    else window.location.reload();
  }

  document.addEventListener('click', onClick);
  window.addEventListener('popstate', onPopState);
  if (initialView) onNavigate(initialView, { initial: true });

  return () => {
    document.removeEventListener('click', onClick);
    window.removeEventListener('popstate', onPopState);
  };
}
