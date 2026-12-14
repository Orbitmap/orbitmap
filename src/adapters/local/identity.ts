/**
 * Who is acting, and who else exists, for one LocalAdapter (ADR 0005 decision 4).
 *
 * Entity modules, list filters and shape builders never name a person: they ask the
 * {@link WorkspaceIdentity} on the context. Files mode has the one implicit agent and the one
 * implicit user — {@link filesIdentity}. A Postgres store fills the
 * same interface from its `users` table: several people, no agents (`agents: []`,
 * `assigned_agent_id` always null), the actor being whoever the database login resolves to.
 *
 * A *record value* is what a record stores in `assigned_agent` / `assigned_user` /
 * `created_by` / `reported_by` / `resolved_by` / a log `author`. The *contract* speaks in
 * agent ids (`string`) and user ids (`number`). The identity maps between the two, so the
 * on-disk (or in-row) representation stays the store's business.
 */

// ── Files-mode constants ────────────────────────────────────────────────────

/** The single implicit agent of a files workspace. */
const LOCAL_AGENT_ID = 'local-agent';
const LOCAL_AGENT_SLUG = 'local-agent';
export const LOCAL_AGENT_NAME = 'Local Agent';

/** The single implicit user of a files workspace. */
const LOCAL_USER_ID = 1;
const LOCAL_USER_NAME = 'me';
const LOCAL_USER_EMAIL = 'me@localhost';

/** `created_by` value written into every locally created record. */
export const LOCAL_CREATED_BY = `agent:${LOCAL_AGENT_SLUG}`;

// ── The interface ───────────────────────────────────────────────────────────

/** A person or agent as the contract names it. */
export interface IdentityPrincipal {
  type: 'agent' | 'user';
  /** Agent id (string) or user id (integer). */
  id: string | number;
  name: string;
}

/** An agent member. */
export interface IdentityAgent {
  id: string;
  slug: string;
  name: string;
}

/** A user member. */
export interface IdentityUser {
  id: number;
  name: string;
  email: string;
}

/** Record values that make an item "held by" the actor (`null` = leave unassigned). */
export interface IdentityAssignee {
  /** Value of `assigned_agent`. */
  agent: string | null;
  /** Value of `assigned_user`. */
  user: string | null;
}

/** The party acting right now. */
export interface IdentityActor extends IdentityPrincipal {
  slug: string;
  /** Stamped as `created_by` / `reported_by` / `resolved_by` / a log `author`. */
  stamp: string;
  /** Default holder on create / start when nobody is named. */
  assignee: IdentityAssignee;
}

export interface WorkspaceIdentity {
  /** Who is acting now. Display name feeds status-change lines and work prompts. */
  actor: IdentityActor;
  /** Known agent members (files: one; Postgres: none). */
  agents: readonly IdentityAgent[];
  /** Known user members. */
  users: readonly IdentityUser[];

  /** `assigned_user` record value → user id, `null` when unset. */
  userIdOf(recordValue: string | null | undefined): number | null;
  /** `assigned_user` record value → display name, `null` when unset. */
  userNameOf(recordValue: string | null | undefined): string | null;
  /** `assigned_agent` record value → display name, `null` when unset. */
  agentNameOf(recordValue: string | null | undefined): string | null;
  /** User id → the value to store in `assigned_user`; `null` when no such user. */
  recordValueForUser(id: number): string | null;
  /** Agent id → the value to store in `assigned_agent`; `null` when no such agent. */
  recordValueForAgent(id: string): string | null;
  /** `assigned_agent` record value → agent id for `*agent_id` fields, `null` when unset. */
  agentIdOf(recordValue: string | null | undefined): string | null;
  /** A stamp (`created_by`, `reported_by`, …) → the `{ type, id, name }` author block. */
  authorOf(stamp: string | null | undefined): IdentityPrincipal | null;

  /** Is the record held by the actor? (the lists "me" filter). */
  isMine(record: { assigned_agent?: unknown; assigned_user?: unknown }): boolean;
  /**
   * Resolve a typed `--agent` ref to a record predicate: the actor (`me`, its slug or id) or
   * any other member the identity knows. `undefined` = names nobody (the list matches nothing).
   */
  matcherForRef(
    ref: string,
  ): ((record: { assigned_agent?: unknown; assigned_user?: unknown }) => boolean) | undefined;

  /**
   * The `{ agent, user }` record values a split-off child gets, given its parent's: the
   * parent's holder when it has one, else the actor's default.
   */
  inheritAssignee(parent: {
    assigned_agent?: string | null;
    assigned_user?: string | null;
  }): IdentityAssignee;

  /**
   * The holder a newly created task gets when none is named. Files: the local agent. Postgres:
   * nobody — as in a cloud team account; start / auto-pick claim it.
   */
  readonly assigneeOnCreate: IdentityAssignee;

  /** Refusal detail for `assign` naming a user id that is not a member. */
  unknownUserMessage(id: number | string): string;
  /** Refusal detail for `assign` naming an agent id that is not a member. */
  unknownAgentMessage(id: string): string;

  /**
   * Team claim rule (a multi-person store only; files mode leaves it out): the person other than
   * the actor who holds `record`, or `null` when the actor may take it (unassigned or its own).
   * Starting a held task by id needs the actor's confirmation first.
   */
  otherHolder?(record: { assigned_user?: unknown }): { name: string; id?: number; slug?: string } | null;
}

// ── Files implementation ────────────────────────────────────────────────────

/**
 * The files-mode identity: the constants above, exactly. Any truthy `assigned_user` is the
 * one user `me`; `created_by` stamps starting with `user:` are the user, all others the
 * agent.
 */
export function filesIdentity(): WorkspaceIdentity {
  const agent: IdentityAgent = {
    id: LOCAL_AGENT_ID,
    slug: LOCAL_AGENT_SLUG,
    name: LOCAL_AGENT_NAME,
  };
  const user: IdentityUser = {
    id: LOCAL_USER_ID,
    name: LOCAL_USER_NAME,
    email: LOCAL_USER_EMAIL,
  };

  return {
    actor: {
      type: 'agent',
      id: agent.id,
      slug: agent.slug,
      name: agent.name,
      stamp: LOCAL_CREATED_BY,
      assignee: { agent: agent.id, user: null },
    },
    agents: [agent],
    users: [user],

    userIdOf: (value) => (value ? user.id : null),
    userNameOf: (value) => (value ? user.name : null),
    agentNameOf: (value) => (value ? agent.name : null),
    recordValueForUser: (id) => (Number(id) === user.id ? user.name : null),
    recordValueForAgent: (id) => (id === agent.id ? agent.id : null),
    agentIdOf: (value) => value ?? null,
    authorOf: (stamp) => {
      if (!stamp) return null;
      return stamp.startsWith('user:')
        ? { type: 'user', id: user.id, name: user.name }
        : { type: 'agent', id: agent.id, name: agent.name };
    },

    isMine: (record) => record.assigned_agent === agent.id,
    matcherForRef: (ref) =>
      [agent.slug, agent.id, 'me'].includes(ref.toLowerCase())
        ? (record) => record.assigned_agent === agent.id
        : undefined,
    assigneeOnCreate: { agent: agent.id, user: null },
    inheritAssignee: (parent) =>
      parent.assigned_agent !== undefined && parent.assigned_agent !== null
        ? { agent: parent.assigned_agent, user: null }
        : { agent: agent.id, user: null },

    unknownUserMessage: (id) =>
      `local mode has exactly one user (\`${user.name}\`, id ${user.id}) — ` +
      `user ${id} does not exist.`,
    unknownAgentMessage: (id) =>
      `local mode has exactly one agent (\`${agent.id}\`) — ` +
      `agent "${id}" does not exist.`,
  };
}
