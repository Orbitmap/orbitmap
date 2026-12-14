/**
 * The identity of a Postgres workspace: the people in `orbitmap.users`, and who the database
 * login is (ADR 0005 decision 4).
 *
 * People only — there are no agents. In a record a person is the string `user:<number>`
 * (`users.number`, the contract's integer `user_id`); the same string is the *stamp* written as
 * `created_by` / `reported_by` / a log `author`. The store maps it to the `users.id` uuid on write
 * and back on read; the stamps columns themselves are DB-stamped (BEFORE triggers), so the
 * actor's stamp is only ever what a record shows, never what the database stores.
 */

import { OrbitMapAPIError } from '../../errors.js';
import { validationError } from '../../rules/errors.js';
import type {
  IdentityActor,
  IdentityAssignee,
  IdentityPrincipal,
  IdentityUser,
  WorkspaceIdentity,
} from '../local/identity.js';

/** A `users` row, as the store reads it. */
export interface PgUserRow {
  id: string;
  number: number;
  name: string;
  email: string;
  db_role: string;
  deactivated: boolean;
}

/** Record value of a person (stamp and assignee alike). */
export function userValue(number: number): string {
  return `user:${number}`;
}

const USER_VALUE = /^user:(\d+)$/;

/** `user:3` → 3, anything else → `null`. */
export function userNumberOf(value: string | null | undefined): number | null {
  const match = value ? USER_VALUE.exec(value) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Build the identity from the `users` rows. `actorRole` is `session_user`; an unknown or
 * deactivated login is refused here (the database would refuse its writes anyway — this is the
 * clear message, at open).
 */
export class PgIdentity implements WorkspaceIdentity {
  readonly actor: IdentityActor;
  readonly agents = [] as const;

  private byNumber = new Map<number, PgUserRow>();
  private byId = new Map<string, PgUserRow>();
  private members: IdentityUser[] = [];
  private readonly actorRow: PgUserRow;

  constructor(rows: readonly PgUserRow[], actorRole: string) {
    const actor = rows.find((row) => row.db_role === actorRole);
    if (!actor) {
      throw new OrbitMapAPIError(
        'This database login is not a registered OrbitMap user of the workspace. ' +
          'Ask a workspace admin to add you as a team member.',
        'POSTGRES_ACCESS_DENIED',
        403,
      );
    }
    if (actor.deactivated) {
      throw new OrbitMapAPIError(
        `${actor.name} is deactivated in this OrbitMap workspace. Ask a workspace admin to restore access.`,
        'POSTGRES_ACCESS_DENIED',
        403,
      );
    }
    this.actorRow = actor;
    this.load(rows);
    const stamp = userValue(actor.number);
    this.actor = {
      type: 'user',
      id: actor.number,
      slug: actor.db_role,
      name: actor.name,
      stamp,
      assignee: { agent: null, user: stamp },
    };
  }

  /** Replace the known people (the store calls this when a row names someone it has not seen). */
  load(rows: readonly PgUserRow[]): void {
    this.byNumber = new Map(rows.map((row) => [row.number, row]));
    this.byId = new Map(rows.map((row) => [row.id, row]));
    this.members = rows
      .filter((row) => !row.deactivated)
      .sort((a, b) => a.number - b.number)
      .map((row) => ({ id: row.number, name: row.name, email: row.email }));
  }

  get users(): readonly IdentityUser[] {
    return this.members;
  }

  /** The acting user's uuid (`users.id`). */
  get actorId(): string {
    return this.actorRow.id;
  }

  // ── Store-side mapping (uuid ↔ record value) ──────────────────────────────

  /** Is this uuid a person the identity knows (deactivated ones included — history keeps them)? */
  knows(id: string): boolean {
    return this.byId.has(id);
  }

  /** `users.id` → the record value (`user:<n>`); `null` when unset. */
  valueOfId(id: string | null | undefined): string | null {
    if (!id) return null;
    const row = this.byId.get(id);
    return row ? userValue(row.number) : null;
  }

  /** Record value → `users.id`; `undefined` when it names nobody. */
  idOfValue(value: string | null | undefined): string | undefined {
    const number = userNumberOf(value);
    return number === null ? undefined : this.byNumber.get(number)?.id;
  }

  // ── WorkspaceIdentity ─────────────────────────────────────────────────────

  userIdOf(value: string | null | undefined): number | null {
    const number = userNumberOf(value);
    return number !== null && this.byNumber.has(number) ? number : null;
  }

  userNameOf(value: string | null | undefined): string | null {
    const number = userNumberOf(value);
    return number === null ? null : (this.byNumber.get(number)?.name ?? null);
  }

  agentNameOf(): string | null {
    return null;
  }

  recordValueForUser(id: number): string | null {
    const row = this.byNumber.get(Number(id));
    return row && !row.deactivated ? userValue(row.number) : null;
  }

  recordValueForAgent(): string | null {
    return null;
  }

  agentIdOf(): string | null {
    return null;
  }

  authorOf(stamp: string | null | undefined): IdentityPrincipal | null {
    const number = userNumberOf(stamp);
    const row = number === null ? undefined : this.byNumber.get(number);
    return row ? { type: 'user', id: row.number, name: row.name } : null;
  }

  isMine(record: { assigned_agent?: unknown; assigned_user?: unknown }): boolean {
    return record.assigned_user === this.actor.stamp;
  }

  matcherForRef(
    ref: string,
  ): ((record: { assigned_agent?: unknown; assigned_user?: unknown }) => boolean) | undefined {
    const wanted = ref.trim().toLowerCase();
    if (wanted === 'me') return (record) => this.isMine(record);
    const matches = [...this.byNumber.values()].filter(
      (row) =>
        String(row.number) === wanted ||
        userValue(row.number) === wanted ||
        row.email.toLowerCase() === wanted ||
        row.name.toLowerCase() === wanted ||
        row.db_role.toLowerCase() === wanted,
    );
    // Active people win; a deactivated one is matched (history) only when no active one is.
    const active = matches.filter((row) => !row.deactivated);
    const chosen = active.length > 0 ? active : matches;
    if (chosen.length === 0) return undefined;
    if (chosen.length > 1) {
      throw validationError(
        'Assignee filter',
        `"${ref.trim()}" matches ${chosen.length} people (${chosen
          .map((row) => `${row.name} <${row.email}> = ${row.number}`)
          .join(', ')}) — use the user id or the e-mail address.`,
      );
    }
    const values = new Set(chosen.map((row) => userValue(row.number)));
    return (record) => typeof record.assigned_user === 'string' && values.has(record.assigned_user);
  }

  /** Unassigned, as in a cloud team account; `start` / auto-pick claim it. */
  readonly assigneeOnCreate: IdentityAssignee = { agent: null, user: null };

  inheritAssignee(parent: {
    assigned_agent?: string | null;
    assigned_user?: string | null;
  }): IdentityAssignee {
    return parent.assigned_user
      ? { agent: null, user: parent.assigned_user }
      : { agent: null, user: this.actor.stamp };
  }

  unknownUserMessage(id: number | string): string {
    return `user ${id} is not an active member of this workspace.`;
  }

  unknownAgentMessage(id: string): string {
    return (
      `a Postgres workspace has no agents (agent "${id}" cannot be assigned) — ` +
      'assign to a person with --user-id, or leave the item unassigned.'
    );
  }

  /** Someone else holds this record: the actor may not simply take it (team claim rule). */
  otherHolder(record: { assigned_user?: unknown }): { name: string; id?: number; slug?: string } | null {
    const value = record.assigned_user;
    if (typeof value !== 'string' || value === '' || value === this.actor.stamp) return null;
    const number = userNumberOf(value);
    const row = number === null ? undefined : this.byNumber.get(number);
    return {
      name: row?.name ?? value,
      ...(row ? { id: row.number, slug: row.db_role } : {}),
    };
  }
}
