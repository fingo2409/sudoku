import test from 'node:test';
import assert from 'node:assert/strict';
import { generateId } from './id.js';

test('uses crypto.randomUUID when the browser provides it', () => {
  const cryptoProvider = {
    randomUUID: () => '123e4567-e89b-12d3-a456-426614174000',
  };

  assert.equal(generateId(cryptoProvider), '123e4567-e89b-12d3-a456-426614174000');
});

test('creates a non-empty local identifier when randomUUID is unavailable', () => {
  const first = generateId(null);
  const second = generateId({});

  assert.match(first, /^local-[a-z0-9]+-[a-z0-9]+-[a-z0-9]{10}$/);
  assert.notEqual(first, second);
});

test('falls back when crypto.randomUUID exists but throws', () => {
  const cryptoProvider = {
    randomUUID() {
      throw new Error('secure context required');
    },
  };

  assert.match(generateId(cryptoProvider), /^local-/);
});
