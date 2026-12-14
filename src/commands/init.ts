import os from 'node:os';
import readline from 'node:readline';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { OrbitMapClient, type MeResponse } from '../adapters/cloud.js';
import { buildScan } from './scan.js';
import {
  saveGlobalConfig,
  saveProjectConfig,
  DEFAULT_API_HOST,
  DEFAULT_API_URL,
  resolveApiUrl,
  resolveProjectConfigField,
  type OrbitMapConfig,
} from '../config.js';
import { ensureGitignore, gitignoreShadowsProjectConfig } from '../doc-cache.js';
import { existingFilesWorkspace } from '../files-workspace.js';
import { syncedFolderWarning } from '../synced-folder.js';
import {
  listAgentProfiles,
  listDatabaseCredentialKeys,
  loadAgentProfile,
  saveAgentProfile,
} from '../credentials.js';
import {
  CONFIG_FILENAME,
  CREDENTIALS_FILENAME,
  credentialsReadFilePath,
  DOCS_DIR,
  globalConfigReadPath,
  globalConfigWritePath,
  resolveOrbitMapHome,
} from '../paths.js';
import {
  buildGenericBlock,
  MARKER_END,
  MARKER_START_PREFIX,
  SKILLS,
} from '../agent-instructions.js';
import { homeDisplay, projectDisplay, type Row } from './uninstall.js';
import { LocalStore, fileSafeSlug, slugify } from '../adapters/local/store.js';
import {
  assertInitableProjectMode,
  assertKnownProjectMode,
  folderMode,
  findLinkFile,
  findWorkspaceDir,
  resolveAreaFromCwd,
  WORKSPACE_FILE,
  isWithin,
  LINK_FILE,
  ORBITMAP_DIR,
  parseWorkspaceLink,
  resolveMode,
  resolveProjectWorkspaceBinding,
  type WorkspaceLink,
} from '../workspace-resolve.js';
import { normalizeAreaPathKey, readProjectConfigFile } from '../project-config.js';
import { OrbitMapAPIError } from '../errors.js';
import { PromptStopped, reportStopped, STOPPED_EXIT_CODE } from '../prompt-stopped.js';
import {
  detectAreaDirectories,
  detectAreaForDirectory,
  detectUnmatchedDirectories,
  isGitCheckout,
  listCandidateDirectories,
  matchDirectoryToArea,
  readGitRemoteUrl,
} from '../area-directories.js';
import { printError, upgradeCommandFor } from '../output.js';
import { choseServerByFlag, postgresInit } from './init-postgres.js';
import { guardStaleSetup } from '../update-check.js';
import { canAskUser } from '../write-target.js';
import { isFolderOff, OFF_REFUSAL, turnOn } from './off.js';
import {
  agentConfigPrelude,
  agentTypeNames,
  buildInstallBlock,
  defaultAgentsFor,
  LEGACY_CURSOR_RULES_FILE,
  globalScopeFolders,
  installAgentSkills,
  parseAgentType,
  parseSkillScope,
  resolveHookSettingsPath,
  resolveInstallTarget,
  skillScopeNames,
  DEFAULT_SKILL_SCOPE,
  type AgentType,
  type InstallTarget,
  type SkillScope,
  resolveAllowlistSettingsPath,
  CLAUDE_ALLOWLIST_ENTRY,
} from './setup-agent.js';
import {
  detectInstalledAgents,
  isPresent,
  printAgentPresenceNotice,
  printCodexMissingNotice,
  printNextSteps,
  type AgentPresence,
} from '../agent-presence.js';

/**
 * One readline interface for the whole `init` run.
 *
 * A fresh interface per question would swallow buffered input when stdin is piped
 * (scripted answers), so the interface is created lazily and reused until
 * {@link closePrompts} tears it down.
 */
let sharedRl: readline.Interface | undefined;
/** Lines already delivered by the input stream but not consumed by a question yet. */
let bufferedLines: string[] = [];
/** Questions waiting for a line. */
let lineWaiters: Array<{ resolve: (line: string | undefined) => void; reject: (error: Error) => void }> = [];
/** True once the input stream ended — on a pipe, every further question takes its default. */
let inputEnded = false;
/** True once the person pressed Ctrl-C or Ctrl-D — every question stops the command. */
let stopped = false;

function stopPrompts(): void {
  stopped = true;
  while (lineWaiters.length > 0) lineWaiters.shift()?.reject(new PromptStopped());
}

function promptInterface(): readline.Interface {
  if (!sharedRl) {
    inputEnded = false;
    bufferedLines = [];
    lineWaiters = [];
    sharedRl = readline.createInterface({ input: process.stdin, output: process.stdout });
    sharedRl.on('line', (line) => {
      const waiter = lineWaiters.shift();
      if (waiter) waiter.resolve(line);
      else bufferedLines.push(line);
    });
    sharedRl.once('SIGINT', () => {
      // With no question open the command is at work, and an open interface swallows the signal
      // that would end it: end it here.
      if (lineWaiters.length === 0) process.exit(STOPPED_EXIT_CODE);
      stopPrompts();
    });
    sharedRl.once('close', () => {
      inputEnded = true;
      sharedRl = undefined;
      // Only a pipe runs out of answers; at a terminal the person closed the input.
      if (process.stdin.isTTY) stopPrompts();
      else while (lineWaiters.length > 0) lineWaiters.shift()?.resolve(undefined);
    });
  }
  return sharedRl;
}

// Exported so tests calling `askMode`/`localInit` directly can reset the shared readline interface between scripted stdin runs, exactly as
// `initCommand`'s own `finally` does below.
export function closePrompts(): void {
  const rl = sharedRl;
  sharedRl = undefined;
  rl?.close();
  inputEnded = false;
  stopped = false;
  bufferedLines = [];
  lineWaiters = [];
}

/**
 * Ask one question and read one line.
 *
 * Piped stdin delivers every line in a single burst and then ends, so lines are buffered
 * and handed out one question at a time; once the stream is exhausted the caller gets the
 * default instead of hanging forever.
 */
export async function prompt(question: string, defaultValue?: string): Promise<string> {
  const answer = await readAnswer(question, defaultValue);
  return (answer ?? '').trim() || defaultValue || '';
}

/** One raw line (untrimmed); `undefined` once the input has ended. */
async function readAnswer(question: string, defaultValue?: string): Promise<string | undefined> {
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  const text = `${question}${suffix}: `;

  return new Promise<string | undefined>((resolve, reject) => {
    if (bufferedLines.length > 0) {
      process.stdout.write(text);
      resolve(bufferedLines.shift());
      return;
    }
    if (stopped) {
      reject(new PromptStopped());
      return;
    }
    if (inputEnded) {
      resolve(undefined);
      return;
    }
    promptInterface();
    process.stdout.write(text);
    lineWaiters.push({ resolve, reject });
  });
}

export async function promptSecret(question: string): Promise<string> {
  // Piped stdin (a scripted `printf '<key>\n' | orbitmap init`) has no echo to hide, and
  // the echo-hiding path costs the shared interface: closing it drops every line the input
  // stream has already delivered, and a fresh interface over an exhausted stream never fires
  // its callback — so the run hangs at exactly this question. Only a TTY takes that path.
  // A secret is never trimmed (a password may start or end with a space) — on a terminal or a pipe.
  if (!process.stdin.isTTY) return (await readAnswer(question)) ?? '';

  if (stopped) throw new PromptStopped();
  closePrompts();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  return new Promise((resolve, reject) => {
    rl.question(`${question}: `, (answer) => {
      resolve(answer);
      rl.close();
    });
    rl.once('SIGINT', () => rl.close());
    // Without an answer (Ctrl-C, Ctrl-D) the closing interface is the person backing out; after one
    // the promise is settled and this does nothing.
    rl.once('close', () => reject(new PromptStopped()));

    // Hide input on supported terminals
    if (process.stdin.isTTY) {
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((
        chunk: string | Uint8Array,
        encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
        cb?: (err?: Error | null) => void,
      ): boolean => {
        // Suppress echoed characters while typing the secret
        if (typeof chunk === 'string' && chunk !== `${question}: ` && chunk !== '\n' && chunk !== '\r\n') {
          return true;
        }
        if (typeof encodingOrCb === 'function') {
          return origWrite(chunk, encodingOrCb);
        }
        return origWrite(chunk, encodingOrCb, cb);
      }) as typeof process.stdout.write;

      rl.once('close', () => {
        process.stdout.write = origWrite;
        process.stdout.write('\n');
      });
    }
  });
}

export interface InitOptions {
  /** Cloud, interactive: also ask for the API URL. */
  advanced?: boolean;
  /** Cloud, scripted: agent API key. */
  key?: string;
  /** Cloud, scripted: alias for `key`. */
  token?: string;
  /**
   * Cloud: the area **this directory is** (schema v2 — it lands in an `areas` mapping, never
   * in an `area` field). Local: name of the first area.
   */
  area?: string;
  /**
   * Cloud: workspace to set up, by slug or UUID — the scripted answer to the workspace
   * question. Same flag name as the program-level `--workspace-id`, and deliberately **not**
   * `--workspace`, which is the local workspace *directory*.
   */
  workspaceId?: string;
  /**
   * Cloud: set up a workspace here even though another workspace's root sits above or below
   * this directory (ADR 0002 §9). The scripted equivalent of answering `yes` to the warning;
   * without it a scripted run stops rather than founding a rival root in silence.
   */
  allowNested?: boolean;
  /**
   * Cloud: create a new workspace for this project — `true` names it after this
   * folder, a string names it. The only way a scripted (`--key`) run ever creates a
   * workspace; interactively it answers the workspace question in advance. Needs a key
   * whose agent reaches all workspaces (`GET /me` `can_create_workspaces`).
   */
  newWorkspace?: boolean | string;
  /** Local, scripted: choose local mode without asking. */
  local?: boolean;
  /**
   * Cloud: choose cloud without the storage question. The app's onboarding pages pass it, so
   * a signed-up user — who already chose cloud by creating an account — is never asked.
   */
  cloud?: boolean;
  /** Local, scripted: workspace directory (default `./.orbitmap`). */
  workspace?: string;
  /** Local, scripted: workspace display name (default: current directory name). */
  workspaceName?: string;
  /** `--no-skills` sets this to `false` and skips the skill installation step. */
  skills?: boolean;
  /**
   * Which **coding agent** to install the skills for (`claude`, `gemini`, `codex`,
   * `cursor`, `windsurf`, `generic`) — the same flag `orbitmap setup-agent` takes.
   *
   * Not to be confused with the `agent` field of a config file, which is an OrbitMap
   * *agent profile name* (ADR 0002). This one never reaches a config file; it only
   * decides which instruction file (`CLAUDE.md`, `AGENTS.md`, …) the OrbitMap block is
   * written to. Given explicitly it replaces both the filesystem detection and the
   * interactive question, which is what makes a fully scripted, complete install
   * possible in one command.
   */
  agent?: string;
  /**
   * Where the agent skills/instructions are installed: `user` (default —
   * `~/.claude/skills/` & friends, visible from every directory) or `project`
   * (this directory only). See `SkillScope` in `setup-agent.ts`.
   *
   * Unrelated to `--global`, which decides where the OrbitMap *config* is written.
   */
  scope?: string;
  /**
   * Cloud: write to `~/.orbitmap/config.json` instead of `<cwd>/.orbitmap/config.json`
   * (ADR 0002 — modelled on `git config --global`). The API key never goes here either
   * way; it always goes to `~/.orbitmap/credentials.json`, this flag only decides where
   * `mode`/`agent`/`area` are written.
   */
  global?: boolean;
  /** `--skip-update-check`: set up with this CLI even when npm has a newer one. */
  skipUpdateCheck?: boolean;
  /** Postgres (team): `--postgres [url]` — choose the team Postgres path, optionally naming the connection URL. */
  postgres?: boolean | string;
  /** Postgres: `--database-url <url>`, alias of `--postgres <url>`. */
  databaseUrl?: string;
  /** Postgres, new workspace: the member role a database admin created (`--member-role`). */
  memberRole?: string;
  /** Postgres: move the work of the files workspace here, without the question. */
  importFiles?: boolean;
  /** Postgres, new workspace: `--workspace-slug`. */
  workspaceSlug?: string;
  /** Postgres, new workspace: the first person's name and e-mail (`--name`, `--email`). */
  name?: string;
  email?: string;
}

/**
 * Shape of `GET /areas`, as far as `init` reads it — the **validation and discovery** call.
 *
 * Not `GET /context`, which cannot do the job: with the key's agent
 * attached to areas in more than one workspace the server has no single context to return and
 * the request fails, so `init` would reject a perfectly good key for exactly the users who need
 * the workspace question most. `/areas` answers both halves at once — "is this key valid" and
 * "what can it see" — and each entry names its workspace, which is what the grouping below
 * needs. `git_url` is optional: providers that do not return it simply lose one of the three
 * directory-matching signals (see `area-directories.ts`).
 */
interface AreaEntry {
  id: string;
  name: string;
  slug: string;
  git_url?: string | null;
  workspace?: { id: string; name: string; slug?: string } | null;
}

/** Shape of `GET /context`, as far as `init` still reads it — the agent's own identity. */
interface ContextResponse {
  data: {
    /** `slug` is what a config file records; `name` is the display name, for output only. */
    agent: { name: string; slug?: string };
  };
}

/** The areas of one workspace, as `init` presents them. */
interface WorkspaceGroup {
  /**
   * What gets written to `config.json` `workspace_id` and sent as `X-Orbitmap-Workspace`:
   * the workspace **uuid** when the provider returns one, the slug otherwise. Empty for the
   * synthetic group of areas that report no workspace at all.
   *
   * Not the slug: a slug is regenerated whenever the workspace is renamed — and the Connect
   * screen invites exactly that, right after the folder is connected — so a config holding
   * the slug would point at a name that does not exist after the rename.
   * A uuid never changes. The slug is kept beside it, as {@link WorkspaceGroup.slug}, for
   * the human who opens the committed file.
   */
  ref: string;
  /** The workspace slug, when the provider returns one: a label, never the lookup key. */
  slug?: string;
  name: string;
  areas: AreaEntry[];
}

/** What this directory is, relative to the workspace being set up. */
type DirectoryRole =
  /** Areas live in subdirectories of this one (an umbrella checkout). */
  | 'parent'
  /** This directory *is* one area's code. */
  | 'area'
  /** Neither — record the workspace connection and nothing else. */
  | 'other';

/**
 * Which directories `createMissingAreas` may turn into areas — decided by `planCloudLayout`,
 * which is the only thing that knows what was matched, inherited or answered.
 *
 * Separate from {@link DirectoryRole} on purpose: `role` answers "what is this directory",
 * and its `other` value covers two opposite situations — the user answering "neither, just
 * record the connection" (an explicit no) and a repository whose area simply does not exist
 * yet (the whole point of the creation step).
 */
type CreationScope =
  /** The unmatched immediate subdirectories of the workspace root. */
  | 'children'
  /** This directory itself — one project (git checkout or not) no area claims. */
  | 'cwd'
  /** Nothing: every directory is accounted for, or the user said not to. */
  | 'none';

/** One "the code for this area lives here" decision made during `init`. */
interface AreaPlacement {
  area: AreaEntry;
  /** Absolute directory. */
  dir: string;
  /** How it was decided — printed, so the user can see what was guessed and what they said. */
  how: string;
}

function parseAreaEntries(raw: unknown): AreaEntry[] {
  const data = (raw as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return [];

  const areas: AreaEntry[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const slug = typeof r['slug'] === 'string' ? r['slug'] : '';
    const id = typeof r['id'] === 'string' ? r['id'] : '';
    if (!slug && !id) continue;

    const workspaceRaw = r['workspace'];
    const workspace =
      typeof workspaceRaw === 'object' && workspaceRaw !== null
        ? (workspaceRaw as { id: string; name: string; slug?: string })
        : null;

    areas.push({
      id,
      name: typeof r['name'] === 'string' ? r['name'] : slug || id,
      slug: slug || id,
      git_url: typeof r['git_url'] === 'string' ? r['git_url'] : null,
      workspace,
    });
  }
  return areas;
}

/** Group the visible areas by their workspace, preserving the order the API returned. */
function groupAreasByWorkspace(areas: AreaEntry[]): WorkspaceGroup[] {
  const groups = new Map<string, WorkspaceGroup>();

  for (const area of areas) {
    const slug = area.workspace?.slug || '';
    const ref = area.workspace?.id || slug;
    // A sentinel no real slug, uuid or display name can equal, so areas without a
    // workspace never land in a real workspace's group. Written as an escape rather
    // than a literal NUL byte, which would make this whole file read as binary to grep.
    const key = ref || '\u0000none';
    const existing = groups.get(key);
    if (existing) {
      existing.areas.push(area);
      continue;
    }
    groups.set(key, {
      ref,
      ...(slug ? { slug } : {}),
      name: area.workspace?.name || 'Areas without a workspace',
      areas: [area],
    });
  }

  return [...groups.values()];
}

// ── GET /me: who the key is and how far it reaches ───────────────────────────
//
// `GET /me` answers three questions `/areas` cannot: the agent's access mode (only an
// "all workspaces" key is the one a piped run reuses unasked — a "selected" one would fail
// on the next workspace anyway; the saved-key pick labels both), whether it may create a workspace, and which workspaces it
// reaches **including empty ones** — a workspace with zero areas never shows up in `/areas`,
// so `init` could not offer it. A server older than 10.22.0 answers 404, and every caller
// below falls back to what `/areas` alone can answer.

/** `GET /me`'s `data`, as far as `init` reads it. */
type MeInfo = MeResponse['data'];

/** How long a saved key gets to answer `GET /me` before it is skipped. */
const ME_TIMEOUT_MS = 10_000;

/**
 * The `data` of a `GET /me` body, or `null` when it is not one — a provider (or a test
 * double) that answers the route with something else is treated like one that lacks it.
 */
function parseMe(raw: unknown): MeInfo | null {
  const data = (raw as { data?: unknown } | undefined)?.data;
  if (typeof data !== 'object' || data === null) return null;
  const row = data as Record<string, unknown>;
  const agent = row['agent'] as Record<string, unknown> | undefined;
  if (typeof agent !== 'object' || agent === null || typeof agent['name'] !== 'string') return null;

  const workspaces: MeInfo['workspaces'] = [];
  for (const item of Array.isArray(row['workspaces']) ? row['workspaces'] : []) {
    if (typeof item !== 'object' || item === null) continue;
    const ws = item as Record<string, unknown>;
    if (typeof ws['id'] !== 'string' || !ws['id']) continue;
    workspaces.push({
      id: ws['id'],
      name: typeof ws['name'] === 'string' ? ws['name'] : ws['id'],
      slug: typeof ws['slug'] === 'string' ? ws['slug'] : '',
      area_count: typeof ws['area_count'] === 'number' ? ws['area_count'] : 0,
    });
  }

  return {
    agent: {
      id: typeof agent['id'] === 'string' ? agent['id'] : '',
      name: agent['name'],
      slug: typeof agent['slug'] === 'string' ? agent['slug'] : '',
      access_mode: agent['access_mode'] === 'all' ? 'all' : 'selected',
    },
    can_create_workspaces: row['can_create_workspaces'] === true,
    workspaces,
  };
}

/**
 * `GET /me`, best-effort: `null` on any failure — a 404 from an older server, a refused or
 * dead key, a timeout. `/areas` stays the validation call; `/me` only adds to it.
 */
async function fetchMe(client: OrbitMapClient): Promise<MeInfo | null> {
  try {
    return parseMe(await client.getMe({ timeoutMs: ME_TIMEOUT_MS }));
  } catch {
    return null;
  }
}

/**
 * The workspace groups when `GET /me` answered: every workspace the agent reaches, the
 * empty ones too, each holding its visible areas.
 *
 * The workspaces that have areas come first, in `/areas` order — the order (and therefore
 * the Enter default) that `/areas` alone gives; the empty ones follow in the
 * order `/me` lists them. A group `/me` does not name (areas without a workspace) is kept.
 */
function groupsFromMe(me: MeInfo, areas: AreaEntry[]): WorkspaceGroup[] {
  const groups = groupAreasByWorkspace(areas);
  const known = new Set(groups.map((group) => group.ref));
  for (const ws of me.workspaces) {
    if (known.has(ws.id) || (ws.slug && groups.some((group) => group.slug === ws.slug))) continue;
    groups.push({ ref: ws.id, ...(ws.slug ? { slug: ws.slug } : {}), name: ws.name, areas: [] });
  }
  return groups;
}

/** How many workspace names a selected-mode key's label spells out before `+N`. */
const LABEL_WORKSPACES = 3;

/**
 * What tells two saved keys apart in the pick: the agent name alone cannot — two
 * onboarding agents from different accounts are both "AI Agent". An all-workspaces agent is
 * labelled with the first workspace `/me` lists (an account has no name of its own, its first
 * workspace is the closest thing); a selected one with its first three workspaces and `+N`.
 */
function savedKeyLabel(me: MeInfo): string {
  const names = me.workspaces.map((ws) => ws.name).filter(Boolean);
  if (me.agent.access_mode === 'all') {
    return `${me.agent.name} (all workspaces${names.length > 0 ? ` \u00b7 ${names[0]}` : ''})`;
  }
  if (names.length === 0) return `${me.agent.name} (no workspaces)`;
  const more = names.length > LABEL_WORKSPACES ? ` +${names.length - LABEL_WORKSPACES}` : '';
  return `${me.agent.name} (workspaces: ${names.slice(0, LABEL_WORKSPACES).join(', ')}${more})`;
}

/**
 * Offer a key already stored on this machine instead of asking for one. Every saved
 * profile whose key answers `GET /me` on this server is listed, labelled
 * by {@link savedKeyLabel}; a key that fails `/me` is left out. All-workspaces keys come first,
 * then selected ones, each group in profile order — the profile the nearest project config
 * names, then the global config's, then the rest in file order.
 *
 * `undefined` ⇒ ask for a key (nothing qualifies, or the user chose `k`).
 * A selected key can be picked too: the workspace question that follows offers only the
 * workspaces it reaches.
 *
 * `interactive` (stdin and stdout are TTYs) decides what a single key means: a person is
 * ASKED (Enter = reuse, a pasted key wins), because the saved key may belong to
 * another account than the one being set up; a pipe has nobody to ask and reuses a single
 * all-workspaces key, saying which one it was. Enter in the pick is `k` — a saved key is never
 * the default.
 */
async function findReusableKey(
  apiUrl: string,
  interactive: boolean,
  cwd: string,
): Promise<{ apiKey: string; me: MeInfo | null } | undefined> {
  const names = await listAgentProfiles();
  if (names.length === 0) return undefined;

  const preferred = [
    resolveProjectConfigField('agent', cwd)?.value,
    // Read without `loadConfig()`: its one-time migration writes, and nothing may be written
    // before the manifest is confirmed.
    readProjectConfigFile(globalConfigReadPath())?.agent,
  ].filter((name): name is string => typeof name === 'string' && names.includes(name));
  const ordered = [...new Set([...preferred, ...names])];

  // One candidate per distinct key: two profile names holding the same key are one agent.
  const candidates: Array<{ apiKey: string }> = [];
  const seen = new Set<string>();
  for (const name of ordered) {
    const apiKey = (await loadAgentProfile(name))?.api_key;
    if (!apiKey || seen.has(apiKey)) continue;
    seen.add(apiKey);
    candidates.push({ apiKey });
  }

  const checked = await Promise.all(
    candidates.map(async ({ apiKey }) => ({
      apiKey,
      me: await fetchMe(new OrbitMapClient(apiKey, undefined, apiUrl)),
    })),
  );
  const answered = checked.filter((entry): entry is { apiKey: string; me: MeInfo } => entry.me !== null);
  // Stable sort-free partition: all-workspaces keys first, then selected, profile order kept.
  const usable = [
    ...answered.filter((entry) => entry.me.agent.access_mode === 'all'),
    ...answered.filter((entry) => entry.me.agent.access_mode !== 'all'),
  ];

  if (usable.length === 0) return undefined;

  if (!interactive) {
    // Nobody to ask (piped stdin): only a single all-workspaces key is taken, and the line says
    // which key it was. A selected key is never taken unasked — it fails on the next workspace.
    const all = usable.filter((entry) => entry.me.agent.access_mode === 'all');
    if (all.length === 0) return undefined;
    if (all.length === 1) {
      console.log(
        `Using the saved key of ${savedKeyLabel(all[0]!.me)}. Run with --key to use another.`,
      );
      return all[0]!;
    }
  }

  if (usable.length === 1) {
    const only = usable[0]!;
    // A key on this machine may belong to ANOTHER account than the one being set up (a test
    // account, a colleague's) — reusing it silently would put a new workspace into the wrong account.
    // So ask once, naming the agent and what it reaches. Enter = reuse, a pasted key wins.
    // Hidden like every key prompt: an empty line is Enter, never a key.
    const answer = await promptSecret(
      `Agent API Key (Enter = use the saved key of ${savedKeyLabel(only.me)})`,
    );
    if (answer.trim() === '') return only;
    return { apiKey: answer.trim(), me: null };
  }

  console.log('  Saved keys for this server:');
  console.log('');
  usable.forEach((entry, index) => {
    console.log(`  [${index + 1}] ${savedKeyLabel(entry.me)}`);
  });
  console.log('  [k] Enter or paste a new key');
  console.log('');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(`  Choice [1-${usable.length}, k, Enter = k]`)).trim().toLowerCase();
    if (answer === '' || answer === 'k') return undefined;
    const num = Number.parseInt(answer, 10);
    if (num >= 1 && num <= usable.length) return usable[num - 1]!;
    console.log(`  Please enter a number between 1 and ${usable.length}, or k.`);
  }
  return undefined;
}

/** True when `value` names `group` — by uuid, slug or display name, case-insensitively.
 *  All three match even though {@link WorkspaceGroup.ref} is the uuid: `--workspace-id`
 *  takes either spelling, and so does the `workspace`/`workspace_id` a previous `init`
 *  wrote (a config from 0.13.0 or earlier holds the slug). */
function workspaceMatches(group: WorkspaceGroup, value: string): boolean {
  const wanted = value.trim().toLowerCase();
  return (
    group.ref.toLowerCase() === wanted ||
    (group.slug ?? '').toLowerCase() === wanted ||
    group.name.toLowerCase() === wanted ||
    group.areas.some((area) => (area.workspace?.id ?? '').toLowerCase() === wanted)
  );
}

/**
 * The "Create a new workspace" answer. Nothing is created when it is chosen:
 * `POST /workspaces` is a server write, so it waits for the manifest to be confirmed like
 * every other write of the run, and is listed in that manifest.
 */
interface NewWorkspace {
  create: true;
  name: string;
}

function isNewWorkspace(choice: WorkspaceGroup | NewWorkspace | undefined): choice is NewWorkspace {
  return !!choice && 'create' in choice;
}

/**
 * Which workspace this run sets up.
 *
 * `null` = the choice could not be made and the command must stop (a message was printed).
 * `undefined` = no workspace yet — a scripted run whose key reaches only empty workspaces,
 * handled exactly as an empty `/areas`.
 *
 * `offerNew` (interactive only, and only for a key that may create one) adds
 * `Create a new workspace`: listed first and the Enter default when this folder is outside
 * every connected workspace, last otherwise. A single existing workspace is still taken
 * without a question unless the new one is the default.
 *
 * Choosing it asks for the name with NO default: pressing Enter twice must never
 * create a workspace named after the folder. An empty answer is asked again, three attempts
 * in all, then the run stops (`null`) before anything is written.
 */
async function chooseWorkspace(
  groups: WorkspaceGroup[],
  options: InitOptions,
  context: {
    interactive: boolean;
    preferred?: string;
    offerNew?: { isDefault: boolean };
  },
): Promise<WorkspaceGroup | NewWorkspace | null | undefined> {
  const wanted = options.workspaceId;
  if (wanted) {
    const hit = groups.find((group) => workspaceMatches(group, wanted));
    if (hit) return hit;
    console.error(
      `Error: no workspace "${wanted}" among the ones this key can see ` +
        `(${groups.map((group) => group.ref || group.name).join(', ')}).`,
    );
    return null;
  }

  // A scripted run cannot be asked, so it decides on the evidence `/areas` gives: the empty
  // workspaces `GET /me` adds are left out of the guess whenever there is more than one
  // workspace — exactly the set `/areas` alone shows. `--workspace-id` above
  // still reaches every one of them.
  const offerNew = context.interactive ? context.offerNew : undefined;
  const pool =
    !context.interactive && groups.length > 1
      ? groups.filter((group) => group.areas.length > 0)
      : groups;

  if (pool.length === 1 && !offerNew?.isDefault) return pool[0]!;

  // A workspace already recorded above the current directory is the answer to "which one" in
  // the incremental case — a second area of a workspace this tree already belongs to.
  if (context.preferred) {
    const hit = groups.find((group) => workspaceMatches(group, context.preferred!));
    if (hit) return hit;
  }

  if (!context.interactive) {
    if (pool.length === 0) return undefined;
    console.error(
      'Error: this key can see several workspaces — re-run with --workspace-id <slug>: ' +
        pool.map((group) => `${group.ref || group.name} (${group.areas.length} areas)`).join(', '),
    );
    return null;
  }

  const choices: Array<WorkspaceGroup | 'new'> = offerNew
    ? offerNew.isDefault
      ? ['new', ...groups]
      : [...groups, 'new']
    : [...groups];
  // Workspace names are padded so the "(areas: …)" column lines up.
  const nameWidth = Math.max(0, ...groups.map((group) => group.name.length));

  console.log('');
  console.log('  Which workspace is this project part of?');
  choices.forEach((choice, index) => {
    const label =
      choice === 'new'
        ? 'Create a new workspace'
        : `Use existing: ${choice.name.padEnd(nameWidth)}  (areas: ${
            choice.areas.map((area) => area.slug).join(', ') || 'none yet'
          })`;
    console.log(`  [${index + 1}] ${label}${index === 0 ? '   (default)' : ''}`);
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(`  Choice [1-${choices.length}, Enter = 1]`)).trim();
    const num = answer === '' ? 1 : Number.parseInt(answer, 10);
    if (num >= 1 && num <= choices.length) {
      const choice = choices[num - 1]!;
      if (choice !== 'new') return choice;
      return askNewWorkspaceName();
    }
    console.log(`  Please enter a number between 1 and ${choices.length}.`);
  }

  console.error('Error: no workspace chosen.');
  return null;
}

/** The name for `Create a new workspace` — required, never defaulted. */
async function askNewWorkspaceName(): Promise<NewWorkspace | null> {
  console.log('');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const name = (await prompt('  Name for the new workspace')).trim();
    if (name) return { create: true, name };
    if (attempt < 2) console.log('  Please type a name for the new workspace.');
  }
  console.error('Error: no workspace name given.');
  return null;
}

// ── One workspace = one directory = one .orbitmap ────────────────────────────
//
// The *read* side survives a nested layout; this is the write side, which keeps one from
// being created by accident in the first place. `planCloudLayout` refuses to extend a
// foreign root — but on its own it would then quietly found a rival root in `cwd`, even
// when that directory sits inside another workspace's tree, with no warning at all.
//
// DECISION (ADR 0002 §9): nesting is **allowed only with explicit consent**, not banned.
// Banning it outright would break legitimate layouts nobody chose — a workspace checked out
// inside a personal umbrella directory that is itself a workspace — and the resolver
// handles them correctly. But it is never what someone means by accident, so it takes a
// confirmed "yes" interactively and `--allow-nested` in a script.

/** A workspace root that would end up nested with the one `init` is about to write. */
interface NestingConflict {
  /** `'inside'`: cwd sits under `root`. `'above'`: `root` sits under cwd. */
  direction: 'inside' | 'above';
  root: string;
  workspace: string;
}

/**
 * The workspace root this tree already belongs to, from the nearest `.orbitmap/config.json`
 * that declares a workspace — the anchor of the **incremental** scenario: running `init`
 * inside a new area's directory must extend that workspace's existing map rather than start
 * a second, competing one next to it.
 *
 * Either spelling counts: `workspace_id` (the binding) or a legacy slug-only `workspace`
 * from 0.13.0 and earlier. The value handed back is the **label** where there is one, so
 * the nesting warnings name a workspace a human recognises rather than a uuid;
 * `workspaceMatches` accepts slug, uuid and display name alike, so matching is unaffected.
 */
function findExistingWorkspaceRoot(
  cwd: string,
): { root: string; workspace: string } | undefined {
  const hit = resolveProjectWorkspaceBinding(cwd);
  if (!hit) return undefined;
  // <root>/.orbitmap/config.json → <root>
  return { root: dirname(dirname(hit.file)), workspace: hit.label ?? hit.value };
}

/**
 * Every workspace root that would sit inside `cwd`, or contain it, and is **not** the
 * workspace being set up.
 *
 * Both directions matter and they fail the same way. Downward (`init` in a directory that
 * already holds another workspace's checkout) is the symmetric twin of upward: whichever end
 * you start from, you end up with two `.orbitmap` roots on one path, and every later question
 * — which workspace does this file belong to, where do its documents live — has two answers.
 *
 * The downward scan is bounded to the directories `init` already inspects when it looks for
 * area subdirectories, two levels deep: enough for the checkout-inside-a-checkout layouts
 * this is about, and never a walk of an entire disk.
 */
function findNestingConflicts(cwd: string, group: WorkspaceGroup | undefined): NestingConflict[] {
  const conflicts: NestingConflict[] = [];

  const above = findExistingWorkspaceRoot(cwd);
  // Same directory ⇒ nothing is nested: `init` re-points the one config that is already
  // there rather than adding a second root beside it.
  if (
    above &&
    resolve(above.root) !== resolve(cwd) &&
    !(group && workspaceMatches(group, above.workspace))
  ) {
    conflicts.push({ direction: 'inside', root: above.root, workspace: above.workspace });
  }

  for (const dir of descendantDirectories(cwd, 2)) {
    const config = readProjectConfigFile(join(dir, ORBITMAP_DIR, CONFIG_FILENAME));
    // Either spelling declares a workspace; the label is preferred for the message.
    const declared = config?.workspace || config?.workspace_id;
    // `area` marks a marker, not a root.
    if (!declared || config?.area) continue;
    // Note the asymmetry with the upward case above: downward, the *same* workspace is a
    // conflict too. Going up, `planCloudLayout` adopts the existing root and writes a mere
    // marker, so no second root appears; coming down it cannot — the root here would be new
    // — and two roots for one workspace means two copies of its documents, which is the rule
    // itself, not a variation on it.
    conflicts.push({ direction: 'above', root: dir, workspace: declared });
  }

  return conflicts;
}

/** Candidate directories under `root`, up to `depth` levels down, `root` itself excluded. */
function descendantDirectories(root: string, depth: number): string[] {
  if (depth <= 0) return [];
  const children = listCandidateDirectories(root);
  return children.flatMap((child) => [child, ...descendantDirectories(child, depth - 1)]);
}

/**
 * Report a nested layout and decide whether to go on. `true` ⇒ proceed.
 *
 * Interactive: name the other workspace and its directory, then require a typed `yes` — a
 * bare Enter is a no, because the safe answer must be the cheap one. Scripted: refuse, with
 * the two ways forward spelled out. Nothing has been written when this is asked.
 */
async function confirmNesting(
  conflicts: NestingConflict[],
  cwd: string,
  interactive: boolean,
): Promise<boolean> {
  if (conflicts.length === 0) return true;

  const lines = conflicts.map((conflict) =>
    conflict.direction === 'inside'
      ? `  this directory is inside workspace "${conflict.workspace}" (root: ${conflict.root})`
      : `  workspace "${conflict.workspace}" already has a root below it (${conflict.root})`,
  );

  const preamble =
    'OrbitMap keeps one workspace per directory: one .orbitmap holding one config and one ' +
    'copy of the documents. Setting one up here would put two workspace roots on the same ' +
    'path, and every file under it would then belong to both.';

  if (!interactive) {
    console.error(`Error: ${cwd} would nest workspaces.`);
    for (const line of lines) console.error(line);
    console.error('');
    console.error(preamble);
    console.error(
      'Re-run `orbitmap init` in a directory outside that tree, or pass --allow-nested if ' +
        'the nesting is what you want.',
    );
    return false;
  }

  console.log('');
  console.log(`Warning: ${cwd} would nest workspaces.`);
  for (const line of lines) console.log(line);
  console.log('');
  console.log(preamble);
  console.log('');

  const answer = (await prompt('  Set up a workspace here anyway? [yes/No]')).trim().toLowerCase();
  if (answer === 'yes' || answer === 'y') return true;

  console.error('Error: cancelled — no file was written.');
  return false;
}

// ── The write manifest: everything this run is about to write ────────────────
//
// The onboarding Connect screen promises that the CLI "shows you what it will write before
// writing anything". The nesting check alone refuses BEFORE writing and the area-creation
// step lists areas only, so without this manifest the first thing cloud `init` writes — the
// API key in `~/.orbitmap/credentials.json` — would land before any of the directory
// questions were even asked. The manifest is deliberately the mirror image of `uninstall`'s
// removal manifest: the same two sections ("In this repository" / "On this machine"), the
// same `Row` shape and the same `~/…` display helpers, so the pair reads as one idea.
//
// Two rules the shape encodes:
//
//   * **Computed, never hard-coded.** The set follows the role (an umbrella maps several
//     directories, an area directory maps one), the skill scope (`user` writes under `~`,
//     `project` writes into the repository) and the agent (which instructions file, whether
//     there are skill files at all, whether a hook exists). A fixed list would be wrong for
//     most of the six agents.
//   * **`+` is a new file, `~` is an edit.** Creating a file nobody owns is not the worry;
//     changing one the user wrote is, so that distinction gets its own column.
//
// ONE question covers the whole thing — files and areas together. The area-creation prompt
// is a *block of this manifest*, not a second question beside it.

/** A {@link Row} with the one column `uninstall` has no use for. */
interface ManifestRow extends Row {
  /** `+` a file that does not exist yet, `~` an edit to one that is already there. */
  mark: '+' | '~';
  /**
   * The mapped directory this row exists for (an area marker), so a summary can drop the rows
   * of an area that was never created. Absent on rows that belong to no single area.
   */
  forDir?: string;
  /** Set on the workspace-config row, whose area-path count a summary recounts. */
  isConfig?: true;
  /** Set on the machine-local link row, which lists the out-of-tree directories it covers. */
  outOfTreeDirs?: string[];
}

/** Everything one `init` run would write, split the way the user thinks about it. */
interface WriteManifest {
  /** Files inside the repository (and, at project skill scope, the agent install too). */
  project: ManifestRow[];
  /** Files in the home directory, shared with every other OrbitMap project. */
  machine: ManifestRow[];
  /** Directories that become areas — the thing the single confirmation also covers. */
  creating: AreaToCreate[];
  /** Named only when the workspace is known; a zero-area account learns it after creating. */
  workspaceName?: string;
  /** A workspace this run creates on the server (`POST /workspaces`), by name. */
  newWorkspace?: string;
  /**
   * Directories that did not become an area, with why. Never set on the plan — it only exists
   * on the report built by {@link reportedManifest}, after the server has answered.
   */
  skipped?: Array<{ name: string; reason: string }>;
}

/** Which agents, at which (one) scope, and therefore which files — see {@link planSkillInstall}. */
interface SkillPlan {
  scope: SkillScope;
  installs: Array<{ agent: AgentType; target: InstallTarget }>;
}

const pathCount = (n: number): string => `${n} area path${n === 1 ? '' : 's'}`;

function configRowDetail(areaPaths: number): string {
  return areaPaths > 0
    ? `the workspace connection and ${pathCount(areaPaths)}`
    : 'the workspace connection';
}

function outOfTreeRowDetail(n: number): string {
  return `${n} out-of-tree area path${n === 1 ? '' : 's'} (machine-local)`;
}

/** A refusal reason as one short phrase: trimmed, without its closing full stop. */
function reasonPhrase(reason: string): string {
  return reason.trim().replace(/\.+$/, '');
}

function markFor(file: string): '+' | '~' {
  return existsSync(file) ? '~' : '+';
}

/**
 * The `.gitignore` entries of `dir` that are still missing — `ensureGitignore`'s decision,
 * made without writing. Matching is exact on the trimmed line, exactly as there.
 */
function pendingGitignoreLines(dir: string, entries: string[]): string[] {
  const file = join(dir, '.gitignore');
  const content = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const present = new Set(content.split(/\r?\n/).map((line) => line.trim()));
  return entries.filter((entry) => !present.has(entry));
}

/**
 * Build the manifest for one cloud run.
 *
 * Called **before** anything is written, in both the interactive and the scripted path: the
 * `+`/`~` column is a snapshot of the disk as it was, so a summary printed afterwards still
 * says which files this run created and which it edited.
 */
function buildWriteManifest(params: {
  cwd: string;
  root: string;
  global: boolean;
  agentSlug: string;
  /** Directories already mapped to an existing area. */
  placements: AreaPlacement[];
  /** Directories this run turns into areas (their markers land in the same run). */
  creating: AreaToCreate[];
  /** `null` when `--no-skills`, an unusable `--scope`, or "skip" was answered. */
  skills: SkillPlan | null;
  workspaceName?: string;
  newWorkspace?: string;
}): WriteManifest {
  const { cwd, root, global, placements, creating, skills } = params;
  const project: ManifestRow[] = [];
  const machine: ManifestRow[] = [];
  const homeDir = os.homedir();
  const inRepo = (file: string): string => projectDisplay(file, cwd);
  const onMachine = (file: string): string => homeDisplay(file, homeDir);

  // Every directory that ends up mapped: matched already, or created in a moment.
  const mapped = [
    ...placements.map((placement) => ({ slug: placement.area.slug, dir: placement.dir })),
    ...creating.map((target) => ({ slug: slugify(target.name), dir: target.dir })),
  ];

  // 1. The workspace config — in the repository, or in the home directory with `--global`.
  const configFile = global
    ? globalConfigWritePath()
    : join(root, ORBITMAP_DIR, CONFIG_FILENAME);
  (global ? machine : project).push({
    mark: markFor(configFile),
    path: global ? onMachine(configFile) : inRepo(configFile),
    detail: configRowDetail(mapped.length),
    isConfig: true,
  });

  // 2. One marker per mapped directory. The root needs none — its own `areas` map covers it.
  const outOfTree: string[] = [];
  for (const entry of mapped) {
    if (resolve(entry.dir) === resolve(root)) continue;
    if (normalizeAreaPathKey(relative(root, entry.dir) || '.') === undefined) {
      outOfTree.push(entry.dir);
    }
    const file = join(entry.dir, ORBITMAP_DIR, CONFIG_FILENAME);
    project.push({
      mark: markFor(file),
      path: inRepo(file),
      detail: `area marker (${entry.slug})`,
      forDir: entry.dir,
    });
  }
  if (outOfTree.length > 0) {
    // Absolute paths are machine-specific, so they never go in the committable config.
    const link = join(root, ORBITMAP_DIR, LINK_FILE);
    project.push({
      mark: markFor(link),
      path: inRepo(link),
      detail: outOfTreeRowDetail(outOfTree.length),
      outOfTreeDirs: outOfTree,
    });
  }

  // 3. `.gitignore` — the scoped entries at the root. `--global` writes no repository
  //    config, so it adds no ignore lines for one either. `init` writes no other file there.
  const ignoreTargets = new Map<string, string[]>();
  if (!global) {
    ignoreTargets.set(resolve(root), [`${ORBITMAP_DIR}/${DOCS_DIR}/`, `${ORBITMAP_DIR}/${LINK_FILE}`]);
  }
  for (const [dir, entries] of ignoreTargets) {
    const pending = pendingGitignoreLines(dir, entries);
    if (pending.length === 0) continue;
    const file = join(dir, '.gitignore');
    project.push({
      mark: markFor(file),
      path: inRepo(file),
      detail: `${pending.length} OrbitMap line${pending.length === 1 ? '' : 's'}`,
    });
  }

  // 4. The API key. Never in a committable file — always the home directory (ADR 0002).
  const credentials = credentialsPath();
  machine.push({
    mark: markFor(credentials),
    path: onMachine(credentials),
    detail: `your API key (profile "${params.agentSlug}")`,
  });

  // 5. The agent installs — one set of rows per agent. At user scope each is a
  //    home-directory change; at project scope it lands in this repository, which is why the
  //    section is chosen and not assumed.
  for (const { agent, target } of skills?.installs ?? []) {
    const into = target.scope === 'user' ? machine : project;
    const display = target.scope === 'user' ? onMachine : inRepo;

    if (target.skillsDir !== null) {
      const existing = SKILLS.filter((skill) => existsSync(join(target.skillsDir!, skill.name)));
      into.push({
        mark: existing.length > 0 ? '~' : '+',
        path: `${display(target.skillsDir)}${sep}orbitmap*`,
        detail: `${SKILLS.length} skill directories`,
      });
    }

    // Read off the block that will actually be written: a skills-capable agent gets the thin
    // hook, everything else gets every skill body inlined — two very different line counts,
    // and the one number that tells the user how much of their file this touches.
    // Same agent narrowing as `setupSkills`: the project caveat names each agent's folders.
    const block =
      target.skillsDir !== null ? buildInstallBlock(agent, target) : buildGenericBlock();
    const prelude = existsSync(target.configPath) ? '' : (agentConfigPrelude(agent) ?? '');
    const lines = (prelude + block).split('\n').length;
    into.push({
      mark: markFor(target.configPath),
      path: display(target.configPath),
      detail: `the OrbitMap block (${lines} lines)`,
    });

    const hook = resolveHookSettingsPath(agent, target);
    if (hook !== null) {
      into.push({ mark: markFor(hook), path: display(hook), detail: 'the OrbitMap hook entry' });
    }

    // A project-scope Cursor install removes the block an older CLI inlined into `.cursorrules`.
    if (agent === 'cursor' && target.scope === 'project') {
      const legacy = join(params.cwd, LEGACY_CURSOR_RULES_FILE);
      const legacyText = existsSync(legacy) ? readFileSync(legacy, 'utf-8') : '';
      if (legacyText.includes(MARKER_START_PREFIX) && legacyText.includes(MARKER_END)) {
        project.push({ mark: '~', path: inRepo(legacy), detail: 'the old OrbitMap block is removed' });
      }
    }

    // The permission allowlist is project-scoped whatever the skill scope: Claude Code reads
    // permissions from the project's own settings file, so it lands in the repository even
    // when everything else went to ~/.claude. Listed in the repository half for that reason.
    if (agent === 'claude') {
      const allowlist = resolveAllowlistSettingsPath(params.cwd);
      project.push({
        mark: markFor(allowlist),
        path: inRepo(allowlist),
        detail: `permission to run \`orbitmap\` commands without asking (${CLAUDE_ALLOWLIST_ENTRY})`,
      });
    }
  }

  return {
    project,
    machine,
    creating,
    ...(params.workspaceName ? { workspaceName: params.workspaceName } : {}),
    ...(params.newWorkspace ? { newWorkspace: params.newWorkspace } : {}),
  };
}

/**
 * The manifest of what a scripted run actually did.
 *
 * {@link buildWriteManifest} runs from the PLAN, before the server has answered, so it lists
 * every directory it meant to create. The closing summary is a report: a create the server
 * refused (a 409 `SLUG_ALREADY_EXISTS`) or a directory that was skipped is not an area this run
 * created, owns no marker and is no area path. Patched rather than rebuilt: the `+`/`~` marks
 * are a snapshot of the disk before the writes, and a second build would see them as edits.
 */
function reportedManifest(params: {
  plan: WriteManifest;
  /** Where each directory ended up: the placements of areas this run created. */
  created: AreaPlacement[];
  skipped: Array<{ target: AreaToCreate; reason: string }>;
  /** Area paths the written config carries ({@link WrittenLayout.areaCount}). */
  areaPaths: number;
}): WriteManifest {
  const { plan, created, skipped } = params;
  const createdDirs = new Set(created.map((placement) => resolve(placement.dir)));
  const refused = new Set(
    plan.creating.map((target) => resolve(target.dir)).filter((dir) => !createdDirs.has(dir)),
  );

  const rows = (list: ManifestRow[]): ManifestRow[] =>
    list.flatMap((row): ManifestRow[] => {
      if (row.forDir !== undefined && refused.has(resolve(row.forDir))) return [];
      if (row.isConfig) return [{ ...row, detail: configRowDetail(params.areaPaths) }];
      if (row.outOfTreeDirs) {
        const kept = row.outOfTreeDirs.filter((dir) => !refused.has(resolve(dir)));
        if (kept.length === 0) return [];
        return [{ ...row, detail: outOfTreeRowDetail(kept.length), outOfTreeDirs: kept }];
      }
      return [row];
    });

  return {
    ...plan,
    project: rows(plan.project),
    machine: rows(plan.machine),
    creating: plan.creating.filter((target) => createdDirs.has(resolve(target.dir))),
    skipped: skipped.map((entry) => ({ name: entry.target.name, reason: reasonPhrase(entry.reason) })),
  };
}

function printManifestRows(rows: ManifestRow[]): void {
  if (rows.length === 0) return;
  const width = Math.max(...rows.map((row) => row.path.length));
  for (const row of rows) {
    console.log(`    ${row.mark} ${row.path.padEnd(width + 2)} ${row.detail}`);
  }
}

/**
 * Print the manifest — as a plan before the question, or as a summary after the writes.
 *
 * Both tenses render the same rows from the same object; a scripted run has nothing to
 * confirm but still deserves to be told what it just did to the home directory.
 */
function printWriteManifest(manifest: WriteManifest, mode: 'plan' | 'summary'): void {
  console.log('');
  console.log(
    mode === 'plan'
      ? 'OrbitMap is about to write:   (+ a new file,  ~ an edit to a file you already have)'
      : 'OrbitMap wrote:   (+ created,  ~ edited)',
  );

  if (manifest.project.length > 0) {
    console.log('');
    console.log('  In this repository');
    printManifestRows(manifest.project);
  }

  if (manifest.machine.length > 0) {
    console.log('');
    console.log('  On this machine (shared with any other OrbitMap projects)');
    printManifestRows(manifest.machine);
  }

  if (manifest.newWorkspace) {
    console.log('');
    console.log(
      mode === 'plan'
        ? `  Workspace to create: "${manifest.newWorkspace}"`
        : `  Workspace created: "${manifest.newWorkspace}"`,
    );
  }

  if (manifest.creating.length > 0) {
    const where = manifest.workspaceName ? ` in workspace "${manifest.workspaceName}"` : '';
    console.log('');
    console.log(mode === 'plan' ? `  Areas to create${where}:` : `  Areas created${where}:`);
    for (const target of manifest.creating) console.log(creationLine(target, '    '));
  }

  if (manifest.skipped && manifest.skipped.length > 0) {
    console.log('');
    console.log('  Areas not created:');
    for (const entry of manifest.skipped) console.log(`    skipped ${entry.name} (${entry.reason})`);
  }
}

/**
 * Show the manifest and take the one answer that covers all of it. `true` ⇒ write.
 *
 * Enter is yes, which is what makes the happy path one keystroke; anything else cancels, and
 * cancelling is an answer rather than a failure, so the exit code stays 0 (`uninstall` treats
 * its own cancellation the same way). Nothing has been written when this is asked — not the
 * config, not the skills, and not `~/.orbitmap/credentials.json`.
 */
async function confirmWrites(manifest: WriteManifest): Promise<boolean> {
  printWriteManifest(manifest, 'plan');

  console.log('');
  const answer = (await prompt('  Write them? [Y/n]')).trim().toLowerCase();
  if (!answer || answer === 'y' || answer === 'yes') return true;

  console.log('');
  console.log('Cancelled — nothing was written, in this repository or on this machine.');
  console.log('Your workspace, areas and documents are untouched.');
  return false;
}

// ── Path 1: cloud ─────────────────────────────────────────────────────────────
//
// ADR 0002: the config written here goes to `<root>/.orbitmap/config.json` by default
// (`--global` opts into the machine-wide `~/.orbitmap/config.json`), holds no secret, and names
// an `agent` profile instead of embedding the key. The key itself always goes to
// `~/.orbitmap/credentials.json`, regardless of `--global`.
//
// Schema v2 makes that file **workspace-first**: it records the `workspace` this tree belongs
// to plus an `areas` directory map, and deliberately never an `area` field — one repository
// root can hold several areas, and a single `area` could only ever name one of them. Each
// mapped directory additionally gets a marker config of its own (`{"area": "<slug>"}`), which
// is what pins an area when a command runs from a subdirectory of it.

const FILES_TO_CLOUD_HELP = 'you can ask your agent to save this work in the cloud, or write to hello@orbitmap.ai';

async function cloudInit(options: InitOptions, apiKeyInput?: string): Promise<void> {
  const nonInteractive = !!apiKeyInput;
  if (!nonInteractive) console.log('OrbitMap CLI Setup\n');

  // The directory this run sets up — `process.cwd()`, unless that is a subfolder of a git
  // checkout, in which case the repository is the project. Resolved once, here,
  // and threaded through everything below: the key reuse, the layout, the area creation, the
  // scan, the config/markers/.gitignore, a project-scope skills install and the Next block.
  const cwd = await resolveProjectDirectory(process.cwd(), !nonInteractive);

  // Said before the key is asked for: the person may rather stay on files, or choose Postgres.
  const filesWorkspace = folderMode(cwd) === 'local' ? existingFilesWorkspace(cwd) : undefined;
  if (filesWorkspace) {
    console.log(
      `This folder holds the files workspace "${filesWorkspace.name ?? basename(cwd)}". Its work cannot be moved to ` +
        'the cloud by a script today; the files stay as they are.',
    );
    console.log(`After connecting ${FILES_TO_CLOUD_HELP}.\n`);
  }

  // Same ladder every other command uses (ORBITMAP_API_URL → default), so a key issued by
  // a non-production host validates against that host instead of failing here while every
  // later command in the same shell talks to it happily. `--advanced` still lets an
  // interactive run type a one-off host over the top.
  let fullApiUrl = resolveApiUrl();
  let apiKey: string;
  /** `GET /me`, when this server has it — already in hand for a reused key. */
  let me: MeInfo | null = null;

  if (nonInteractive) {
    apiKey = apiKeyInput!;
    if (fullApiUrl !== DEFAULT_API_URL) {
      console.log(`Using API URL from ORBITMAP_API_URL: ${fullApiUrl}`);
    }
    console.log('Validating credentials...');
  } else {
    if (options.advanced) {
      const currentHost = fullApiUrl.replace(/\/api\/agent\/?$/, '');
      const apiUrl = await prompt('API URL', currentHost || DEFAULT_API_HOST);
      fullApiUrl = apiUrl.replace(/\/+$/, '') + '/api/agent';
      if (fullApiUrl !== DEFAULT_API_URL) {
        console.log(
          `Note: ${fullApiUrl} is used to validate the key right now and is then ` +
            'discarded — config files no longer store a custom api_url (ADR 0002). Every ' +
            'later command will talk to ' +
            `${DEFAULT_API_URL} unless you set ORBITMAP_API_URL in your environment.`,
        );
      }
    }

    // Keys already on this machine are offered instead of a paste —
    // never taken silently in an interactive run, and never when `--key`/`--token`
    // named one.
    const reused = await findReusableKey(fullApiUrl, canAskUser(), cwd);
    if (reused) {
      apiKey = reused.apiKey;
      me = reused.me;
    } else {
      apiKey = (await promptSecret('Agent API Key')).trim();
      if (!apiKey) {
        console.error('Error: Agent API Key is required.');
        process.exitCode = 1;
        return;
      }
    }
    console.log('\nValidating credentials...');
  }

  // No area header on purpose: this call must succeed before anything is known about areas,
  // and pinning one here would hide the very areas the workspace question is about.
  const client = new OrbitMapClient(apiKey, undefined, fullApiUrl);

  let areas: AreaEntry[];
  try {
    areas = parseAreaEntries(await client.getAreas());
  } catch (error) {
    const nl = nonInteractive ? '' : '\n';
    if (error instanceof Error) {
      console.error(`${nl}Validation failed: ${error.message}`);
      // A server that needs a newer CLI refuses init too: say how to update.
      const update = upgradeCommandFor(error);
      if (update) console.error(`Update: ${update}`);
    } else {
      console.error(`${nl}Validation failed: could not connect to API.`);
    }
    process.exitCode = 1;
    return;
  }

  // After `/areas`, never before: `/areas` is the validation call and must stay the first
  // request a typed key makes. A 404 (a server before 10.22.0) leaves `me` null and every
  // step below works from `/areas` alone.
  if (!me) me = await fetchMe(client);

  const existing = findExistingWorkspaceRoot(cwd);
  const groups = me ? groupsFromMe(me, areas) : groupAreasByWorkspace(areas);

  let group: WorkspaceGroup | undefined;
  /** Set when this run creates the workspace — after the manifest is confirmed. */
  let newWorkspace: NewWorkspace | undefined;

  if (options.newWorkspace) {
    // The explicit answer — the only way a scripted run creates a workspace.
    if (options.workspaceId) {
      console.error('Error: --new-workspace and --workspace-id name two different workspaces — pass one.');
      process.exitCode = 1;
      return;
    }
    if (!me?.can_create_workspaces) {
      console.error(
        me
          ? `Error: ${me.agent.name} cannot create workspaces — only an agent that reaches all ` +
              'workspaces, owned by someone allowed to create them, can. Create the workspace in ' +
              'the app, or use another key.'
          : 'Error: this server cannot create a workspace from the terminal (no GET /me). ' +
              'Create the workspace in the app and re-run with --workspace-id.',
      );
      process.exitCode = 1;
      return;
    }
    const name =
      typeof options.newWorkspace === 'string' && options.newWorkspace.trim()
        ? options.newWorkspace.trim()
        : defaultWorkspaceName(cwd);
    newWorkspace = { create: true, name };
  } else if (groups.length > 0) {
    // "Create a new workspace" is offered only interactively, only to a key that may create one, and
    // is the default only for a folder outside every connected workspace: no workspace root
    // above it, and no visible area matching it or any of its subdirectories. A key that
    // sees no area at all — a brand-new account — keeps its one (empty) workspace as the
    // answer instead: creating a second one there would strand the first.
    const offerNew =
      !nonInteractive && me?.can_create_workspaces && me.agent.access_mode === 'all'
        ? {
            isDefault:
              !existing &&
              areas.length > 0 &&
              !detectAreaForDirectory(cwd, areas) &&
              detectAreaDirectories(cwd, areas).matched.length === 0,
          }
        : undefined;
    const chosen = await chooseWorkspace(groups, options, {
      interactive: !nonInteractive,
      ...(existing ? { preferred: existing.workspace } : {}),
      ...(offerNew ? { offerNew } : {}),
    });
    if (chosen === null) {
      process.exitCode = 1;
      return;
    }
    if (isNewWorkspace(chosen)) newWorkspace = chosen;
    else group = chosen;
  }
  // No `else`: an empty `/areas` is the onboarding case, and `createMissingAreas` below is
  // what answers it. Only if that finds nothing to create is there anything to report.

  // One workspace = one directory (ADR 0002 §9). Asked here, before the first write: a
  // refusal must leave the disk exactly as it was, including `~/.orbitmap/credentials.json`.
  if (!options.allowNested) {
    const conflicts = findNestingConflicts(cwd, group);
    if (!(await confirmNesting(conflicts, cwd, !nonInteractive))) {
      process.exitCode = 1;
      return;
    }
  }

  // Identity for the credential profile. `/areas` does not carry the agent, and `/context`
  // does — scoped to a single area it cannot hit the multi-area failure that makes it unusable
  // as the validation call. Best-effort: a provider that refuses it costs a nicer profile
  // name, not the setup. Read-only, so it can happen before the confirmation.
  const agent =
    me && me.agent.name
      ? { name: me.agent.name, slug: me.agent.slug || slugify(me.agent.name) }
      : await resolveAgentIdentity(client, group?.areas[0]?.id);
  const profile = await chooseProfileName(agent.slug, apiKey, me?.agent.id, fullApiUrl);

  const { root, role, placements, createFor } = await planCloudLayout({
    cwd,
    group,
    options,
    interactive: !nonInteractive,
    ...(existing ? { existing } : {}),
  });

  // An area for every repository that has none — planned before anything is written, so the
  // new areas land in this run's `areas` map, get their directory markers, and appear in the
  // manifest below as part of the same single question.
  const creation = planAreaCreation({
    cwd,
    root,
    scope: createFor,
    areas,
    placements,
    interactive: !nonInteractive,
  });

  // Detected once, before the plan: it decides whether Cursor joins the agents, the Codex hook
  // line, the no-agent notice and the Next block.
  const presence = detectInstalledAgents();

  // The last of the questions: at which scope (the agents are Claude Code and Codex, plus
  // Cursor when it is on this machine, unless `--agent` names one). Asked here rather than at
  // the end of the run because the manifest cannot name the skill directories, the
  // instructions files or the hooks until it knows.
  const skills = await planSkillInstall(options, cwd, presence);

  const manifest = buildWriteManifest({
    cwd,
    root,
    global: !!options.global,
    agentSlug: profile.name,
    placements,
    creating: creation.chosen,
    skills,
    ...(group ? { workspaceName: group.name } : {}),
    ...(newWorkspace ? { workspaceName: newWorkspace.name, newWorkspace: newWorkspace.name } : {}),
  });

  // ── Nothing above this line has written a byte. ─────────────────────────────
  // Interactively the manifest is shown and answered first; a scripted run never blocks and
  // gets the same manifest as a summary at the end.
  if (!nonInteractive && !(await confirmWrites(manifest))) return;

  // The first write of the run, ahead of the credentials: a refusal (403, 409, a dead
  // server) stops here and leaves this machine exactly as it was.
  if (newWorkspace) {
    try {
      const created = await client.createWorkspace({ name: newWorkspace.name });
      group = {
        ref: created.data.id,
        ...(created.data.slug ? { slug: created.data.slug } : {}),
        name: created.data.name || newWorkspace.name,
        areas: [],
      };
    } catch (error) {
      console.error(
        `Error: could not create workspace "${newWorkspace.name}": ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log('');
    console.log(`Created workspace "${group.name}".`);
  }

  // Secret goes to credentials.json under the agent's own profile — never into a config
  // file that might get committed.
  await saveAgentProfile(profile.name, { api_key: apiKey });

  const created = await executeAreaCreation({
    client,
    plan: creation,
    ...(group ? { group } : {}),
  });
  if (created.group) group = created.group;
  const allPlacements = [...placements, ...created.placements];

  // The scan verdict for the folder this run just connected — offline, bounded to the
  // directories `init` walked, and sent regardless of its value: the server decides what to
  // do with it (seed the fallback demo on an otherwise-empty `nothing-to-read` workspace, or
  // nothing at all), so there is one code path here rather than a client-side branch on the
  // verdict.
  const demoScan = await executeOnboardingScan({ client, root, group });
  if (demoScan.group) group = demoScan.group;

  const written = await writeCloudLayout({
    root,
    cwd,
    workspace: group?.ref,
    ...(group?.slug ? { workspaceLabel: group.slug } : {}),
    agentSlug: profile.name,
    placements: allPlacements,
    global: !!options.global,
  });

  const nl = nonInteractive ? '' : '\n';
  const connectedTo = `${agent.name}${group ? ` on workspace ${group.name}` : ''}`;

  // A folder that ends the run with no area at all is not a successful setup, whatever else
  // was written: every area-scoped command run here has nothing to scope to.
  // Two outcomes are not this: the seeded demo (its area exists; `map-area` places it later)
  // and an interactive "Neither — just record the workspace connection", which asked for it.
  const choseNoArea = !nonInteractive && role === 'other' && createFor === 'none' && !options.area;
  const noArea = written.areaCount === 0 && !demoScan.summaryLine && !choseNoArea;
  if (noArea) {
    const message = `No area was created for ${cwd}. ${noAreaReason({
      skipped: created.skipped,
      ...(group ? { group } : {}),
      ...(options.area ? { area: options.area } : {}),
    })}.`;
    if (nonInteractive) {
      console.error(message);
      process.exitCode = 1;
    } else {
      console.log(`${nl}Warning: ${message}`);
    }
    console.log(`Recorded the connection only (as ${connectedTo}).`);
  } else {
    console.log(`${nl}✓ Connected as ${connectedTo}`);
  }
  if (written.replacedWorkspace) {
    console.log(
      `This folder was connected to workspace ${written.replacedWorkspace} before — its areas ` +
        'were replaced, not merged.',
    );
  }
  if (written.configLabel) {
    console.log(`Configuration saved to ${written.configLabel}${options.global ? ' (--global)' : ''}`);
  }
  console.log(`API key saved to ${credentialsPath()} (profile "${profile.name}")`);
  if (profile.note) console.log(profile.note);

  if (demoScan.summaryLine) {
    console.log('');
    console.log(demoScan.summaryLine);
  }

  if (allPlacements.length > 0) {
    console.log('');
    console.log('Area directories:');
    for (const placement of allPlacements) {
      const label = relative(cwd, placement.dir) || '.';
      console.log(`  ${placement.area.slug.padEnd(24)} ${label}  (${placement.how})`);
    }
  } else if (role === 'other' && group && !noArea) {
    console.log('');
    console.log('No directory was mapped to an area — commands will run at workspace scope.');
    console.log('Map one later by re-running `orbitmap init` inside that area\'s directory.');
  }

  for (const marker of written.markerLabels) {
    console.log(`Marked ${marker}`);
  }
  for (const marker of written.clearedMarkerLabels) {
    console.log(`Cleared ${marker} — that area belongs to the previous workspace`);
  }
  if (written.linkLabel) {
    console.log(`Recorded out-of-tree areas in ${written.linkLabel} (machine-local).`);
  }
  if (written.ignored.length > 0) {
    console.log(`Added ${written.ignored.join(', ')} to .gitignore.`);
  }
  if (written.gitignoreShadowed) {
    console.log(
      `\nNote: .gitignore already ignores the whole ${ORBITMAP_DIR}/ directory, which also ` +
        `hides ${ORBITMAP_DIR}/${CONFIG_FILENAME}. Replace that blanket entry with the scoped ` +
        `ones ("${ORBITMAP_DIR}/${'docs'}/", "${ORBITMAP_DIR}/${LINK_FILE}") so this file can ` +
        'be committed.',
    );
  }

  await runSkillInstall(skills, presence, cwd);

  // No agent on this machine → no Next block; the notice above already said what to do.
  if (isPresent(presence.claude) || isPresent(presence.codex) || isPresent(presence.cursor)) {
    console.log('');
    printNextSteps(cwd, presence);
  }

  if (filesWorkspace && !noArea) {
    console.log('');
    console.log(`Your local files are unchanged in ${filesWorkspace.dir}. Now ${FILES_TO_CLOUD_HELP}.`);
  }

  // A scripted run had nothing to confirm, but it still wrote to the home directory. It is
  // told what it did, in the same shape an interactive run was asked about.
  if (nonInteractive) {
    printWriteManifest(
      reportedManifest({
        plan: manifest,
        created: created.placements,
        skipped: created.skipped,
        areaPaths: written.areaCount,
      }),
      'summary',
    );
  }
}

/**
 * The name in `credentials.json` this key is saved under: the agent's slug, unless that name holds
 * the key of ANOTHER agent (two accounts can each have a "claude"). Replacing that key would cut
 * off the projects that use it, so this key gets the next free name. The same agent's previous key,
 * and a key the server refuses, are replaced. When the server cannot tell, nothing is replaced.
 *
 * Only the hosted server is asked: a saved key does not say which server it is for, so another
 * host could refuse a live key.
 */
async function chooseProfileName(
  slug: string,
  apiKey: string,
  agentId: string | undefined,
  apiUrl: string,
): Promise<{ name: string; note?: string }> {
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? slug : `${slug}-${n}`;
    const saved = (await loadAgentProfile(name))?.api_key;
    if (saved && saved !== apiKey) {
      const owner = apiUrl.replace(/\/+$/, '') === DEFAULT_API_URL ? await savedKeyOwner(saved, apiUrl) : undefined;
      if (owner !== 'refused' && (owner === undefined || owner !== agentId)) continue;
      return { name, note: `Replaced the previous key of profile "${name}".` };
    }
    if (n === 1) return { name };
    return {
      name,
      note:
        `Profile "${slug}" holds a different key, not known to be this agent's, and was left as it is. ` +
        `The project config now names "${name}", which exists on this computer only: before you commit it, ` +
        'agree on one profile name, or let the others set ORBITMAP_AGENT to a profile they have.',
    };
  }
}

/** The id of the agent a saved key belongs to, `'refused'` for a dead key, `undefined` when unknown. */
async function savedKeyOwner(apiKey: string, apiUrl: string): Promise<string | undefined> {
  try {
    const me = await new OrbitMapClient(apiKey, undefined, apiUrl).getMe({ timeoutMs: ME_TIMEOUT_MS });
    return parseMe(me)?.agent.id || undefined;
  } catch (error) {
    return error instanceof OrbitMapAPIError && error.status === 401 ? 'refused' : undefined;
  }
}

/**
 * The agent behind the key, for the credentials profile name.
 *
 * `default` is the fallback rather than an error: `resolveAuth` looks up exactly that profile
 * name when a config names no agent, so a setup that could not learn the real slug still
 * authenticates. Slugifying the display name is the intermediate fallback and a lossy one —
 * two agents named "My Bot" and "my-bot" would share one credential entry — so the
 * server-assigned slug wins whenever it is there.
 */
async function resolveAgentIdentity(
  client: OrbitMapClient,
  areaId?: string,
): Promise<{ name: string; slug: string }> {
  try {
    const response = (await client.getContext(areaId)) as ContextResponse;
    const name = response.data.agent.name;
    return { name, slug: response.data.agent.slug || slugify(name) };
  } catch {
    return { name: 'this agent', slug: 'default' };
  }
}

/** What a new workspace is called unless the user says otherwise: this folder's name. */
/**
 * Why a run ended with no area for its folder — the second sentence of the
 * `No area was created for <dir>.` line, without its final period.
 */
function noAreaReason(params: {
  skipped: Array<{ target: AreaToCreate; reason: string }>;
  group?: WorkspaceGroup;
  /** `--area`, when it named an area the workspace does not have. */
  area?: string;
}): string {
  const { skipped, group } = params;
  if (skipped.length > 0) {
    const list = skipped.map((entry) => `${entry.target.name} (${reasonPhrase(entry.reason)})`);
    return `Skipped ${list.join(', ')}`;
  }
  if (!group) {
    return 'This key sees no areas yet, and nothing here looks like a repository to create one from';
  }
  if (params.area) return `Workspace ${group.name} has no area "${params.area}"`;
  if (group.areas.length === 0) {
    return `Workspace ${group.name} has no areas yet, and nothing here looks like a repository to create one from`;
  }
  return `No directory here matches an area of workspace ${group.name}`;
}

function defaultWorkspaceName(cwd: string): string {
  return basename(resolve(cwd)) || 'workspace';
}

/** Decide what this directory is and which directory holds which area. */
async function planCloudLayout(params: {
  cwd: string;
  group?: WorkspaceGroup;
  options: InitOptions;
  interactive: boolean;
  existing?: { root: string; workspace: string };
}): Promise<{
  root: string;
  role: DirectoryRole;
  placements: AreaPlacement[];
  createFor: CreationScope;
}> {
  const { cwd, group, options, interactive, existing } = params;
  const areas = group?.areas ?? [];

  if (areas.length === 0) {
    // A brand-new account: `GET /areas` came back empty, so there is nothing to match, nothing
    // to ask about and no workspace reference anywhere yet (the workspace only appears nested
    // inside area rows). The role stays `other` — it decides nothing here — but the creation
    // step still has to know whether this directory *is* the project or the umbrella above
    // several, which is the one `.git` signal that survives with no areas to weigh.
    return {
      root: cwd,
      role: 'other',
      placements: [],
      createFor: creationScopeFor(cwd),
    };
  }

  // The workspace root this directory already belongs to wins over `cwd` as the place the
  // `areas` map lives: two maps for one workspace in one tree would each know half the areas.
  const inheritedRoot =
    existing && group && workspaceMatches(group, existing.workspace) && isWithin(existing.root, cwd)
      ? existing.root
      : undefined;

  const suggestedArea = detectAreaForDirectory(cwd, areas);
  const suggestedChildren = detectAreaDirectories(cwd, areas).matched;
  const defaultRole: DirectoryRole = pickDefaultRole({
    areas,
    options,
    hasInheritedRoot: !!inheritedRoot && inheritedRoot !== cwd,
    matchedHere: !!suggestedArea,
    matchedChildren: suggestedChildren.length,
    cwd,
  });

  const role = interactive
    ? await askDirectoryRole(defaultRole, suggestedArea?.area.slug, suggestedChildren.length)
    : defaultRole;

  // "Neither — just record the workspace connection here" is an explicit no: creating an area
  // for a directory the user has just declined to map would be the opposite of the answer.
  if (role === 'other') return { root: inheritedRoot ?? cwd, role, placements: [], createFor: 'none' };

  if (role === 'area') {
    const area = await chooseAreaForDirectory(areas, options, interactive, suggestedArea);
    if (!area) {
      return {
        root: inheritedRoot ?? cwd,
        role: 'other',
        placements: [],
        // This directory is an area with no area — exactly what the creation step is for.
        // Unless `--area` named one: that reference is to something this workspace does not
        // have, and creating `basename(cwd)` under a different name instead would be a
        // silent substitution.
        createFor: options.area ? 'none' : 'cwd',
      };
    }
    return {
      root: inheritedRoot ?? cwd,
      role,
      placements: [{ area: area.area, dir: cwd, how: area.how }],
      createFor: 'none',
    };
  }

  const root = cwd;
  const { matched, unmatched } = detectAreaDirectories(root, areas);
  const placements: AreaPlacement[] = matched.map((hit) => ({
    area: hit.area,
    dir: hit.dir,
    how: hit.how,
  }));

  if (interactive && unmatched.length > 0) {
    console.log('');
    console.log('These areas have no obvious directory here — give a path or press Enter to skip:');
    for (const area of unmatched) {
      const answer = (await prompt(`  ${area.slug} (Enter = skip)`)).trim();
      if (!answer || answer.toLowerCase() === 'skip') continue;
      const dir = resolve(root, answer);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        console.log(`  ${dir} is not a directory — skipped.`);
        continue;
      }
      placements.push({ area, dir, how: 'manual' });
    }
  } else if (unmatched.length > 0) {
    console.log('');
    console.log(
      `Not mapped to a directory: ${unmatched.map((area) => area.slug).join(', ')}. ` +
        'Run `orbitmap init` inside each one to add it.',
    );
  }

  // A parent with any subdirectory mapped (matched or answered) is an umbrella by proof —
  // creating an area for `cwd` would wrap one around the areas just placed inside it. With
  // nothing mapped, the role is only the default the area-count fallback produced (or a bare
  // answer), and the folder's own shape decides: a non-git folder with no checkout below it
  // is one project, not a parent of its `app/` and `public/`.
  return {
    root,
    role,
    placements,
    createFor: placements.length > 0 ? 'children' : creationScopeFor(cwd),
  };
}

/**
 * Whether the creation step treats `cwd` as one project or as the umbrella above several.
 *
 * An umbrella needs proof: at least one immediate candidate child that is a git checkout.
 * A git checkout itself is always the project (its subdirectories are its source tree), and
 * so is a folder with no checkout directly below it — git or not. Splitting a plain Next.js
 * folder into areas named `app` and `public` is the failure this rule exists to stop.
 *
 * The one exception is a non-git folder with nothing visible in it at all: that is the
 * onboarding "empty folder", which gets the server's demo and no area named
 * after a directory that holds no project yet.
 */
function creationScopeFor(cwd: string): CreationScope {
  if (isGitCheckout(cwd)) return 'cwd';
  // The home directory is never a project, git or not: a non-git `init` there must not turn
  // the user's whole home into an area named after them.
  if (resolve(cwd) === resolve(os.homedir())) return 'none';
  if (listCandidateDirectories(cwd).some(isGitCheckout)) return 'children';
  return hasVisibleEntries(cwd) ? 'cwd' : 'none';
}

/** Whether `dir` holds anything but dot-entries (`.orbitmap/`, `.DS_Store`, …). */
function hasVisibleEntries(dir: string): boolean {
  try {
    return readdirSync(resolve(dir)).some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}

// ── Creating the areas for the repositories on this machine ─────────────────
//
// A cloud `init` that only *read* areas would end the run for a key that sees none with
// "this key is valid but sees no areas yet" — a dead end for an account whose onboarding
// created no area. So the run produces them: every
// directory that matched no area becomes one, carrying the repository URL that is the only
// matching signal surviving a renamed checkout.
//
// Placed between `planCloudLayout` and `writeCloudLayout` so the new areas land in the same
// run's `areas` map and get their directory markers — one `init`, not two.

/** One directory with no area, as the creation step lists, creates and reports it. */
interface AreaToCreate {
  /** Absolute directory. */
  dir: string;
  /** `basename(dir)` — what the created area is named after. */
  name: string;
  /** The `origin` remote, when the directory is a checkout that has one. */
  gitUrl?: string;
  /**
   * Whether the directory is a git checkout at all. Among an umbrella's children the
   * scripted path creates only these: with no TTY to ask and no area-delete on the Agent API, a wrong creation cannot be undone
   * from the terminal, so an unattended run acts only where it has proof.
   */
  isRepository: boolean;
}

function describeDirectory(dir: string): AreaToCreate {
  const absolute = resolve(dir);
  const gitUrl = readGitRemoteUrl(absolute);
  return {
    dir: absolute,
    name: basename(absolute),
    ...(gitUrl ? { gitUrl } : {}),
    isRepository: isGitCheckout(absolute),
  };
}

/** Which directories this run may create an area for — `[]` whenever the answer is "none". */
function collectCreationTargets(params: {
  cwd: string;
  root: string;
  scope: CreationScope;
  areas: AreaEntry[];
  placements: AreaPlacement[];
}): AreaToCreate[] {
  const { cwd, root, scope, areas, placements } = params;
  if (scope === 'none') return [];

  const dirs =
    scope === 'children'
      ? detectUnmatchedDirectories(root, areas).map((entry) => entry.dir)
      : [resolve(cwd)];

  // Matched against **every** visible area, not just the chosen workspace's: a directory that
  // is another workspace's area is still not a directory this one is missing, and area slugs
  // are unique per account anyway — creating it would only earn a 409.
  const claimed = new Set(placements.map((placement) => resolve(placement.dir)));
  return dirs
    .filter((dir) => !claimed.has(resolve(dir)))
    .filter((dir) => !areas.some((entry) => matchDirectoryToArea(dir, entry)))
    .map(describeDirectory);
}

/** The `<name>  <remote>` column both the manifest and the report print. */
function creationLine(target: AreaToCreate, indent = '  '): string {
  return `${indent}${target.name.padEnd(16)} ${target.gitUrl ?? '(no git remote — matched by directory name)'}`;
}

/**
 * What the create response says the area is.
 *
 * `git_url` is taken from what was *sent*, never read back: the local adapter's create
 * envelope does not echo it even though its read paths do, so reading it back would blank the
 * one field this whole step exists to record.
 */
function createdAreaEntry(response: unknown, target: AreaToCreate): AreaEntry {
  const data = (response as { data?: unknown } | undefined)?.data;
  const row = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  return {
    id: typeof row['id'] === 'string' ? row['id'] : '',
    name: typeof row['name'] === 'string' ? row['name'] : target.name,
    slug: typeof row['slug'] === 'string' ? row['slug'] : slugify(target.name),
    git_url: target.gitUrl ?? null,
  };
}

/** Which directories become areas, decided before anything is written or asked. */
interface AreaCreationPlan {
  /**
   * The ones this run will actually create: all of them when a human is watching (they see
   * the list in the manifest and answer for it), and when scripted either `cwd` itself
   * (already decided to be the project) or, under an umbrella, only the children that are
   * git checkouts — with no TTY to ask and no area-delete on the Agent API, a wrong creation
   * cannot be undone from the terminal, so an unattended run acts only where it has proof.
   */
  chosen: AreaToCreate[];
  /** Targets dropped before anything was attempted, with the reason to report. */
  skipped: Array<{ target: AreaToCreate; reason: string }>;
}

/**
 * Plan the area creation. **No network, no prompt, no write.**
 *
 * Split out of {@link executeAreaCreation} for the write manifest: the areas
 * about to be created are a block of that manifest and are covered by its single question,
 * so the list has to be known before the question is asked — there is no separate
 * "Create them? [Y/n]" prompt.
 */
function planAreaCreation(params: {
  cwd: string;
  root: string;
  scope: CreationScope;
  areas: AreaEntry[];
  placements: AreaPlacement[];
  interactive: boolean;
}): AreaCreationPlan {
  const targets = collectCreationTargets(params);
  if (params.interactive) return { chosen: targets, skipped: [] };
  // `cwd` is only ever the target when `creationScopeFor` (or the user's own "this is one
  // area" answer) already decided it is the project — that decision is the proof, git or
  // not. The "not a git repository" skip is for an umbrella's children, where a plain
  // `docs/` beside the checkouts is not evidence of anything.
  if (params.scope === 'cwd') return { chosen: targets, skipped: [] };

  return {
    chosen: targets.filter((target) => target.isRepository),
    skipped: targets
      .filter((target) => !target.isRepository)
      .map((target) => ({ target, reason: 'not a git repository' })),
  };
}

/**
 * Create the planned areas and hand back their placements — plus the workspace, when
 * creating is what finally revealed it. The first thing in the run that touches the server.
 */
async function executeAreaCreation(params: {
  client: OrbitMapClient;
  plan: AreaCreationPlan;
  group?: WorkspaceGroup;
}): Promise<{
  placements: AreaPlacement[];
  group?: WorkspaceGroup;
  /** Every directory that did not become an area, with why — the planned and the refused. */
  skipped: Array<{ target: AreaToCreate; reason: string }>;
}> {
  const chosen = params.plan.chosen;
  const skipped = [...params.plan.skipped];
  if (chosen.length === 0 && skipped.length === 0) return { placements: [], skipped };

  const workspaceRef = params.group?.ref || undefined;
  const created: Array<{ target: AreaToCreate; area: AreaEntry }> = [];

  for (const target of chosen) {
    try {
      const response = await params.client.createArea({
        name: target.name,
        // The slug is sent rather than left to the server: the server's slug function and the CLI's
        // `slugify()` disagree on names like `app.v2` (`appv2` against `app-v2`), and the
        // CLI's spelling is the one `matchDirectoryToArea`'s third signal compares against on
        // the next run. The server still slugifies what it is given, which is a
        // no-op on an already-slugified string.
        slug: slugify(target.name),
        ...(target.gitUrl ? { git_url: target.gitUrl } : {}),
        // Omitted on a zero-area account: an empty `/areas` names no workspace anywhere, and
        // the server then falls back to the account's default workspace — the only one a
        // brand-new account has.
        ...(workspaceRef ? { workspace_id: workspaceRef } : {}),
      });
      created.push({ target, area: createdAreaEntry(response, target) });
    } catch (error) {
      // One directory's refusal — a 409 `SLUG_ALREADY_EXISTS` above all — must not cost the
      // others theirs. Report it and carry on.
      skipped.push({ target, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  let group = params.group;
  if (!group && created.length > 0) {
    // A workspace reference only ever arrives nested inside an area row, so an account that
    // had no areas has said nothing about its workspace yet. Now that it has areas, ask again
    // — before `writeCloudLayout` records the workspace.
    try {
      const refreshed = parseAreaEntries(await params.client.getAreas());
      const groups = groupAreasByWorkspace(refreshed);
      group =
        groups.find((candidate) =>
          candidate.areas.some((entry) => created.some((hit) => hit.area.slug === entry.slug)),
        ) ?? groups[0];
      for (const hit of created) {
        const fresh = refreshed.find((entry) => entry.slug === hit.area.slug);
        if (fresh) hit.area = fresh;
      }
    } catch {
      // The areas exist either way; only the workspace reference is still unknown, and every
      // later command resolves that from the area directory it runs in.
    }
  }

  if (created.length > 0) {
    console.log('');
    console.log('Created:');
    for (const hit of created) console.log(creationLine(hit.target));
  }
  if (skipped.length > 0) {
    console.log('');
    console.log('Skipped:');
    for (const entry of skipped) {
      console.log(`  ${entry.target.name.padEnd(16)} ${entry.reason}`);
    }
  }

  return {
    placements: created.map((hit) => ({ area: hit.area, dir: hit.target.dir, how: 'created' })),
    ...(group ? { group } : {}),
    skipped,
  };
}

/** The area slug of the fallback demo the server seeds for an empty workspace. */
const DOCTOR_BOOKING_DEMO_SLUG = 'doctor-booking-demo';

/**
 * The intro `init` prints after the server seeded the fallback demo. Mirrors the web
 * onboarding's demo copy; counts and slug stay live.
 */
export function buildDemoSummary(params: {
  areaSlug: string;
  missionCount: number;
  intentCount: number;
  documentCount: number;
}): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const missions =
    params.missionCount === 1 ? 'a mission' : plural(params.missionCount, 'mission');
  const created =
    `${missions} with ${plural(params.intentCount, 'intent')}` +
    (params.documentCount > 0 ? ` and ${plural(params.documentCount, 'document')}` : '');
  const lines = [
    'Demo ready: a playground to show how building with OrbitMap works.',
    `  We created ${created} in area "${params.areaSlug}".`,
  ];
  // The scan response carries no description of the demo, so the named app is only claimed
  // for the one demo the server is known to seed.
  if (params.areaSlug === DOCTOR_BOOKING_DEMO_SLUG) {
    lines.push('  Your agent will build a tiny doctor-booking app on Node alone.');
  }
  return lines.join('\n');
}

/**
 * Report the onboarding scan verdict for the folder `init` just connected, and read back
 * what the server did with it. The verdict is computed offline over exactly the
 * directories `init` walked (`buildScan`, the same function `orbitmap scan` runs) — only
 * that string crosses the wire, never the scan's content: the repository's text stays on
 * this machine.
 *
 * A `seeded: true` response means an otherwise-empty workspace just got the fallback demo:
 * its `area` row (shaped exactly like a `GET /areas` entry, nested `workspace` included) is
 * the only place a zero-area account has said anything about its workspace, so it is parsed
 * the same way {@link parseAreaEntries} reads that endpoint — no second `getAreas()`
 * round-trip needed, unlike the post-`createArea` refresh above, because this response
 * already carries the row. No directory is ever mapped to the demo area here: the folder
 * does not exist yet, and the agent creates and maps it later with `orbitmap map-area`.
 *
 * A failed call is reported and does not fail `init`, the same treatment
 * {@link executeAreaCreation} gives a refused area.
 */
async function executeOnboardingScan(params: {
  client: OrbitMapClient;
  root: string;
  group?: WorkspaceGroup;
}): Promise<{ group?: WorkspaceGroup; summaryLine?: string }> {
  const { verdict } = buildScan(params.root);

  let response: unknown;
  try {
    response = await params.client.reportOnboardingScan({
      verdict,
      ...(params.group?.ref ? { workspace_id: params.group.ref } : {}),
    });
  } catch (error) {
    console.log('');
    console.log(
      `Note: could not report the onboarding scan (${error instanceof Error ? error.message : String(error)}).`,
    );
    return {};
  }

  const data = (response as { data?: unknown } | undefined)?.data;
  const row = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (row['seeded'] !== true) return {};

  // Only a `seeded: true` response carries the demo's rows — read exactly what the server
  // made, never guessed.
  const areas = parseAreaEntries({ data: [row['area']] });
  const area = areas[0];
  if (!area) return {};

  const missionCount = typeof row['mission'] === 'object' && row['mission'] !== null ? 1 : 0;
  const intentCount = Array.isArray(row['intents']) ? row['intents'].length : 0;
  const documentCount = Array.isArray(row['documents']) ? row['documents'].length : 0;

  let group = params.group;
  if (!group) {
    group = groupAreasByWorkspace(areas)[0];
  }

  const summaryLine = buildDemoSummary({
    areaSlug: area.slug,
    missionCount,
    intentCount,
    documentCount,
  });

  return { ...(group ? { group } : {}), summaryLine };
}

/**
 * The git checkout `dir` belongs to: `dir` itself or the nearest ancestor holding `.git` (either
 * form — see {@link isGitCheckout}). The walk never inspects, and stops at, the home directory
 * and the filesystem root: a dotfiles repository in `$HOME` (or a `/.git`) is not the project
 * every folder under it belongs to. `undefined` when no checkout is found before either.
 */
export function findEnclosingCheckout(dir: string, home: string = os.homedir()): string | undefined {
  const stop = resolve(home);
  let current = resolve(dir);
  for (;;) {
    if (current === stop || dirname(current) === current) return undefined;
    if (isGitCheckout(current)) return current;
    current = dirname(current);
  }
}

/**
 * The directory cloud `init` sets up, starting from `startDir`.
 *
 * `init` in a subfolder of a repository (`repo/src`) would otherwise plan an area named after
 * that subfolder, because the `.git` checks look only at the directory itself. The
 * repository is the project, so the run is offered (interactively) or switched to
 * (scripted) the checkout root instead.
 *
 * Unchanged whenever `startDir` is already the checkout root, is in no checkout, or already
 * belongs to a workspace: an existing workspace root at or above `startDir` keeps winning —
 * that is the incremental case (`init` in a monorepo package to add it as an area), and
 * `planCloudLayout`'s `inheritedRoot` handles it.
 */
async function resolveProjectDirectory(startDir: string, interactive: boolean): Promise<string> {
  if (findExistingWorkspaceRoot(startDir)) return startDir;
  const checkout = findEnclosingCheckout(startDir);
  if (!checkout || checkout === resolve(startDir)) return startDir;

  if (!interactive) {
    console.log(`Connecting the repository ${checkout} (this folder is inside it).`);
    return checkout;
  }
  const answer = (
    await prompt(`This folder is inside the repository ${checkout}. Connect the repository instead? [Y/n]`)
  ).toLowerCase();
  if (answer === 'n' || answer === 'no') return startDir;
  return checkout;
}

/**
 * What the directory question defaults to — and, when nothing is asked, what actually happens.
 *
 * Evidence first (an explicit `--area`, then a directory that looks like an area, then
 * subdirectories that do), and only then the shape of the workspace itself. A scripted run
 * therefore never guesses: it maps what it can prove and leaves the rest for a later `init`.
 *
 * Two more rungs sit just above the areas-count coin flip, in order: `cwd` itself being a git
 * checkout leans `area`; failing that, two or more of its immediate candidate children being
 * checkouts leans `parent`. Both read cheaper and survive better than the area-count fallback
 * they sit above, but every rung ahead of them — an explicit `--area`, an inherited workspace
 * root, a real area match here or in a child — is still stronger evidence and wins first.
 */
export function pickDefaultRole(params: {
  areas: AreaEntry[];
  options: InitOptions;
  hasInheritedRoot: boolean;
  matchedHere: boolean;
  matchedChildren: number;
  cwd: string;
}): DirectoryRole {
  if (params.options.area) return 'area';
  if (params.hasInheritedRoot) return 'area';
  if (params.matchedHere) return 'area';
  if (params.matchedChildren > 0) return 'parent';
  if (isGitCheckout(params.cwd)) return 'area';
  if (listCandidateDirectories(params.cwd).filter(isGitCheckout).length >= 2) return 'parent';
  return params.areas.length === 1 ? 'area' : 'parent';
}

async function askDirectoryRole(
  fallback: DirectoryRole,
  suggestedArea: string | undefined,
  matchedChildren: number,
): Promise<DirectoryRole> {
  const order: DirectoryRole[] = ['parent', 'area', 'other'];
  const defaultIndex = order.indexOf(fallback) + 1;

  console.log('');
  console.log('  What is this directory?');
  console.log('');
  console.log('  [1] A parent directory — the areas live in subdirectories here');
  if (matchedChildren > 0) console.log(`      (${matchedChildren} matching subdirectories found)`);
  console.log('  [2] One area\'s own directory');
  if (suggestedArea) console.log(`      (looks like "${suggestedArea}")`);
  console.log('  [3] Neither — just record the workspace connection here');
  console.log('');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(`  Choice [1-3, Enter = ${defaultIndex}]`)).trim();
    if (answer === '') return fallback;
    const num = Number.parseInt(answer, 10);
    if (num >= 1 && num <= order.length) return order[num - 1]!;
    console.log('  Please enter 1, 2 or 3.');
  }
  return fallback;
}

/** Which area this very directory is. */
async function chooseAreaForDirectory(
  areas: AreaEntry[],
  options: InitOptions,
  interactive: boolean,
  suggested: { area: AreaEntry; how: string } | undefined,
): Promise<{ area: AreaEntry; how: string } | undefined> {
  if (options.area) {
    const wanted = options.area.trim().toLowerCase();
    const hit = areas.find(
      (area) =>
        area.slug.toLowerCase() === wanted ||
        area.id.toLowerCase() === wanted ||
        area.name.toLowerCase() === wanted,
    );
    if (hit) return { area: hit, how: 'flag' };
    console.log(
      `Note: no area "${options.area}" in this workspace (${areas.map((a) => a.slug).join(', ')}).`,
    );
    return undefined;
  }

  if (suggested) return suggested;
  if (!interactive) return areas.length === 1 ? { area: areas[0]!, how: 'only area' } : undefined;

  console.log('');
  console.log('  Which area is this directory?');
  console.log('');
  areas.forEach((area, index) => {
    console.log(`  [${index + 1}] ${area.name} (${area.slug})`);
  });
  console.log('  [0] None of them');
  console.log('');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(`  Choice [0-${areas.length}, Enter = 1]`)).trim();
    if (answer === '') return { area: areas[0]!, how: 'answer' };
    if (answer === '0') return undefined;
    const num = Number.parseInt(answer, 10);
    if (num >= 1 && num <= areas.length) return { area: areas[num - 1]!, how: 'answer' };
    console.log(`  Please enter a number between 0 and ${areas.length}.`);
  }
  return undefined;
}

interface WrittenLayout {
  /** Path of the workspace config, relative to `cwd` where that reads better. */
  configLabel?: string;
  markerLabels: string[];
  linkLabel?: string;
  ignored: string[];
  gitignoreShadowed: boolean;
  /**
   * How many areas this workspace root knows after the write — the in-tree `areas` map plus
   * the out-of-tree ones in `link.json`. Zero is the "no area for this folder" outcome.
   */
  areaCount: number;
  /** Set when the folder moved to another workspace: the one its config named before. */
  replacedWorkspace?: string;
  /** Sub-directory markers whose `area` belonged to that previous workspace, now cleared. */
  clearedMarkerLabels: string[];
}

/**
 * Whether `previous` (the config already on disk) binds a **different** workspace than the
 * one this run connects (`next`).
 *
 * Ids are compared when both sides have one — the id is the binding, the slug only a label
 * that a rename regenerates. A legacy slug-only config (0.13.0 and earlier) falls back to
 * comparing every reference either side carries. When either side names no workspace at all
 * nothing is proven, and the answer is "same" — the merge then keeps the existing map.
 */
export function bindsOtherWorkspace(
  previous: OrbitMapConfig | undefined,
  next: { id?: string; label?: string },
): boolean {
  const norm = (value: string | undefined): string | undefined =>
    value && value.trim() ? value.trim().toLowerCase() : undefined;
  const prevId = norm(previous?.workspace_id);
  const prevLabel = norm(previous?.workspace);
  const nextId = norm(next.id);
  const nextLabel = norm(next.label);

  if (!(prevId || prevLabel) || !(nextId || nextLabel)) return false;
  if (prevId && nextId) return prevId !== nextId;

  const prevRefs = [prevId, prevLabel].filter((ref): ref is string => !!ref);
  const nextRefs = [nextId, nextLabel].filter((ref): ref is string => !!ref);
  return !prevRefs.some((ref) => nextRefs.includes(ref));
}

/**
 * Write every file the cloud setup owns, **merging** into whatever is already there.
 *
 * Re-running `init` must be a no-op-shaped merge, not a reset: the `areas` map keeps the
 * entries this run did not touch (that is what makes "run it again in the next area's
 * directory" work at all), `link.json` keeps the out-of-tree areas of other runs, and
 * `saveProjectConfig` preserves keys this version knows nothing about.
 *
 * **Except across workspaces**: when the folder's config binds a different
 * workspace than this run connects, every area the old map names lives in that other
 * workspace. Merging them under the new `workspace_id` would point the folder at areas the new
 * workspace does not have, so the map — and `link.json`'s out-of-tree areas, and the
 * sub-directory markers the old map wrote — is rebuilt from this run's placements alone.
 */
async function writeCloudLayout(params: {
  root: string;
  cwd: string;
  /** Workspace **uuid** (`WorkspaceGroup.ref`) — the binding, written as `workspace_id`. */
  workspace?: string;
  /** Workspace slug, written as the `workspace` label beside it. */
  workspaceLabel?: string;
  agentSlug: string;
  placements: AreaPlacement[];
  global: boolean;
}): Promise<WrittenLayout> {
  const { root, cwd, workspace, workspaceLabel, agentSlug, placements } = params;

  /**
   * The workspace half of every config this function writes.
   *
   * `workspace_id` is what travels as `X-Orbitmap-Workspace`; `workspace` is a label for
   * whoever opens the committed file and is never read while the id is there. It never binds
   * by slug: renaming a workspace regenerates its slug, so a folder connected before the
   * rename would send a ref that no longer resolves. The id cannot go stale
   * — and cannot be healed either if it is wrong, so it is only ever written straight from
   * the `GET /areas` answer this run just read.
   */
  const workspaceFields = {
    ...(workspace ? { workspace_id: workspace } : {}),
    ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
  };

  const previous = readProjectConfigFile(join(root, ORBITMAP_DIR, CONFIG_FILENAME));
  const switched = bindsOtherWorkspace(previous, { id: workspace, label: workspaceLabel });
  const areasMap: Record<string, string> = switched ? {} : { ...(previous?.areas ?? {}) };
  const outOfTree: Record<string, string> = {};
  const inTree: AreaPlacement[] = [];

  for (const placement of placements) {
    const key = normalizeAreaPathKey(relative(root, placement.dir) || '.');
    if (key === undefined) {
      // Outside the tree (or on another drive): machine-specific, so it belongs in the
      // gitignored link.json, never in the committable config (see `OrbitMapConfig.areas`).
      outOfTree[placement.area.slug] = placement.dir;
      continue;
    }
    areasMap[key] = placement.area.slug;
    inTree.push(placement);
  }

  // Never `area`: schema v2 pins directories, not one global default (see the header comment).
  const patch: OrbitMapConfig = {
    mode: 'cloud',
    agent: agentSlug,
    ...workspaceFields,
    ...(Object.keys(areasMap).length > 0 ? { areas: areasMap } : {}),
  };

  // A patch without `areas` would leave the old map in place (the write is a merge), so a
  // switch that rebuilt it empty has to remove the key outright.
  const drop: Array<keyof OrbitMapConfig> = switched ? ['areas'] : [];
  let configLabel: string;
  if (params.global) {
    configLabel = await saveGlobalConfig(patch, { drop });
  } else {
    const file = await saveProjectConfig(patch, root, { drop });
    configLabel = relative(cwd, file) || file;
  }

  // The old map's sub-directory markers (`{"area": "<old slug>"}`) sit nearer to their
  // directory than the root map and win on the area ladder, so they would keep sending the
  // previous workspace's area from there. Cleared only where the marker still says exactly
  // what the old map said, and only where this run did not place an area of its own.
  const clearedMarkerLabels: string[] = [];
  if (switched) {
    for (const [key, slug] of Object.entries(previous?.areas ?? {})) {
      if (key === '.' || key in areasMap) continue;
      const dir = resolve(root, key);
      const marker = readProjectConfigFile(join(dir, ORBITMAP_DIR, CONFIG_FILENAME));
      if (marker?.area !== slug) continue;
      const file = await saveProjectConfig({}, dir, { drop: ['area'] });
      clearedMarkerLabels.push(`${relative(cwd, file) || file} (area ${slug})`);
    }
  }

  const markerLabels: string[] = [];
  for (const placement of inTree) {
    // The root itself needs no marker: its own `areas` map already carries `"."`.
    if (resolve(placement.dir) === resolve(root)) continue;
    const file = await saveProjectConfig({ area: placement.area.slug }, placement.dir);
    markerLabels.push(`${relative(cwd, file) || file} → area ${placement.area.slug}`);
  }

  let linkLabel: string | undefined;
  let linkAreaCount = Object.keys(readWorkspaceLinkFile(root).areas ?? {}).length;
  if (switched && linkAreaCount > 0 && Object.keys(outOfTree).length === 0) {
    // Nothing out of tree this run, but the previous workspace's out-of-tree areas are.
    await mergeWorkspaceLink(root, {}, cwd, { replace: true });
    linkAreaCount = 0;
  }
  if (Object.keys(outOfTree).length > 0) {
    linkLabel = await mergeWorkspaceLink(root, outOfTree, cwd, { replace: switched });
    linkAreaCount = Object.keys(readWorkspaceLinkFile(root).areas ?? {}).length;
    for (const [slug, dir] of Object.entries(outOfTree)) {
      // An out-of-tree directory cannot see the root config by walking up, so its marker
      // carries the workspace as well — it is the only OrbitMap file that directory has.
      // Those fields are the workspace's *identity* (what the API header needs), never a
      // claim to be its root; the root's *location* goes next to it in `link.json`, which
      // is where every machine-specific path lives.
      const file = await saveProjectConfig(
        { mode: 'cloud', area: slug, ...workspaceFields },
        dir,
      );
      markerLabels.push(`${file} → area ${slug}`);
      await writeWorkspaceBackPointer(dir, root);
    }
  }

  // Cloud mode: `.orbitmap/docs/` is a download cache and `link.json` is machine-local, so
  // both are ignored — scoped entries only, never a blanket `.orbitmap/` that would also hide
  // the committable config next to them (ADR 0002 §5).
  const ignored = params.global ? [] : ensureGitignore(undefined, root);

  const replacedWorkspace = switched ? previous?.workspace || previous?.workspace_id : undefined;
  return {
    configLabel,
    markerLabels,
    ...(linkLabel ? { linkLabel } : {}),
    ignored,
    gitignoreShadowed: !params.global && gitignoreShadowsProjectConfig(root),
    areaCount: Object.keys(areasMap).length + linkAreaCount,
    ...(replacedWorkspace ? { replacedWorkspace } : {}),
    clearedMarkerLabels,
  };
}

/**
 * Point an out-of-tree area directory back at the workspace root that owns it.
 *
 * The `areas` map in the root's `link.json` runs root → area; without the inverse a command
 * run *from* that area has no way to find the workspace at all (walking up leads to
 * unrelated directories), so it would fall back to caching documents locally — a second
 * copy of the same workspace's docs. Machine-specific
 * absolute path ⇒ `link.json`, never the committable config (ADR 0002).
 *
 * Merged, not overwritten: the directory may already carry a `link.json` of its own.
 */
async function writeWorkspaceBackPointer(areaDir: string, root: string): Promise<void> {
  // An area that *is* under the root reaches it by walking up; a pointer would be noise.
  if (isWithin(root, areaDir)) return;

  const dir = join(areaDir, ORBITMAP_DIR);
  const file = join(dir, LINK_FILE);

  let existing: WorkspaceLink = {};
  if (existsSync(file)) {
    try {
      existing = parseWorkspaceLink(JSON.parse(readFileSync(file, 'utf-8')) as unknown) ?? {};
    } catch {
      existing = {};
    }
  }

  await mkdir(dir, { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ ...existing, workspace: resolve(root) }, null, 2) + '\n',
    'utf-8',
  );
}

/** `<root>/.orbitmap/link.json` as parsed, or `{}` when it is missing or unreadable. */
function readWorkspaceLinkFile(root: string): WorkspaceLink {
  const file = join(root, ORBITMAP_DIR, LINK_FILE);
  if (!existsSync(file)) return {};
  try {
    return parseWorkspaceLink(JSON.parse(readFileSync(file, 'utf-8')) as unknown) ?? {};
  } catch {
    return {};
  }
}

/**
 * Merge `areas` (slug → absolute directory) into `<root>/.orbitmap/link.json` — or, with
 * `replace`, make them the whole out-of-tree map (a workspace switch). Every other
 * key of the file is kept either way.
 */
async function mergeWorkspaceLink(
  root: string,
  areas: Record<string, string>,
  cwd: string,
  options: { replace?: boolean } = {},
): Promise<string> {
  const dir = join(root, ORBITMAP_DIR);
  const file = join(dir, LINK_FILE);

  const existing = readWorkspaceLinkFile(root);
  const nextAreas = options.replace ? { ...areas } : { ...(existing.areas ?? {}), ...areas };
  const merged: WorkspaceLink = { ...existing };
  delete merged.areas;
  if (Object.keys(nextAreas).length > 0) merged.areas = nextAreas;

  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  return relative(cwd, file) || file;
}

/**
 * `orbitmap init` — the documented command pattern (try/catch → `printError`).
 *
 * The catch is not decorative: this command writes three files (`credentials.json`, a
 * config file, `.gitignore`), and any of those writes can fail for ordinary reasons — a
 * read-only `$HOME`, a `credentials.json` owned by another user, a full disk. Without it
 * the rejection escapes to Commander as an unhandled promise rejection and the user sees a
 * stack trace instead of an error message.
 */
export async function initCommand(options: InitOptions = {}): Promise<void> {
  try {
    // Stale-CLI guard: before key validation, so a refusal writes nothing.
    // A scripted init (`--key`/`--token`) is never asked — it stops with exit code 1.
    const proceed = await guardStaleSetup({
      command: 'init',
      interactive: canAskUser() && !(options.key || options.token),
      skip: options.skipUpdateCheck,
    });
    if (!proceed) return;
    await runInit(options);
  } catch (error) {
    if (error instanceof PromptStopped) {
      reportStopped();
    } else {
      printError(error, false);
      process.exitCode = 1;
    }
  } finally {
    closePrompts();
  }
}

async function runInit(options: InitOptions): Promise<void> {
  const apiKeyInput = options.key || options.token;

  // A folder a newer CLI set up on a storage this version does not know: refuse
  // before anything — the off/on prompt included — writes, on every path. The folder's own
  // config decides here even under `--workspace` or ORBITMAP_MODE, since init rewrites
  // `mode`; resolveMode() then refuses an unknown ORBITMAP_MODE value.
  assertKnownProjectMode();
  resolveMode();
  // A Postgres folder is never re-initialised: init would overwrite its committed `mode`.
  // `--postgres` is the explicit ask to set up the SAME database again (checked by the Postgres path).
  // So is a bare init at a terminal when the folder also holds local files: their work may still
  // have to move.
  const postgresChosen =
    choseServerByFlag(options) ||
    (folderMode() === 'postgres' &&
      !options.local &&
      !apiKeyInput &&
      !choseCloudByFlag(options) &&
      canAskUser() &&
      existingFilesWorkspace(process.cwd()) !== undefined);
  assertInitableProjectMode(process.cwd(), { postgres: postgresChosen });

  // A folder switched off with `orbitmap off`: ask before undoing that, and
  // write nothing unless the answer is yes. A scripted run cannot be asked, so it refuses.
  if (isFolderOff()) {
    if (apiKeyInput || options.local) throw new Error(OFF_REFUSAL);
    const answer = (await prompt('OrbitMap is off here. Turn it back on? [y/N]')).toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      console.log('OrbitMap stays off here. Nothing was written.');
      return;
    }
    const { dir } = turnOn(process.cwd());
    console.log(`OrbitMap is on again in ${dir}.`);
  }

  if (options.local && options.cloud) {
    throw new Error('Choose one: --local (files on this machine) or --cloud (an OrbitMap account).');
  }
  if (postgresChosen && (options.local || options.cloud || apiKeyInput)) {
    throw new Error('Choose one: --postgres (your own Postgres, a team), --local or --cloud / --key.');
  }

  // Scripted (or flag-chosen) team Postgres setup.
  if (postgresChosen) {
    await postgresInitStep(options, true);
    return;
  }

  // Scripted cloud setup.
  if (apiKeyInput) {
    await cloudInit(options, apiKeyInput);
    return;
  }

  // Scripted local setup.
  if (options.local) {
    await localInit(options, { interactive: false });
    return;
  }

  // Storage mode: a person at a terminal who named nothing is asked once; the answer routes to the
  // same paths the flags reach. A run that already chose the cloud (a cloud-only flag, or an
  // ORBITMAP_API_KEY in a scripted run's environment) is never asked. A run without a terminal
  // never guesses: it takes the storage this folder or this machine already uses when that is one
  // thing, and otherwise stops and names the flags. Piped stdin is never read as the mode answer,
  // and a script that pipes only a key (`printf '<key>\n' | orbitmap init`) must not end up with a
  // files workspace, so it passes `--cloud`.
  const interactive = canAskUser();
  if (choseCloudByFlag(options) || (!interactive && apiKeyInEnvironment())) {
    await cloudInit(options);
    return;
  }
  const known = await knownStorage();
  const choices = modeChoices(known);
  let mode: StorageMode | undefined;
  if (interactive) {
    mode = await askMode(choices);
    if (!mode) {
      throw new Error(`Please answer ${choices.map((c, i) => `${i + 1} (${c.label})`).join(' or ')}.`);
    }
  } else {
    if (known.folder === undefined && known.cloud === known.postgres) {
      throw new Error(
        'No terminal to ask where the data should live. Pass --local (files, open source, no account), ' +
          '--postgres (your own database, open source, no account) or --cloud (OrbitMap account).',
      );
    }
    mode = choices[0]!.mode;
    console.log(
      `No terminal to ask: setting up ${choices[0]!.label}, which ${known.folder ? 'this folder' : 'this computer'} ` +
        'already uses. Pass --local, --postgres or --cloud to choose.',
    );
  }
  if (mode === 'local') {
    await localInit(options, { interactive });
    return;
  }
  if (mode === 'postgres') {
    await postgresInitStep(options, interactive);
    return;
  }
  await cloudInit(options);
}

function postgresInitStep(options: InitOptions, interactive: boolean): Promise<void> {
  return postgresInit(options, {
    interactive: interactive && canAskUser(),
    ask: prompt,
    askSecret: promptSecret,
    installSkills: () => installSkillsStep(options),
  });
}

/**
 * Flags that only mean something in cloud setup — passing one is the answer to the mode
 * question already. `--area`, `--workspace` and `--workspace-name` are deliberately not
 * here: both modes read them.
 */
function choseCloudByFlag(options: InitOptions): boolean {
  return Boolean(
    options.cloud ||
      options.workspaceId ||
      options.newWorkspace ||
      options.allowNested ||
      options.advanced ||
      options.global,
  );
}

/** An agent key in the environment: what every cloud command would use. */
function apiKeyInEnvironment(): boolean {
  return Boolean(process.env['ORBITMAP_API_KEY']?.trim());
}

// ── Mode question ────────────────────────────────────────────────────────────

export type StorageMode = 'cloud' | 'local' | 'postgres';

interface ModeChoice {
  mode: StorageMode;
  label: string;
  title: string;
  lines: readonly string[];
}

/**
 * The answers to the storage question in their base order. {@link modeChoices} moves one of them to
 * the front; numbers are given when the list is printed, so nothing may refer to an option by number.
 */
const MODE_CHOICES: readonly ModeChoice[] = [
  {
    mode: 'local',
    label: 'local files',
    title: 'Local files (open source, no account)',
    lines: [
      'Data lives in a directory you choose, as plain Markdown files —',
      'commit them to git if you want. For one person.',
    ],
  },
  {
    mode: 'postgres',
    label: 'your own Postgres',
    title: 'Your own Postgres (open source, no account; for teams)',
    lines: [
      'Data lives in a PostgreSQL database you run (any 13+, Supabase and RDS',
      'included); every teammate connects with their own login.',
      'Needs a connection URL.',
    ],
  },
  {
    mode: 'cloud',
    label: 'the OrbitMap cloud',
    title: 'OrbitMap cloud (account)',
    lines: [
      'Data lives in your workspace at https://orbitmap.ai: the web app,',
      'team collaboration, people and agents working together.',
      'Needs an account.',
    ],
  },
];

/** What this machine and folder already say about where OrbitMap data lives. */
export interface KnownStorage {
  /** The folder's own mode: its config or its markers, never the machine-wide default. */
  folder?: StorageMode;
  /** A saved agent API key opens the cloud on this machine. */
  cloud?: boolean;
  /** A Postgres connection is saved on this machine. */
  postgres: boolean;
}

/**
 * The storage the person already uses goes first (and is what Enter takes): the folder's own mode,
 * else the cloud with only a cloud key saved, else Postgres with only a connection saved. Nothing
 * known, or both saved: local files, which need no account.
 */
export function modeChoices(known: KnownStorage): ModeChoice[] {
  const cloud = known.cloud === true;
  const byCredentials = cloud === known.postgres ? 'local' : cloud ? 'cloud' : 'postgres';
  const first = known.folder ?? byCredentials;
  const ordered = [
    ...MODE_CHOICES.filter((choice) => choice.mode === first),
    ...MODE_CHOICES.filter((choice) => choice.mode !== first),
  ];
  if (first === 'cloud' && cloud) {
    ordered[0] = { ...ordered[0]!, title: `${ordered[0]!.title}: uses your saved key` };
  }
  return ordered;
}

/**
 * Local reads only. Credentials are told apart by kind: the cloud key and the Postgres connections
 * share `credentials.json`, so that file existing proves nothing.
 */
async function knownStorage(): Promise<KnownStorage> {
  const folder = folderMode();
  let saved: [string[], string[]] = [[], []];
  try {
    saved = await Promise.all([listAgentProfiles(), listDatabaseCredentialKeys()]);
  } catch {
    // Only the order of the options depends on it; a path that needs the file reports it in full.
    console.log(`Note: ${credentialsReadFilePath()} cannot be read, so saved connections are not considered.`);
  }
  const [profiles, databases] = saved;
  // A machine-wide config that still holds a key from an older release is a saved key too. Read
  // without `loadConfig()`: its one-time migration writes.
  const globalConfig = readProjectConfigFile(globalConfigReadPath()) as { api_key?: unknown } | undefined;
  const keyInGlobalConfig = typeof globalConfig?.api_key === 'string' && globalConfig.api_key !== '';
  return {
    ...(folder ? { folder } : {}),
    cloud: profiles.length > 0 || keyInGlobalConfig,
    postgres: databases.length > 0,
  };
}

/** Asks where OrbitMap data lives. Enter (or an ended stdin) takes the first option. */
export async function askMode(choices: readonly ModeChoice[]): Promise<StorageMode | undefined> {
  console.log('');
  console.log('  OrbitMap — agentic project management.');
  console.log('');
  console.log('  How do you want to store your OrbitMap data?');
  console.log('');
  choices.forEach((choice, index) => {
    console.log(`  [${index + 1}] ${choice.title}`);
    for (const line of choice.lines) console.log(`      ${line}`);
  });
  console.log('');

  const keys = choices.map((_, index) => String(index + 1));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(`  Choice (${keys.join('/')})`, keys[0])).trim();
    const picked = choices[keys.indexOf(answer)];
    if (picked) return picked.mode;
    console.log(`  Please enter ${keys.join(' or ')}.`);
  }
  return undefined;
}

/** Where the API key was actually written — the real path, which
 *  `ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME` may have relocated. */
function credentialsPath(): string {
  return join(resolveOrbitMapHome().dir, CREDENTIALS_FILENAME);
}

// ── Path 2: local files ──────────────────────────────────────────────────────

const DEFAULT_WORKSPACE_DIR = `./${ORBITMAP_DIR}`;

// `{ interactive: true }` is the "local files" answer to the mode question; `--local`
// passes `{ interactive: false }` and never asks.
export async function localInit(
  options: InitOptions,
  { interactive }: { interactive: boolean },
): Promise<void> {
  const cwd = process.cwd();
  const cwdName = basename(cwd) || 'orbitmap';

  // `--global` names a *machine-wide* target file. Local mode writes only a **project**
  // config (step 2 below), on purpose: nothing here may change another project's mode.
  if (options.global) {
    console.log(
      'Note: --global has no effect in local mode — local setup writes a project-scoped ' +
        `${join('.', ORBITMAP_DIR, CONFIG_FILENAME)} and nothing machine-wide. This project ` +
        'is local because of its own files, and nothing here may change another project\'s mode.',
    );
  }

  let workspaceInput = options.workspace ?? '';
  let workspaceName = options.workspaceName ?? '';
  let areaName = options.area ?? '';

  // A folder that already belongs to a files workspace (its root, a subfolder, or linked to one
  // elsewhere) keeps it, its area and its directory map: a second, empty workspace here would hide
  // the existing tasks. Flags override only what they name.
  const existing = folderMode(cwd) === 'local' ? existingFilesWorkspace(cwd) : undefined;
  if (interactive) {
    if (existing && !workspaceInput) {
      console.log(`  This folder belongs to the files workspace at ${existing.dir}.`);
    }
    if (!workspaceInput) {
      workspaceInput = await prompt('  Where should the workspace live?', existing?.dir ?? `./${ORBITMAP_DIR}`);
    }
  } else if (existing && !workspaceInput) {
    workspaceInput = existing.dir;
  }
  const reused = existing && workspaceInput && resolve(cwd, workspaceInput) === existing.dir ? existing : undefined;
  if (reused) {
    areaName ||= reused.area ?? '';
    workspaceName ||= reused.name ?? '';
  }
  if (interactive) {
    if (!workspaceName) {
      workspaceName = await prompt('  Workspace name', cwdName);
    }
    if (!areaName) {
      areaName = await prompt('  First area (usually = this repository)', cwdName);
    }
  }

  const workspaceDir = resolve(cwd, workspaceInput || DEFAULT_WORKSPACE_DIR);
  const name = workspaceName || cwdName;
  const area = areaName || cwdName;
  const areaSlug = fileSafeSlug(slugify(area), 'area');

  // The in-project workspace is exactly `<cwd>/.orbitmap` — the marker the mode
  // auto-detect and the path ladder find on their own. Anything else counts as
  // "outside the project" and gets a `link.json` pointer, which is the marker in that case.
  const inProject = workspaceDir === join(cwd, ORBITMAP_DIR);

  // 1. Scaffold — idempotent.
  const store = new LocalStore(workspaceDir);
  const workspace = await store.scaffold({ name, area: { name: area, slug: areaSlug } });

  console.log('');
  console.log(`Workspace "${workspace.name}" ready at ${workspaceDir}`);
  // Keep the lock file and atomic-write temp files (`<file>.<pid>.<hex>.tmp`) out of git,
  // wherever the workspace lives — only the names we create, the workspace may be the project root.
  ensureGitignore(
    ['/.lock', '/.lock.*.tmp', '*.md.*.tmp', '*.yml.*.tmp'],
    workspaceDir,
  );
  const syncWarning = syncedFolderWarning(workspaceDir);
  if (syncWarning) console.log(`Warning: ${syncWarning}`);
  console.log(`First area: ${area} (${areaSlug})`);

  // 2. Project config — `<cwd>/.orbitmap/config.json`, committable, no secret.
  //
  //    The **global** config stays untouched, on purpose (ADR 0002): nothing here may change
  //    another project's mode or area. Filling the global `area` on a first run would make a
  //    local `init` in one repository silently the fallback area of every *other*, unrelated
  //    project on the machine.
  //
  //    What it writes is the project's own declaration and only that: `mode: "local"` (so the
  //    choice is explicit and committed rather than inferred from a marker file every time)
  //    plus the schema-v2 `areas` map saying that *this* directory is the first area. No
  //    `area` field and no `workspace`: local mode's workspace is a directory, not a slug.
  //    The same workspace set up again keeps the folder's other directory mappings.
  const keptAreas = reused ? readProjectConfigFile(join(cwd, ORBITMAP_DIR, CONFIG_FILENAME))?.areas : undefined;
  const localPatch: OrbitMapConfig = { mode: 'local', areas: { ...keptAreas, '.': areaSlug } };
  const localConfigFile = await saveProjectConfig(localPatch, cwd);
  console.log(`Wrote ${relative(cwd, localConfigFile) || localConfigFile} (mode: local).`);

  // 3. Project pointer / gitignore.
  if (inProject) {
    console.log('');
    console.log(`Note: ${join('.', ORBITMAP_DIR)} was NOT added to .gitignore — the workspace lives`);
    console.log('inside this project and its Markdown files are meant to be committed,');
    console.log('so your task history travels with the repository.');
  } else {
    const linkDir = join(cwd, ORBITMAP_DIR);
    const linkFile = join(linkDir, LINK_FILE);
    await mkdir(linkDir, { recursive: true });
    await writeFile(
      linkFile,
      JSON.stringify({ workspace: workspaceDir, area: areaSlug }, null, 2) + '\n',
      'utf-8',
    );
    const ignored = ensureGitignore(undefined, cwd);
    console.log(`Wrote ${relative(cwd, linkFile) || linkFile} pointing at the workspace.`);
    if (ignored.length > 0) {
      console.log(`Added ${ignored.join(' and ')} to .gitignore.`);
    }
  }

  // 4. Skills, then the summary.
  await installSkillsStep(options);

  console.log('');
  console.log('Done. OrbitMap is running in local mode.');
  console.log(`  Data lives in     ${workspaceDir} (plain Markdown files)`);
  console.log(`  Active area       ${areaSlug}`);
  console.log('  Switch areas      orbitmap areas   →   orbitmap <cmd> --area <slug>');
  console.log('                    (or set ORBITMAP_AREA, or `default_area` in workspace.yml)');
  console.log('  See your tasks    orbitmap tasks');
  console.log('  Start working     orbitmap start');
  console.log('');
  console.log('This choice applies to THIS project directory only — it is detected from');
  console.log(`${join('.', ORBITMAP_DIR)} here. Other projects keep working in whatever mode they`);
  console.log('already use (cloud projects stay on their cloud configuration).');
}

// ── Step 3 (both modes): install the agent skills ────────────────────────────

/**
 * Install the OrbitMap agent skills as part of `init` — not as an optional extra.
 *
 * The CLI on its own does not explain itself: the workflow (context resolution, the
 * command set, the golden rules) lives in the skills. An `init` that finishes without them leaves the agent knowing
 * that OrbitMap exists and nothing about how to use it.
 *
 * Which agents:
 *   1. `--agent <type>` — exactly that one, never overridden, works with no TTY and no files.
 *   2. Otherwise {@link defaultAgentsFor} — Claude Code AND Codex, plus Cursor when Cursor is
 *      installed on this machine, still never a question. Nothing about this
 *      directory is inspected: the skills cost a few files per agent, while asking a new user
 *      which coding agent they use is the step most likely to lose them.
 *
 * One scope covers every agent installed — see {@link resolveSkillScope}. Nothing here
 * prompts unless stdin is a TTY, so a scripted run can never block.
 */
async function installSkillsStep(options: InitOptions): Promise<void> {
  // Detected once: the plan (does Cursor join?) and the install (notices) see the same answer.
  const presence = detectInstalledAgents();
  await runSkillInstall(await planSkillInstall(options, process.cwd(), presence), presence);
}

/**
 * Which agents, at which scope, and therefore **which files** — resolved without writing any
 * of them.
 *
 * Split out of the install itself for the write manifest: the manifest has to
 * name the skill directories, the instructions files and the hooks before the first write,
 * and the set depends entirely on the answers this function collects. Cloud `init` therefore
 * asks before the manifest and installs afterwards; local `init` keeps calling both back to
 * back through {@link installSkillsStep}.
 */
async function planSkillInstall(
  options: InitOptions,
  cwd: string = process.cwd(),
  presence: AgentPresence = detectInstalledAgents(),
): Promise<SkillPlan | null> {
  if (options.skills === false) return null;

  // A bad `--scope` is rejected before any question is asked.
  if (options.scope && !parseSkillScope(options.scope)) {
    console.log('');
    console.log(
      `Skills not installed: unknown scope "${options.scope}". Valid scopes: ${skillScopeNames()}.`,
    );
    // Setup itself succeeded — a bad value on an add-on flag must not undo the config
    // already written, but it must not pass unnoticed either.
    process.exitCode = 1;
    return null;
  }

  let agents: readonly AgentType[] = defaultAgentsFor(presence);
  if (options.agent) {
    const parsed = parseAgentType(options.agent);
    if (!parsed) {
      console.log('');
      console.log(
        `Skills not installed: unknown agent type "${options.agent}". ` +
          `Valid types: ${agentTypeNames()}.`,
      );
      // Same reasoning as the bad `--scope` above: report, exit 1, keep the setup.
      process.exitCode = 1;
      return null;
    }
    agents = [parsed];
  }

  const scope = await resolveSkillScope(options, agents);

  return {
    scope,
    // The SAME resolution `installAgentSkills` will do, so the manifest cannot promise a
    // path the install then writes somewhere else — including the user→project fallback
    // for agents with no personal config directory.
    installs: agents.map((agent) => ({
      agent,
      target: resolveInstallTarget(agent, scope, cwd, os.homedir()),
    })),
  };
}

/**
 * Carry out the plan {@link planSkillInstall} made — one install per agent — then print the
 * no-agent notice when no agent is on this machine. No questions left
 * to ask. `presence` is detected here unless the caller already did (cloud `init` reuses it
 * for its Next block).
 */
async function runSkillInstall(
  plan: SkillPlan | null,
  presence: AgentPresence = detectInstalledAgents(),
  cwd: string = process.cwd(),
): Promise<void> {
  if (!plan) return;

  for (const { agent } of plan.installs) {
    console.log('');
    // `init` never passes `cleanProject`: removing files is not something a setup command
    // should do on its own initiative. It reports the stale copy, asks when a human is
    // watching, and otherwise names `setup-agent --clean-project`.
    await installAgentSkills(cwd, agent, plan.scope, { presence });
  }

  printAgentPresenceNotice(presence);
  if (plan.installs.some(({ agent }) => agent === 'codex')) printCodexMissingNotice(presence);
}

/**
 * Decide where the skills go.
 *
 * A user-scope install writes into the user's HOME directory — a real side effect outside
 * the project — so onboarding asks rather than deciding on the user's behalf. It is asked
 * once for every agent being installed, and only when a human is there to answer it:
 *
 *   1. `--scope <scope>` — explicit, wins outright, never prompted over.
 *   2. Interactive (TTY)  — ask, recommending global (the option that actually makes the
 *                           skills visible from every directory) as the Enter default.
 *   3. Scripted           — {@link DEFAULT_SKILL_SCOPE}, no prompt, never blocking. The
 *                           install then states the scope it used, so a scripted run is
 *                           never silent about having written to the home directory.
 */
async function resolveSkillScope(
  options: InitOptions,
  agents: readonly AgentType[],
): Promise<SkillScope> {
  const explicit = options.scope ? parseSkillScope(options.scope) : null;
  if (explicit) return explicit;

  if (!process.stdin.isTTY) return DEFAULT_SKILL_SCOPE;
  return askSkillScope(agents);
}

/**
 * Ask where the skills should be installed — one line per option, each naming its
 * consequence. One answer covers every agent, so the global option names every folder it
 * writes into (`~/.claude and ~/.codex` by default).
 *
 * Both options are one keystroke away. Three unusable answers fall back to the
 * recommended default rather than looping forever or skipping the install, and say so.
 */
async function askSkillScope(agents: readonly AgentType[]): Promise<SkillScope> {
  const folders = globalScopeFolders(agents);
  const global = folders === '' ? 'Global' : `Global (${folders})`;
  const width = Math.max(global.length, 'Project (this dir)'.length) + 2;
  console.log('');
  console.log('Where should the OrbitMap skills be installed?');
  console.log(
    `  [1] ${global.padEnd(width)} — every session and subagent sees the skills, in any directory;`,
  );
  console.log(`${' '.repeat(width + 9)}writes into your home directory  (recommended)`);
  console.log(
    `  [2] ${'Project (this dir)'.padEnd(width)} — only sessions started in this directory can load the skills`,
  );
  console.log('');
  console.log('  If OrbitMap gets in the way in a folder, run `orbitmap off` there.');
  console.log('  To keep it out of every folder by default, choose 2.');
  console.log('');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt('  Choice [1-2, Enter = 1]')).trim().toLowerCase();
    if (answer === '') return 'user';
    if (answer === '1' || answer === 'g' || answer === 'global' || answer === 'u' || answer === 'user') {
      return 'user';
    }
    if (answer === '2' || answer === 'p' || answer === 'project' || answer === 'l' || answer === 'local') {
      return 'project';
    }
    console.log('  Please enter 1 or 2.');
  }

  console.log('  No usable answer — using the recommended global install.');
  return 'user';
}
