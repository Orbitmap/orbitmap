/**
 * `orbitmap doctor` — "is this setup healthy, and what is it connected to?".
 *
 * It reports on Postgres mode (ADR 0005): it connects (the one place besides a command's
 * own first query that does), verifies the schema level, and prints the store's operator
 * notices — e.g. `CONNECT` still open to PUBLIC, with the exact SQL — which no other command
 * shows, so they appear once, here, instead of on every invocation. In the other modes it only
 * names the mode, or says that the folder is not set up. Host, database and person are shown; the URL and the password never are.
 */
import { NOT_SET_UP_MESSAGE, nothingSetUp, resolveAgentSetting } from '../config.js';
import { createPostgresStore, describePostgresSession, type PostgresReport } from '../postgres-config.js';
import { formatOutput, printError } from '../output.js';
import { resolveWorkspaceContext, type OrbitMapMode } from '../workspace-resolve.js';

interface DoctorOutput {
  /** `null` when OrbitMap was never set up for this folder (see {@link nothingSetUp}). */
  mode: OrbitMapMode | null;
  database?: PostgresReport['database'];
  person?: PostgresReport['person'];
  /** The agent-tool label recorded on every change (`orbitmap.client`), or null when none is set. */
  agent: string | null;
  notices: string[];
}

export async function doctorCommand(options: { json: boolean }): Promise<void> {
  try {
    const context = await resolveWorkspaceContext();
    // The cloud is only the fallback of the mode ladder: with nothing set up anywhere it means no setup.
    if (context.mode === 'cloud' && (await nothingSetUp(process.cwd(), context.config))) {
      process.exitCode = 1;
      if (options.json) {
        console.log(formatOutput({ mode: null, agent: null, notices: [NOT_SET_UP_MESSAGE] } satisfies DoctorOutput, true));
        return;
      }
      console.log('Mode:      not set up');
      console.log(NOT_SET_UP_MESSAGE);
      return;
    }
    const output: DoctorOutput = {
      mode: context.mode,
      agent: resolveAgentSetting(process.cwd(), context.config) ?? null,
      notices: [],
    };

    if (context.mode === 'postgres') {
      const { store, database, client } = await createPostgresStore({ config: context.config });
      await store.open();
      const report = describePostgresSession(store, database);
      output.database = report.database;
      output.person = report.person;
      output.agent = client ?? output.agent;
      output.notices = [...(await store.accessNotices()), ...store.notices];
    }

    if (options.json) {
      console.log(formatOutput(output, true));
      return;
    }

    console.log(`Mode:      ${output.mode}`);
    // Files mode has one implicit user, so a missing agent name is nothing to fix there.
    if (output.agent || output.mode !== 'local') {
      console.log(`Agent:     ${output.agent ?? '(none — set ORBITMAP_AGENT or "agent" in .orbitmap/config.json)'}`);
    }
    if (output.database && output.person) {
      const { host, name, source, schema_version: schema } = output.database;
      console.log(`Database:  ${host}/${name} (schema ${schema}, connection from ${source})`);
      const { name: who, email, number } = output.person;
      console.log(`Person:    ${who}${email ? ` <${email}>` : ''} (#${number})`);
      if (output.notices.length > 0) {
        console.log('\nNotices:');
        for (const notice of output.notices) console.log(`  ${notice.split('\n').join('\n  ')}`);
      } else {
        console.log('\nNo problems found.');
      }
    } else {
      console.log('No checks for this mode yet.');
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
