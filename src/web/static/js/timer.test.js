import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPageLifecycle, createGameTimer } from './timer.js';

class EventTargetMock {
  listeners = new Map();

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || new Set();
    callbacks.add(callback);
    this.listeners.set(type, callbacks);
  }

  removeEventListener(type, callback) {
    this.listeners.get(type)?.delete(callback);
  }

  dispatch(type, event = {}) {
    for (const callback of this.listeners.get(type) || []) callback(event);
  }
}

function lifecycle(timer, status = () => 'active') {
  let visibilityState = 'visible';
  const document = new EventTargetMock();
  Object.defineProperty(document, 'visibilityState', { get: () => visibilityState });
  const window = new EventTargetMock();
  const unbind = bindPageLifecycle(
    timer,
    document,
    window,
    () => {},
    () => status() === 'active',
  );
  return {
    document,
    window,
    hide() {
      visibilityState = 'hidden';
      document.dispatch('visibilitychange');
    },
    show() {
      visibilityState = 'visible';
      document.dispatch('visibilitychange');
    },
    unbind,
  };
}

test('visibility changes pause and resume only active time', () => {
  let now = 100;
  const timer = createGameTimer({ now: () => now });
  const page = lifecycle(timer);

  now += 2500;
  page.hide();
  now += 60000;
  page.show();
  now += 1500;

  assert.equal(timer.elapsed(), 4000);
});

test('duplicate visibility events do not add time or start multiple spans', () => {
  let now = 0;
  const timer = createGameTimer({ now: () => now });
  const page = lifecycle(timer);
  now = 1000;
  page.hide();
  page.document.dispatch('visibilitychange');
  page.document.dispatch('visibilitychange');
  now = 5000;
  page.show();
  page.document.dispatch('visibilitychange');
  now = 6000;

  assert.equal(timer.elapsed(), 2000);
});

test('pagehide pauses and pageshow resumes without a BFCache time jump', () => {
  let now = 100;
  const timer = createGameTimer({ now: () => now });
  const page = lifecycle(timer);
  now += 700;
  page.window.dispatch('pagehide');
  now += 120000;
  page.window.dispatch('pageshow', { persisted: true });
  now += 300;

  assert.equal(timer.elapsed(), 1000);
});

test('a completed game does not resume on visibility or pageshow', () => {
  let now = 0;
  let status = 'active';
  const timer = createGameTimer({ now: () => now });
  const page = lifecycle(timer, () => status);
  now = 500;
  page.hide();
  status = 'won';
  page.show();
  now = 10000;
  page.window.dispatch('pagehide');
  page.window.dispatch('pageshow');
  now = 20000;

  assert.equal(timer.elapsed(), 500);
  assert.equal(timer.running, false);
});

test('restored elapsed time excludes time before the new page instance', () => {
  let now = 500000;
  const timer = createGameTimer({ elapsedMs: 12345, now: () => now });
  assert.equal(timer.elapsed(), 12345);
  timer.resume();
  now += 250;
  assert.equal(timer.elapsed(), 12595);
});

test('an unexpected stop restores the last saved active-time checkpoint', () => {
  let now = 0;
  const storage = {
    value: null,
    setItem(_key, value) {
      this.value = value;
    },
    getItem() {
      return this.value;
    },
  };
  const timer = createGameTimer({ now: () => now });
  timer.resume();
  now = 4000;
  const checkpoint = { game: { status: 'active', elapsedMs: timer.elapsed() } };
  storage.setItem('game', JSON.stringify(checkpoint));

  now = 900000;
  const restoredGame = JSON.parse(storage.getItem('game')).game;
  const restored = createGameTimer({ elapsedMs: restoredGame.elapsedMs, now: () => now });
  assert.equal(restored.elapsed(), 4000);
});

test('timer values are integer milliseconds while fractional active intervals remain accumulated', () => {
  let now = 10.25;
  const timer = createGameTimer({ elapsedMs: 123.9, now: () => now });
  assert.equal(timer.elapsed(), 123);
  timer.resume();
  now += 8.8;
  assert.equal(timer.elapsed(), 131);
  timer.pause();
  timer.resume();
  now += 0.7;
  assert.equal(timer.elapsed(), 132);
});
