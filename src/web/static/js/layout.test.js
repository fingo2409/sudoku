import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
const layout = readFileSync(
  fileURLToPath(new URL('../../../internal/web/templates/layout.html', import.meta.url)),
  'utf8',
);

test('the app shell accounts for dynamic iOS viewports and safe areas', () => {
  assert.match(layout, /viewport-fit=cover/);
  assert.match(css, /min-height: 100vh;\s+min-height: 100dvh;/);
  assert.match(css, /env\(safe-area-inset-top\)/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /overscroll-behavior-y: none/);
});

test('the board stays square with nine equal rows and columns', () => {
  assert.match(css, /grid-template-columns: repeat\(9, minmax\(0, 1fr\)\)/);
  assert.match(css, /grid-template-rows: repeat\(9, minmax\(0, 1fr\)\)/);
  assert.match(css, /aspect-ratio: 1 \/ 1/);
  assert.doesNotMatch(css, /body\s*\{[^}]*overflow:\s*hidden/s);
});

test('desktop game metadata shares the centered board and control width', () => {
  assert.match(css, /\.game-view\s*\{[^}]*width: min\(100%, 568px\);/s);
  assert.match(css, /\.game-meta\s*\{[^}]*display: grid;/s);
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.meta-item:nth-child\(2\)\s*\{[^}]*align-items: center;/s);
  assert.match(css, /\.meta-item:nth-child\(3\)\s*\{[^}]*align-items: flex-end;/s);
  assert.match(css, /\.board-wrap\s*\{[^}]*width: 100%;/s);
  assert.match(css, /\.board\s*\{[^}]*width: 100%;/s);
  assert.match(css, /\.game-controls\s*\{[^}]*width: min\(100%, 590px\);/s);
});

test('mobile game layout constrains a square board to the remaining grid area', () => {
  const mobile = css.slice(css.indexOf('@media (max-width: 640px)'));
  assert.match(mobile, /grid-template-rows: auto minmax\(0, 1fr\) auto/);
  assert.match(mobile, /\.game-view\s*\{[^}]*min-width: 0;/s);
  assert.match(mobile, /\.board-wrap\s*\{[^}]*width: 100%;[^}]*height: 100%;[^}]*min-height: 0;/s);
  assert.match(mobile, /container-type: size;/);
  assert.match(mobile, /\.board\s*\{[^}]*width: min\(100cqw, 100cqh, 590px\);/s);
  assert.match(mobile, /\.board\s*\{[^}]*height: min\(100cqw, 100cqh, 590px\);/s);
  assert.match(css, /\.board\s*\{[^}]*aspect-ratio: 1 \/ 1/s);
  assert.match(css, /\.number-pad\s*\{[^}]*grid-template-columns: repeat\(9, minmax\(0, 1fr\)\)/s);
  assert.match(css, /\.action-row\s*\{[^}]*minmax\(0, 1fr\)/s);
  assert.match(css, /env\(safe-area-inset-top\)/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.doesNotMatch(css, /100vw/);
});

test('the game view removes the title and keeps its controls in the template', () => {
  const game = readFileSync(
    fileURLToPath(new URL('../../../internal/web/templates/game.html', import.meta.url)),
    'utf8',
  );
  assert.doesNotMatch(
    game,
    /Finde deine Ruhe|Find your calm|DEIN SPIEL|YOUR GAME|app\.subtitle|game\.eyebrow/,
  );
  assert.match(game, /id="difficulty"/);
  assert.match(game, /id="timer"/);
  assert.match(game, /id="mistakes"/);
  assert.match(game, /class="number-pad"/);
  assert.match(game, /class="action-row"/);
});

test('the game action row contains only the three supported controls at every width', () => {
  const game = readFileSync(
    fileURLToPath(new URL('../../../internal/web/templates/game.html', import.meta.url)),
    'utf8',
  );
  const actionRow = game.match(/<div class="action-row">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.deepEqual([...actionRow.matchAll(/<button\b/g)].length, 3);
  assert.match(actionRow, /id="notes-toggle"/);
  assert.match(actionRow, /id="erase"/);
  assert.match(actionRow, /id="new-game"/);
  assert.doesNotMatch(game, /id="(?:undo|redo)"/);
  assert.match(
    css,
    /\.action-row\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)\s+minmax\(0, 1fr\)\s+minmax\(0, 1\.4fr\)/s,
  );
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.action-row\s*\{[^}]*gap:/);
});

test('the footer follows intrinsic page content at all widths', () => {
  assert.match(
    layout,
    /<main id="page"[^>]*>[\s\S]*?<\/main>[\s\S]*?{{template "footer.html" \.}}/,
  );
  const pageRules = [...css.matchAll(/#page([^{}]*)\{([^}]*)\}/g)].map(([, selector, rules]) => [
    selector.trim(),
    rules.trim(),
  ]);
  assert.deepEqual(pageRules, [
    ['', 'flex: 1 0 auto;\n  min-width: 0;'],
    ['', 'display: flex;\n    flex-direction: column;'],
  ]);
  assert.match(css, /footer:not\(\.has-legal-links\)\s*\{\s*display: none;/);
  assert.match(css, /footer\s*\{[^}]*flex-shrink: 0;[^}]*margin-top: auto;/);
  assert.doesNotMatch(css, /footer[^{}]*\{[^}]*position: (?:absolute|fixed)/);
});
