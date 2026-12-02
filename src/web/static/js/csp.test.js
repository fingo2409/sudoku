import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const template = readFileSync(
  new URL('../../../internal/web/templates/layout.html', import.meta.url),
  'utf8',
);
const styles = readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');

test('theme and animations use classes and external CSS under the strict style policy', () => {
  assert.doesNotMatch(app, /\.style\s*(?:\.|\[|=)/);
  assert.doesNotMatch(template, /theme\.min\.js|\sstyle\s*=/i);
  assert.doesNotMatch(template, /<style(?:\s|>)/i);
  assert.match(template, /htmx-config[^>]*includeIndicatorStyles/);
  assert.match(styles, /:root\[data-theme='dark'\]/);
  assert.doesNotMatch(styles, /unsafe-inline/);
});
