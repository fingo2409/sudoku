const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
// Run against a local Sudoku server with a disposable SQLite database.
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const base = process.env.BASE || 'http://127.0.0.1:39185';
const key = 'sudoku.app.v1';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));

async function waitUntil(check, description) {
  const deadline = Date.now() + 15_000;
  do {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function run(engine, mobile, mode) {
  const name = mobile ? 'WebKit touch' : 'Chromium ' + mode;
  const browser = await engine.launch({
    executablePath: mobile ? process.env.WEBKIT_BIN : process.env.CHROMIUM_BIN,
  });
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      hasTouch: mobile,
      isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 900 },
    });
    // Keep the shared rate limit available for the test games. Stock refills have their own tests.
    await context.route('**/api/sudoku/batch?*', (route) => route.fulfill({ status: 503 }));
    const page = await context.newPage();
    const local = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
    await page.goto(base);
    await page.waitForFunction((key) => !!JSON.parse(localStorage.getItem(key))?.game, key);
    await page.evaluate(async () => {
      const { createAccountAPI } = await import('/static/js/accounts.js');
      await createAccountAPI().register({
        username: 'test-' + crypto.randomUUID().slice(0, 12),
        password: 'testing-only-password',
        passwordConfirmation: 'testing-only-password',
      });
    });
    await page.reload();
    await page.waitForFunction(
      (key) =>
        !!JSON.parse(localStorage.getItem(key)).syncState.lastSyncedAt ||
        document.querySelector('#sync-conflict-dialog').open,
      key,
      { timeout: 10000 },
    );
    const initialConflict = await page
      .locator('#sync-conflict-dialog')
      .evaluate((dialog) => dialog.open);
    assert.equal(initialConflict, process.env.EXPECT_BUG === '1');
    if (initialConflict) {
      const diagnosis = await page.evaluate(async (key) => {
        const { gameDigest } = await import('/static/js/accounts.js');
        const local = JSON.parse(localStorage.getItem(key));
        const remote = (await fetch('/api/sync').then((r) => r.json())).games[0];
        return {
          revision: remote.version,
          confirmed: local.syncState.gameVersions[local.game.id]?.version ?? null,
          localOrder: Object.keys(JSON.parse(gameDigest(local.game))),
          serverOrder: Object.keys(JSON.parse(gameDigest(remote))),
          valuesEqual: JSON.stringify(local.game.values) === JSON.stringify(remote.values),
          elapsedEqual: local.game.elapsedMs === remote.elapsedMs,
        };
      }, key);
      console.log(JSON.stringify({ name, initialConflictWithoutInput: diagnosis }));
      await page.locator('#sync-use-remote').click();
      await page.waitForFunction(
        (key) => !!JSON.parse(localStorage.getItem(key)).syncState.lastSyncedAt,
        key,
      );
    }
    const start = await local();
    const empty = start.game.puzzle.flatMap((n, i) => (n ? [] : [i]));
    const edit = async (index, erase = false) => {
      const cell = page.locator('#board [data-index="' + index + '"]');
      const value = start.game.solution[index];
      if (mobile) await cell.tap();
      else await cell.click();
      if (mode === 'keyboard') await page.keyboard.press(erase ? 'Backspace' : String(value));
      else {
        const button = page.locator(erase ? '#erase' : '[data-number="' + value + '"]');
        if (mobile) await button.tap();
        else await button.click();
      }
    };
    const telemetry = [];
    let abortNext = false;
    let committed;
    let release;
    let active = 0;
    let peak = 0;
    await context.route('**/api/sync/games/*', async (route) => {
      active++;
      peak = Math.max(peak, active);
      const lost = abortNext;
      abortNext = false;
      const body = route.request().postDataJSON();
      try {
        const response = await route.fetch();
        const result = await response.json();
        telemetry.push({
          expected: body.expectedVersion,
          revision: result.version ?? result.current?.version,
          status: response.status(),
          changedCells: empty.filter((i) => body.game.values[i] !== 0).length,
          timerMs: body.game.elapsedMs,
          lost,
        });
        if (lost) {
          await new Promise((resolve) => {
            release = resolve;
            committed();
          });
          await route.abort('failed');
        } else await route.fulfill({ response });
      } finally {
        active--;
      }
    });
    await page.clock.install();
    await page.clock.fastForward(61_000);
    await page.evaluate(() => {
      // Model a tab losing visibility and returning after time spent in the background.
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const check = await local();
    const beforeIdle = check.syncState.gameVersions[start.game.id]?.version;
    await page.waitForFunction(
      ({ key, id, revision }) =>
        JSON.parse(localStorage.getItem(key)).syncState.gameVersions[id]?.version > revision ||
        document.querySelector('#sync-conflict-dialog').open,
      { key, id: start.game.id, revision: start.syncState.gameVersions[start.game.id].version },
    );
    assert.ok(beforeIdle >= start.syncState.gameVersions[start.game.id].version);
    assert.equal(await page.locator('#sync-conflict-dialog').evaluate((d) => d.open), false);
    const idle = telemetry.slice();
    assert.ok(
      idle.length > 0 &&
        idle.every(({ changedCells, status }) => changedCells === 0 && status === 200),
    );
    abortNext = true;
    const received = new Promise((resolve) => {
      committed = resolve;
    });
    await edit(empty[0]);
    assert.equal((await local()).game.values[empty[0]], start.game.solution[empty[0]]);
    let deadline;
    try {
      await Promise.race([
        received,
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('no PUT reached SQLite')), 8000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    await edit(empty[1]);
    release();
    await page.waitForFunction(
      ({ key, id, revision }) =>
        document.querySelector('#sync-conflict-dialog').open ||
        JSON.parse(localStorage.getItem(key)).syncState.gameVersions[id]?.version >= revision,
      { key, id: start.game.id, revision: telemetry.at(-1).revision + 1 },
      { timeout: 15000 },
    );
    const modal = await page.locator('#sync-conflict-dialog').evaluate((d) => d.open);
    const saved = await local();
    console.log(
      JSON.stringify({
        name,
        idle,
        writes: telemetry.slice(idle.length),
        peak,
        modal,
        confirmed: saved.syncState.gameVersions[start.game.id]?.version,
        localEditedCells: empty.filter((i) => saved.game.values[i] !== 0).length,
      }),
    );
    assert.equal(modal, process.env.EXPECT_BUG === '1');
    assert.equal(peak, 1);
    if (!modal) {
      const remote = await page.evaluate(() => fetch('/api/sync').then((r) => r.json()));
      assert.equal(remote.games[0].values[empty[0]], start.game.solution[empty[0]]);
      assert.equal(remote.games[0].values[empty[1]], start.game.solution[empty[1]]);

      await page.reload();
      assert.equal((await local()).game.id, start.game.id);
      assert.equal((await local()).game.values[empty[1]], start.game.solution[empty[1]]);

      if (mode === 'keyboard') {
        await page.locator(`#board [data-index="${empty[2]}"]`).click();
        for (let index = 0; index < 100; index++) {
          const value = index % 2 ? 0 : start.game.solution[empty[2]];
          await page.keyboard.press(value ? String(value) : 'Backspace');
          assert.equal((await local()).game.values[empty[2]], value);
        }
        assert.equal(await page.locator('#sync-conflict-dialog').evaluate((d) => d.open), false);
      }

      // Navigator locks are scoped to the origin and local state is shared by these two tabs.
      const tab = await context.newPage();
      await tab.goto(base);
      await tab.locator(`#board [data-index="${empty[2]}"]`).click();
      await tab.locator(`[data-number="${start.game.solution[empty[2]]}"]`).click();
      await page.waitForFunction(
        ({ key, index, value }) =>
          JSON.parse(localStorage.getItem(key)).game.values[index] === value,
        { key, index: empty[2], value: start.game.solution[empty[2]] },
      );
      await page.waitForFunction(
        ({ index, value }) =>
          document.querySelector(`#board [data-index="${index}"]`).textContent.trim() ===
          String(value),
        { index: empty[2], value: start.game.solution[empty[2]] },
      );
      assert.equal(await tab.locator('#sync-conflict-dialog').evaluate((d) => d.open), false);
      await tab.close();

      await context.setOffline(true);
      await edit(empty[3]);
      assert.equal((await local()).game.values[empty[3]], start.game.solution[empty[3]]);
      await context.setOffline(false);
      await waitUntil(
        () =>
          page.evaluate(
            async ({ id, index, value }) => {
              try {
                const snapshot = await fetch('/api/sync').then((r) => r.json());
                return snapshot.games.find((game) => game.id === id)?.values[index] === value;
              } catch {
                return false;
              }
            },
            { id: start.game.id, index: empty[3], value: start.game.solution[empty[3]] },
          ),
        'the offline edit on the server',
      );
      assert.equal(await page.locator('#sync-conflict-dialog').evaluate((d) => d.open), false);
      assert.equal(peak, 1);
      console.log(`${name} passed reload, shared tabs, offline edit and reconnect`);
      if (mode === 'keyboard') await testDeviceHandoff(browser, context, page, start, empty);
    }
  } finally {
    await browser.close();
  }
}

async function testDeviceHandoff(browser, desktopContext, desktop, start, empty) {
  const phoneContext = await browser.newContext({
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 900 },
  });
  const acceptLease = (dialog) => dialog.accept();
  desktop.on('dialog', acceptLease);

  async function waitForNotes(page, index, note, synced = true) {
    await waitUntil(
      () =>
        page.evaluate(
          async ({ key, id, index, note, synced }) => {
            const local = JSON.parse(localStorage.getItem(key));
            if (local?.game?.id !== id || local.game.notes[index]?.join() !== String(note))
              return false;
            if (!synced) return true;
            try {
              const snapshot = await fetch('/api/sync').then((r) => r.json());
              const remote = snapshot.games.find((game) => game.id === id);
              return (
                remote?.notes[index].join() === String(note) &&
                local.syncState.gameVersions[id]?.version === remote.version
              );
            } catch {
              return false;
            }
          },
          { key, id: start.game.id, index, note, synced },
        ),
      'the selected notes and revision',
    );
  }

  try {
    await phoneContext.addCookies(await desktopContext.cookies(base));
    await phoneContext.route('**/api/sudoku/batch?*', (route) => route.fulfill({ status: 503 }));
    const phone = await phoneContext.newPage();
    phone.on('dialog', acceptLease);
    // Sign in before entering the game view, so this device starts from the server's board.
    await phone.goto(new URL('/settings', base).href);
    await waitForNotes(phone, empty[4], '');
    await phone.goto(base);
    await waitForNotes(phone, empty[4], '');
    const phoneValues = await phone.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)).game.values,
      key,
    );
    const desktopAndRemote = await desktop.evaluate(async (key) => {
      const current = JSON.parse(localStorage.getItem(key));
      const snapshot = await fetch('/api/sync').then((r) => r.json());
      const remote = snapshot.games.find((game) => game.id === current.game.id);
      return { local: current.game.values, remote: remote.values };
    }, key);
    const expected = empty.slice(0, 4);
    for (const [label, values] of Object.entries({ ...desktopAndRemote, phone: phoneValues })) {
      assert.deepEqual(
        expected.map((index) => values[index] === start.game.solution[index]),
        expected.map(() => true),
        `missing a synchronized input on ${label}`,
      );
    }
    const used = [2, 3, 4, 5, 6, 7, 8, 9, 1].filter(
      (value) =>
        phoneValues.filter(
          (number, index) => number === value && start.game.solution[index] === value,
        ).length < 9,
    );
    const [desktopNote, phoneNote] = used;

    for (const [round, choice] of ['local', 'remote'].entries()) {
      const index = empty[4 + round];
      const selector = `#board [data-index="${index}"]`;
      await desktopContext.setOffline(true);
      await desktop.locator(selector).click();
      await desktop.locator('#notes-toggle').click();
      await desktop.keyboard.press(String(desktopNote));
      await waitForNotes(desktop, index, desktopNote, false);

      await phone.locator(selector).tap();
      await phone.locator('#notes-toggle').tap();
      await phone.locator(`[data-number="${phoneNote}"]`).tap();
      await waitForNotes(phone, index, phoneNote);

      await desktopContext.setOffline(false);
      await desktop.locator('#sync-conflict-dialog[open]').waitFor();
      await desktop.locator('#sync-conflict-cancel').click();
      await desktop.waitForFunction(
        (key) => JSON.parse(localStorage.getItem(key)).syncState.conflict?.deferred,
        key,
      );
      await desktop.goto(new URL('/settings', base).href);
      assert.equal(
        await desktop.locator('#sync-conflict-dialog').evaluate((dialog) => dialog.open),
        false,
      );
      await desktop.locator('#account-sync-now').click();
      await desktop.locator('#sync-conflict-dialog[open]').waitFor();
      await desktop.locator(`#sync-use-${choice}`).click();
      await waitForNotes(desktop, index, choice === 'local' ? desktopNote : phoneNote);
      await desktop.waitForFunction(
        (key) => !JSON.parse(localStorage.getItem(key)).syncState.conflict,
        key,
      );
      await desktop.goto(base);
      await phone.reload();
      await waitForNotes(phone, index, choice === 'local' ? desktopNote : phoneNote);
      assert.equal(
        await desktop.locator('#sync-conflict-dialog').evaluate((dialog) => dialog.open),
        false,
      );
    }
    console.log('Chromium passed device handoff and all three conflict choices against SQLite');
  } finally {
    desktop.off('dialog', acceptLease);
    await phoneContext.close();
  }
}

async function testWorkerUpdate() {
  const upstream = new URL(base);
  const transport = upstream.protocol === 'https:' ? https : http;
  let updated = false;
  const proxy = http.createServer((request, response) => {
    const target = new URL(request.url, upstream);
    const forwarded = transport.request(
      target,
      { method: request.method, headers: request.headers, rejectUnauthorized: false },
      (result) => {
        if (target.pathname !== '/static/sw.js' || !updated) {
          response.writeHead(result.statusCode, result.headers);
          result.pipe(response);
          return;
        }
        let script = '';
        result.setEncoding('utf8');
        result.on('data', (chunk) => (script += chunk));
        result.on('end', () => {
          response.writeHead(200, {
            'Content-Type': 'text/javascript',
            'Service-Worker-Allowed': '/',
            'Cache-Control': 'no-cache',
          });
          response.end(script.replace(/sudoku-shell-[^']+/, 'sudoku-shell-browser-test-update'));
        });
      },
    );
    forwarded.on('error', () => response.writeHead(502).end());
    request.pipe(forwarded);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.waitForFunction((key) => !!JSON.parse(localStorage.getItem(key))?.game, key);
    const initial = await page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.game, key);
    assert.ok(initial);
    const editable = initial.puzzle.findIndex((value) => !value);
    const value = initial.solution[editable];
    await page.locator(`#board [data-index="${editable}"]`).click();
    await page.keyboard.press(String(value));

    updated = true;
    const navigation = page.waitForEvent('framenavigated', {
      predicate: (frame) => frame === page.mainFrame(),
    });
    await page
      .evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        await registration.update();
      })
      .catch((error) => {
        if (!error.message.includes('Execution context was destroyed')) throw error;
      });
    await navigation;
    await waitUntil(
      () =>
        page.evaluate(async () =>
          (await caches.keys()).includes('sudoku-shell-browser-test-update'),
        ),
      'the updated worker cache',
    );
    const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).game, key);
    assert.equal(saved.id, initial.id);
    assert.equal(saved.values[editable], value);
    console.log('Chromium passed service-worker activation and reload with an existing local game');
  } finally {
    await browser?.close();
    await new Promise((resolve) => proxy.close(resolve));
  }
}

(async () => {
  for (const [engine, mobile, mode] of [
    [chromium, false, 'keyboard'],
    [chromium, false, 'mouse'],
    [webkit, true, 'touch'],
  ]) {
    if (!process.env.MODE || mode === process.env.MODE) await run(engine, mobile, mode);
  }
  if (!process.env.EXPECT_BUG && (!process.env.MODE || process.env.MODE === 'worker'))
    await testWorkerUpdate();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
