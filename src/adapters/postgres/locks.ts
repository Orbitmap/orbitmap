/**
 * Advisory-lock keys (ADR 0005 §3, §6). Only transaction-level locks are used
 * (`pg_advisory_xact_lock`), so they are released at COMMIT/ROLLBACK and are safe behind
 * transaction poolers. One namespace (first int) keeps them clear of other applications'
 * advisory locks in the same database.
 */

/** "OMAP" as a positive int4. */
export const ADVISORY_NAMESPACE = 0x4f4d4150;

/** The workspace-wide write lock — the analogue of the files-mode `.lock`. */
export const WORKSPACE_LOCK_KEY = 0;

/** Serialises migrations against each other (taken before the workspace lock). */
export const MIGRATION_LOCK_KEY = 1;
