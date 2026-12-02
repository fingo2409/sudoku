let fallbackCounter = 0;

/**
 * Returns a local identifier. The fallback is for non-security-sensitive
 * records such as locally stored Sudoku games; it must not be used as a token.
 */
export function generateId(cryptoProvider = globalThis.crypto) {
  if (typeof cryptoProvider?.randomUUID === 'function') {
    try {
      return cryptoProvider.randomUUID();
    } catch {
      // Some browsers expose the method but reject calls outside secure contexts.
    }
  }

  fallbackCounter += 1;
  const timestamp = Date.now().toString(36);
  const counter = fallbackCounter.toString(36);
  const random = Math.random().toString(36).slice(2, 12).padEnd(10, '0');
  return `local-${timestamp}-${counter}-${random}`;
}
