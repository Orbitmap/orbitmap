/**
 * `orbitmap team add | list | remove` — the people of a Postgres workspace (ADR 0005 decision 4).
 *
 * Passwords: a NEW login gets one from `--password-prompt` (typed, or one line on piped stdin) or,
 * at a terminal without `--json`, a generated one that is shown ONCE on the terminal. Nowhere
 * else: never in `--json`, a log, the admin SQL (a placeholder stands in) or an error.
 */
import { OrbitMapAPIError } from '../errors.js';
import {
  POSTGRES_PASSWORD_REQUIRED,
  applyAdd,
  generatePassword,
  inspectAdd,
  listPeople,
  removeMember,
  validateEmail,
  validateLogin,
  validateName,
} from '../adapters/postgres/team.js';
import { pinnedRead } from '../adapters/postgres/connection.js';
import { checkSchema } from '../adapters/postgres/migrations.js';
import { formatOutput, formatTable, printError } from '../output.js';
import { canAskUser } from '../write-target.js';
import { tlsParameters } from '../postgres-config.js';
import { withDatabase } from './pg-connect.js';
import { promptSecret } from './init.js';

export interface TeamAddOptions {
  json: boolean;
  name?: string;
  email?: string;
  passwordPrompt?: boolean;
}

export async function teamAddCommand(login: string, options: TeamAddOptions): Promise<void> {
  try {
    validateLogin(login);
    const name = validateName(options.name ?? '');
    const email = validateEmail(options.email ?? '');
    // Shown (once) only to a person at a terminal who did not ask for `--json`.
    let shownPassword: string | undefined;

    const result = await withDatabase(async (conn, database, label) => {
      await checkSchema(conn);
      const state = await pinnedRead(conn, () => inspectAdd(conn, login));
      let password: string | undefined;
      if (!state.roleExists) {
        if (options.passwordPrompt) {
          password = await readPassword(login);
        } else if (canAskUser() && !options.json) {
          password = generatePassword();
          shownPassword = password;
        } else {
          throw new OrbitMapAPIError(
            `${login} has no database login yet, and there is no safe way to show a generated password here. ` +
              'Use --password-prompt (type it, or pipe one line on stdin), run this at a terminal, or have a ' +
              'database administrator create the login and run this command again.',
            POSTGRES_PASSWORD_REQUIRED,
            400,
          );
        }
      }
      const added = await applyAdd(conn, state, { login, name, email, ...(password ? { password } : {}) }, label);
      return { ...added, host: database.host, database: database.name, tls: tlsParameters(database.url) };
    });

    if (options.json) {
      console.log(
        formatOutput(
          {
            data: {
              number: result.number,
              login: result.login,
              name,
              email,
              role_created: result.role_created,
              member_role_granted: result.member_role_granted,
              database: `${result.host}/${result.database}`,
            },
          },
          true,
        ),
      );
      return;
    }
    console.log(
      `Added ${name} <${email}> as person #${result.number} (login ${login}) to the workspace on ${result.host}/${result.database}.`,
    );
    console.log(
      result.role_created ? `Created the database login ${login}.` : `The database login ${login} already existed; granted access to the workspace.`,
    );
    if (shownPassword) {
      console.log('');
      console.log(`Generated password for ${login} (shown once, store it safely): ${shownPassword}`);
    }
    console.log('');
    console.log(
      `${name} joins with: orbitmap init --postgres 'postgres://${login}:<password>@${result.host}/${result.database}${result.tls}'` +
        ' (or set ORBITMAP_DATABASE_URL instead of passing the URL).',
    );
    if (result.tls.includes('sslrootcert=')) {
      console.log('sslrootcert names the CA certificate file on your machine: they need the file too, at their own path.');
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

async function readPassword(login: string): Promise<string> {
  let first: string;
  if (process.stdin.isTTY) {
    first = await promptSecret(`  Password for ${login}`);
    if (first) {
      const again = await promptSecret('  Repeat the password');
      if (again !== first) throw new OrbitMapAPIError('The passwords differ. Nothing was changed.', POSTGRES_PASSWORD_REQUIRED, 400);
    }
  } else {
    // Piped: the first line of stdin, nothing echoed or printed (stdout may be `--json`).
    first = (await readFirstLine(process.stdin)).replace(/\r$/, '');
  }
  if (!first) throw new OrbitMapAPIError('The password is empty.', POSTGRES_PASSWORD_REQUIRED, 400);
  return first;
}

async function readFirstLine(input: NodeJS.ReadableStream): Promise<string> {
  let text = '';
  for await (const chunk of input) {
    text += String(chunk);
    const nl = text.indexOf('\n');
    if (nl >= 0) return text.slice(0, nl);
  }
  return text;
}

export async function teamListCommand(options: { json: boolean }): Promise<void> {
  try {
    const people = await withDatabase(async (conn) => {
      await checkSchema(conn);
      return pinnedRead(conn, () => listPeople(conn));
    });
    if (options.json) {
      console.log(
        formatOutput(
          {
            data: people.map((p) => ({
              number: p.number,
              name: p.name,
              email: p.email,
              login: p.login,
              active: p.active,
              you: p.you,
            })),
          },
          true,
        ),
      );
      return;
    }
    console.log(
      formatTable(
        ['#', 'Name', 'Email', 'Login', 'Active', ''],
        people.map((p) => [String(p.number), p.name, p.email, p.login, p.active ? 'yes' : 'no', p.you ? '(you)' : '']),
      ),
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function teamRemoveCommand(
  ref: string,
  options: { json: boolean; disableLogin?: boolean },
): Promise<void> {
  try {
    const result = await withDatabase(async (conn, database, label) => {
      await checkSchema(conn);
      const removed = await removeMember(conn, ref, {
        ...(options.disableLogin ? { disableLogin: true } : {}),
        ...(label ? { agentLabel: label } : {}),
      });
      return { ...removed, database: `${database.host}/${database.name}` };
    });
    if (options.json) {
      console.log(formatOutput({ data: result }, true));
      return;
    }
    console.log(
      `Removed ${result.login} (person #${result.number}) from the workspace on ${result.database}: access revoked, history kept.`,
    );
    console.log(
      result.login_disabled
        ? `The login ${result.login} is disabled on the whole server.`
        : `The login ${result.login} itself still exists and works for other databases on the server ` +
            '(--disable-login turns it off everywhere).',
    );
    if (result.sessions_terminated === null) {
      console.log(
        `This login could not end ${result.login}'s open sessions; they lose access at once but end on their own. ` +
          `An administrator can end them with:\n${result.terminate_sql}`,
      );
    } else if (result.sessions_terminated > 0) {
      console.log(`Ended ${result.sessions_terminated} open session(s).`);
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
