/**
 * `shapes.ts`, `store.ts` and `store-content.ts` import each other. Loading `shapes.js`
 * FIRST in a fresh module graph must not touch a section constant before it is initialised.
 * Keep `shapes.js` the first (and only eager) import of this file.
 */
import { describe, expect, it } from 'vitest';

import { splitTaskBody } from '../src/adapters/local/shapes.js';

describe('module load order', () => {
  it('loads shapes.js before the store, and the store-content constants are initialised', async () => {
    expect(splitTaskBody('## Description\n\nx').description).toBe('x');
    const content = await import('../src/adapters/local/store-content.js');
    expect(content.EMPTY_WORK_LOG_SECTION.startsWith('## Work Log')).toBe(true);
  });
});
