/**
 * Storage-neutral rules layer.
 *
 * Domain rules that do not depend on where the data lives: they read state only through a
 * {@link RulesReader} and raise `OrbitMapAPIError`s in the shapes files mode already uses.
 * Hard boundary: nothing under `src/rules/` may import from `src/adapters/` (guarded by
 * `tests/rules/no-adapter-imports.test.ts`).
 */

export * from './errors.js';
export * from './reader.js';
export * from './content-guard.js';
export * from './outcomes-list.js';
export * from './parent-completable.js';
export * from './status-gates.js';
export * from './authored-entries.js';
export * from './guidance.js';
