/**
 * Making the destination area of a WRITE visible.
 *
 * The area ladder (`resolveArea`) exists to answer "which area do I read context from".
 * Reads that land in the wrong area are harmless — you see the wrong list and move on.
 * A *write* that lands in the wrong area creates a real object in someone else's scope,
 * and there is no `move` command, so the only recovery is to recreate it. The failure this
 * prevents: an agent creates a task in `demo` because the machine-wide global config
 * happens to say `demo`, and nothing in the output names the destination.
 *
 * Two rules, applied by {@link confirmWriteTarget} before any write leaves the CLI:
 *
 * 1. **Every write echoes its target** — `area <slug> (source: …)` on **stderr**, so the
 *    destination is on screen for a human and in the transcript for an agent, while
 *    stdout (and therefore `--json`) stays byte-for-byte the command's own output.
 * 2. **A weak-rung write is not silent.** {@link isStrongAreaSource}: `flag`, `env`,
 *    `link`, `project-config` and `cwd-map` are *strong* — someone named this area, or
 *    the project's own committed directory map did (a cwd-mapped write must stay quiet
 *    and non-interactive). Only `config` — the deprecated machine-wide `~/.orbitmap/config.json` `area` — is *weak*: it is a
 *    technical resolution default, not a declaration of where the user is working.
 *    On a weak rung the CLI asks for confirmation when it can (TTY, more than one area
 *    reachable) and otherwise prints a warning naming the destination.
 *
 * Both rules are qualified by {@link WriteKind}: a write that *creates* an object treats the
 * resolved area as its destination, while a write aimed at an existing object by id only
 * uses the area to *find* it. Only the first can misplace anything, so only the first is
 * ever interactive — the second is announced with wording that says what is actually true.
 * A third kind, `'workspace'`, is a create that deliberately lands *above* every area
 * (`orbitmap idea add` from the workspace root, or with `--workspace`): the echo must name
 * the workspace, because claiming an area that will not be set is exactly the false promise
 * rule 1 exists to prevent.
 *
 * A scripted run is **never** blocked and never waits on input: the prompt is raised only
 * when both stdin and stdout are TTYs and `--json` was not passed. `--yes` (or
 * `ORBITMAP_YES=1`) satisfies it non-interactively.
 */
import { PromptStopped } from './prompt-stopped.js';
import { createAdapter } from './adapters/factory.js';
import { OrbitMapAPIError } from './errors.js';
import {
  resolveWorkspaceContext,
  type AreaSource,
  type WorkspaceSource,
} from './workspace-resolve.js';

/** The user declined the confirmation — nothing was written. */
export const WRITE_TARGET_DECLINED = 'WRITE_TARGET_DECLINED';

/**
 * Rungs that mean "someone said so": an explicit flag, an explicit env var, the project's
 * own `link.json`/`config.json`, or the committed directory → area map matched against the
 * current directory. Everything else (i.e. the machine-wide global `area`) is weak.
 */
const STRONG_AREA_SOURCES: readonly AreaSource[] = [
  'flag',
  'env',
  'link',
  'project-config',
  'cwd-map',
];

export function isStrongAreaSource(source: AreaSource | undefined): boolean {
  return source !== undefined && STRONG_AREA_SOURCES.includes(source);
}

/**
 * What the write does with the resolved area — the two shapes have genuinely different
 * risk, so they get different wording and different gating.
 *
 * - `'new'` — the command **creates** an object, and the resolved area *is* the
 *   destination. Getting it wrong silently produces a real object in the wrong scope with
 *   no way back (there is no `move` command). This is the failure the module comment
 *   describes.
 * - `'existing'` — the command acts on an object named by id. The resolved area scopes the
 *   *lookup* (cloud mode sends it as `X-Orbitmap-Area`), so a wrong area cannot misplace
 *   the write: the destination is whichever area the object already lives in, which is why
 *   the echo must not claim the area is where the change "lands".
 *
 *   For most objects a wrong area means "the object is simply not found, and the API
 *   returns 404". For DOCUMENTS it means less: a document reference resolves across the
 *   entire workspace on every write path — the area header does not decide which document
 *   a write can see — and the refusals name the real cause: `DOCUMENT_NOT_REACHABLE` 403
 *   (it exists, but none of its areas are areas you reach), `DOCUMENT_NOT_WRITABLE` 403
 *   (you can read it, your role cannot write it), `LAST_AREA_DETACH` 409, `NOT_SHARED` 404.
 *   Either way nothing gets misplaced.
 * - `'workspace'` — the command **creates** an object at WORKSPACE level: no area is set on
 *   it, whatever the directory resolved to. The area is not the destination and must not be
 *   echoed as one; the workspace is. Nothing here can be misplaced into someone else's
 *   area, so this kind is never interactive either.
 */
export type WriteKind = 'new' | 'existing' | 'workspace';

/** Human-readable name of the workspace rung, for the workspace-level echo line. */
const WORKSPACE_SOURCE_LABEL: Record<WorkspaceSource, string> = {
  flag: '--workspace-id flag',
  env: 'ORBITMAP_WORKSPACE_ID',
  'project-config': '.orbitmap/config.json',
  config: 'global ~/.orbitmap/config.json',
};

/** Human-readable name of the rung, for the echo line. */
const SOURCE_LABEL: Record<AreaSource, string> = {
  flag: '--area flag',
  env: 'ORBITMAP_AREA',
  link: '.orbitmap/link.json',
  'project-config': '.orbitmap/config.json',
  'cwd-map': 'directory map in .orbitmap/config.json',
  config: 'global ~/.orbitmap/config.json (machine-wide default, not this project)',
};

/** What {@link confirmWriteTarget} did, for tests and for callers that want to branch. */
export type WriteTargetDecision =
  /** No area resolved at all — the adapter/`requireArea` owns that error. */
  | 'no-area'
  /** Strong rung (or local mode, where the workspace may still override): echo only. */
  | 'echoed'
  /** Weak rung, confirmation was asked for and given. */
  | 'confirmed'
  /** Weak rung, could not ask (non-TTY / `--json` / `--yes` / single area): echo + warn. */
  | 'warned';

export interface WriteTarget {
  area?: string;
  source?: AreaSource;
  /**
   * Workspace the write lands in — only set for a `'workspace'` write, and only when the
   * workspace ladder actually named one (it can stay undefined: the server resolves the
   * workspace from the API key / the area header when nothing on this machine names it).
   */
  workspace?: string;
  decision: WriteTargetDecision;
}

export interface WriteTargetOptions {
  json?: boolean;
  area?: string;
  /** `--yes`: accept the resolved target without asking. */
  yes?: boolean;
  /** Resolution start directory; defaults to `process.cwd()`. Tests pass this. */
  cwd?: string;
}

/**
 * True when the environment variable `name` is set to an affirmative value (`1`, `true`,
 * `yes`, case-insensitive). `env` defaults to `process.env`; callers that take an injected
 * environment (e.g. `shouldSkipNetworkChecks` in src/version.ts) pass theirs.
 */
export function envFlag(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env[name] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/** True when we may raise a blocking question without stalling a pipeline. */
function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * The echo goes to stderr on purpose (stdout is the command's contract, parsed by agents
 * and by `--json` consumers). `ORBITMAP_NO_AREA_ECHO=1` silences it for callers that
 * genuinely cannot tolerate the extra line.
 */
function echoTarget(
  operation: string,
  area: string,
  source: AreaSource | undefined,
  kind: WriteKind,
): void {
  if (envFlag('ORBITMAP_NO_AREA_ECHO')) return;
  const label = source ? SOURCE_LABEL[source] : 'unknown';
  // `creates in` vs `scoped to`: only the first is a destination. Saying "area X" about an
  // id-targeted write would assert something the CLI does not know — the object's own area
  // is whatever it already is, and a mismatch 404s rather than writing somewhere wrong.
  const verb = kind === 'new' ? 'creates in area' : 'scoped to area';
  console.error(`[orbitmap] ${operation} → ${verb} ${area} (source: ${label})`);
}

/**
 * The workspace-level counterpart of {@link echoTarget}: a create that lands above every
 * area. Same stderr channel, same `ORBITMAP_NO_AREA_ECHO` opt-out.
 */
function echoWorkspaceTarget(
  operation: string,
  workspace: string | undefined,
  source: WorkspaceSource | undefined,
): void {
  if (envFlag('ORBITMAP_NO_AREA_ECHO')) return;
  if (!workspace) {
    // Nothing on this machine names the workspace — the server resolves it from the API key
    // (or, in local mode, it is simply the workspace directory). Naming a slug we do not
    // have would be a guess, so the line says what is certain: no area is set.
    console.error(`[orbitmap] ${operation} → creates at workspace level (no area)`);
    return;
  }
  const label = source ? WORKSPACE_SOURCE_LABEL[source] : 'unknown';
  console.error(
    `[orbitmap] ${operation} → creates in workspace ${workspace} (source: ${label})`,
  );
}

function warnWeakTarget(operation: string, area: string, kind: WriteKind): void {
  const what =
    kind === 'new'
      ? `is writing to area "${area}"`
      : `is looking the object up in area "${area}"`;
  console.error(
    `[orbitmap] WARNING: ${operation} ${what}, which came only from ` +
      'the machine-wide ~/.orbitmap/config.json — no committed setting and no directory ' +
      'mapping chose it. Pass --area <slug> to say where this belongs, or run ' +
      '`orbitmap context` to see the directory → area map.',
  );
}

/** True when a blocking question can be raised without stalling a pipeline. */
export function canAskUser(): boolean {
  return isInteractive();
}

/**
 * Minimal `y/N` question on stderr. Shared with `start`'s reassign confirmation — there must
 * be exactly one place that decides what counts as a yes.
 *
 * An empty answer (just Enter) returns `defaultYes` — `false` unless the caller asks for a
 * `[Y/n]` question; any other answer is a yes only when it reads `y` or `yes`.
 *
 * Only ever call it when {@link canAskUser} is true.
 */
export async function askYesNo(question: string, defaultYes = false): Promise<boolean> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (
      await new Promise<string>((res, reject) => {
        rl.question(question, res);
        rl.once('close', () => reject(new PromptStopped())); // without an answer: Ctrl-C or Ctrl-D
      })
    ).trim();
    if (answer === '') return defaultYes;
    return /^y(es)?$/i.test(answer);
  } finally {
    rl.close();
  }
}

/**
 * How many areas this invocation could have written to. `undefined` when it cannot be
 * determined (offline, unauthenticated, local workspace unreadable) — in that case we do
 * not prompt, because a confirmation we cannot justify is just noise.
 */
async function countReachableAreas(explicitArea?: string): Promise<number | undefined> {
  try {
    const client = await createAdapter(explicitArea);
    const response = (await client.getAreas()) as { data?: unknown[] };
    return Array.isArray(response.data) ? response.data.length : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve, announce and (when the rung is weak) confirm the area a write will land in.
 *
 * Call it inside the command's existing `try`, before `createAdapter`: a declined
 * confirmation throws {@link OrbitMapAPIError} with code {@link WRITE_TARGET_DECLINED},
 * which the command's `printError` branch already renders and exits non-zero for.
 *
 * Only a `'new'` write is ever interactive. A `'workspace'` write sets no area at all, and an
 * `'existing'` write cannot land in the wrong area — the worst a weak rung can do there is a
 * refusal that names its own cause (see {@link WriteKind}) — so it is announced and (on a
 * weak rung) warned about, but never blocked or questioned.
 *
 * @param operation Short label for the write, e.g. `create task`.
 * @param kind See {@link WriteKind}; defaults to `'new'`, the dangerous shape.
 */
export async function confirmWriteTarget(
  operation: string,
  options: WriteTargetOptions,
  kind: WriteKind = 'new',
): Promise<WriteTarget> {
  const context = await resolveWorkspaceContext({
    area: options.area,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });

  // A workspace-level create ignores the area ladder entirely: the object gets no area, so
  // there is nothing to confirm and nothing an unlucky rung could misplace.
  if (kind === 'workspace') {
    echoWorkspaceTarget(operation, context.workspace, context.workspaceSource);
    return {
      ...(context.workspace !== undefined ? { workspace: context.workspace } : {}),
      decision: 'echoed',
    };
  }

  const area = context.area;
  const source = context.areaSource;

  if (!area) return { decision: 'no-area' };

  // A files workspace directory: its own `default_area`/single-area fallback outranks the
  // global rung inside the adapter, so the ladder's `config` result is not what a write
  // would actually use. Announce, never gate on a value we know may be superseded.
  // A team database (no workspace directory) is confirmed like the cloud: it has several
  // areas and the weak rung is just as likely to misplace a new object.
  if (isStrongAreaSource(source) || context.workspacePath !== undefined) {
    echoTarget(operation, area, source, kind);
    return { area, ...(source ? { source } : {}), decision: 'echoed' };
  }

  const assumeYes = options.yes === true || envFlag('ORBITMAP_YES');

  if (kind === 'new' && !assumeYes && !options.json && isInteractive()) {
    const reachable = await countReachableAreas(options.area);
    if (reachable !== undefined && reachable > 1) {
      echoTarget(operation, area, source, kind);
      warnWeakTarget(operation, area, kind);
      const ok = await askYesNo(`[orbitmap] Write to area "${area}"? [y/N] `);
      if (!ok) {
        throw new OrbitMapAPIError(
          `Aborted: ${operation} was not confirmed for area "${area}". Re-run with ` +
            '--area <slug> to name the target area explicitly.',
          WRITE_TARGET_DECLINED,
          400,
          { resolved_area: area, area_source: source ?? null },
        );
      }
      return { area, ...(source ? { source } : {}), decision: 'confirmed' };
    }
  }

  echoTarget(operation, area, source, kind);
  warnWeakTarget(operation, area, kind);
  return { area, ...(source ? { source } : {}), decision: 'warned' };
}
