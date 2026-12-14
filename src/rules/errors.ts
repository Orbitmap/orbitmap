/**
 * Error construction for the storage-neutral rules layer.
 *
 * Every violation is an `OrbitMapAPIError` — the same class, `VALIDATION_ERROR` code and 422
 * status the API (and files mode) use — so a `--json` consumer cannot tell who rejected the call.
 * This module imports nothing from `src/adapters/`: the layer must stay runnable on any storage.
 */

import { OrbitMapAPIError, VALIDATION_ERROR, VALIDATION_STATUS } from '../errors.js';

export { VALIDATION_ERROR };

/** Build the standard rule-violation error. `rule` is named in the message on purpose. */
export function validationError(
  rule: string,
  message: string,
  details?: Record<string, unknown>,
): OrbitMapAPIError {
  return new OrbitMapAPIError(`${rule}: ${message}`, VALIDATION_ERROR, VALIDATION_STATUS, details);
}
