import test from 'node:test';
import assert from 'node:assert/strict';
import { bindLocalNavigation, viewForPath } from './navigation.js';

class EventTarget {
  listeners = new Map();

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type, event) {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

function browser(pathname = '/') {
  const document = new EventTarget();
  const window = new EventTarget();
  const entries = [pathname];
  let historyIndex = 0;
  let requests = 0;
  window.location = {
    pathname,
    reload() {
      throw new Error('Unexpected reload');
    },
  };
  window.fetch = () => {
    requests++;
    throw new Error('Navigation must not fetch');
  };
  window.history = {
    pushState(_state, _title, path) {
      entries.splice(historyIndex + 1);
      entries.push(path);
      historyIndex++;
      window.location.pathname = path;
    },
    back() {
      if (historyIndex === 0) return;
      historyIndex--;
      window.location.pathname = entries[historyIndex];
      window.dispatch('popstate', {});
    },
    forward() {
      if (historyIndex >= entries.length - 1) return;
      historyIndex++;
      window.location.pathname = entries[historyIndex];
      window.dispatch('popstate', {});
    },
  };
  return { document, window, requests: () => requests };
}

function click(document, view) {
  let prevented = false;
  document.dispatch('click', {
    target: {
      closest(selector) {
        assert.equal(selector, '.nav-link, .brand');
        return {
          dataset: { view },
          classList: { contains: () => false },
        };
      },
    },
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
}

test('view navigation stays local across all views and updates browser history', () => {
  const environment = browser('/');
  const visited = [];
  const unbind = bindLocalNavigation({
    ...environment,
    onNavigate: (view) => visited.push(view),
  });

  click(environment.document, 'stats');
  assert.equal(environment.window.location.pathname, '/stats');
  click(environment.document, 'settings');
  assert.equal(environment.window.location.pathname, '/settings');
  click(environment.document, 'game');
  assert.equal(environment.window.location.pathname, '/');

  environment.window.history.back();
  assert.equal(environment.window.location.pathname, '/settings');
  environment.window.history.back();
  assert.equal(environment.window.location.pathname, '/stats');
  environment.window.history.forward();
  assert.equal(environment.window.location.pathname, '/settings');

  assert.deepEqual(visited, ['game', 'stats', 'settings', 'game', 'settings', 'stats', 'settings']);
  assert.equal(environment.requests(), 0);
  unbind();
  assert.equal(environment.document.listeners.get('click').size, 0);
  assert.equal(environment.window.listeners.get('popstate').size, 0);
});

test('direct view routes initialize locally and unsupported paths are not app routes', () => {
  for (const [path, expected] of [
    ['/stats', 'stats'],
    ['/settings', 'settings'],
    ['/views/stats', 'stats'],
  ]) {
    const environment = browser(path);
    const visited = [];
    bindLocalNavigation({
      ...environment,
      onNavigate: (view, options) => visited.push({ view, options }),
    });
    assert.deepEqual(visited, [{ view: expected, options: { initial: true } }]);
    assert.equal(environment.requests(), 0);
  }
  assert.equal(viewForPath('/not-a-view'), null);
});
