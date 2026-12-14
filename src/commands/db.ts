/**
 * `orbitmap db migrate` / `db status` / `db own-role` — the schema and the member role of the team
 * Postgres database (ADR 0005 decisions 4 and 6). Changes are always explicit; only the owner of the
 * `orbitmap` schema can make them.
 */
import { OrbitMapAPIError } from '../errors.js';
import { POSTGRES_NOT_INITIALISED, POSTGRES_SCHEMA_OUTDATED, checkSchema, migrate, schemaStatus } from '../adapters/postgres/migrations.js';
import {
  inspectMemberAccess,
  memberAccessNotices,
  needsRepair,
  repairMemberAccess,
  takeOwnMemberRole,
} from '../adapters/postgres/member-access.js';
import { pinnedRead } from '../adapters/postgres/connection.js';
import { formatOutput, printError } from '../output.js';
import { withDatabase } from './pg-connect.js';

export async function dbMigrateCommand(options: { json: boolean }): Promise<void> {
  try {
    const result = await withDatabase(async (conn, database) => {
      const status = await pinnedRead(conn, () => schemaStatus(conn));
      if (status.state === 'empty') {
        // migrate() would create a workspace with a placeholder name and nobody registered.
        throw new OrbitMapAPIError(
          `${database.host}/${database.name} has no OrbitMap workspace yet. Create it with \`orbitmap init --postgres\`, ` +
            'which also registers you as its first person.',
          POSTGRES_NOT_INITIALISED,
          409,
          { can_migrate: status.canMigrate },
        );
      }
      const done = await migrate(conn);
      // Only the owner can repair; for anyone else the finding is a notice.
      let access = await pinnedRead(conn, () => inspectMemberAccess(conn));
      const repaired = status.canMigrate && needsRepair(access) ? await repairMemberAccess(conn) : undefined;
      if (repaired) {
        access = await pinnedRead(conn, () => inspectMemberAccess(conn));
      }
      return {
        host: database.host,
        database: database.name,
        ...done,
        migrated: done.to > done.from,
        access_repaired: repaired ? { member_role: repaired.memberRole, people: repaired.notMembers } : null,
        notices: [...memberAccessNotices(access), ...done.notices],
      };
    });
    if (options.json) {
      console.log(formatOutput(result, true));
      return;
    }
    console.log(
      result.migrated
        ? `Migrated ${result.host}/${result.database}: schema ${result.from} → ${result.to}.`
        : `${result.host}/${result.database} is already on schema ${result.to}${result.access_repaired ? '' : '; nothing to do'}.`,
    );
    if (result.access_repaired) {
      const { member_role: role, people } = result.access_repaired;
      console.log(
        `Restored the workspace's member role ${role} and its rights` +
          `${people.length > 0 ? `; access given back to: ${people.join(', ')}` : ''}.`,
      );
    }
    for (const notice of result.notices) console.log(`\nNotice: ${notice.split('\n').join('\n  ')}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function dbOwnRoleCommand(options: { json: boolean; memberRole?: string }): Promise<void> {
  try {
    const out = await withDatabase(async (conn, database) => {
      const schema = await checkSchema(conn);
      if (schema.state !== 'current') {
        // The rights of the new role are those of the level this CLI ships.
        throw new OrbitMapAPIError(
          `The database is on schema ${schema.current}, this CLI ships ${schema.latest}. ` +
            (schema.state === 'older' ? 'Run `orbitmap db migrate` first.' : 'Update the CLI first: npm i -g orbitmap@latest'),
          POSTGRES_SCHEMA_OUTDATED,
          409,
          { schema_version: schema.current, required_version: schema.latest },
        );
      }
      const done = await takeOwnMemberRole(conn, options.memberRole ? { memberRole: options.memberRole } : {});
      return {
        host: database.host,
        database: database.name,
        changed: done.changed,
        member_role: done.memberRole,
        previous_member_role: done.previousRole,
        shared_with: done.sharedWith,
        people: done.people,
        notices: done.notices,
      };
    });
    if (options.json) {
      console.log(formatOutput(out, true));
      return;
    }
    console.log(
      out.changed
        ? `${out.host}/${out.database} has its own member role now: ${out.member_role}. ${out.shared_with.join(', ')} keeps ${out.previous_member_role}.`
        : `${out.host}/${out.database} does not share its member role ${out.member_role} with another database; nothing to do.`,
    );
    if (out.people.length > 0) console.log(`People with access here, as before: ${out.people.join(', ')}.`);
    for (const notice of out.notices) console.log(`\nNotice: ${notice}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function dbStatusCommand(options: { json: boolean }): Promise<void> {
  try {
    const out = await withDatabase(async (conn, database) => {
      const status = await pinnedRead(conn, () => schemaStatus(conn));
      const notices = status.usable
        ? [
            ...memberAccessNotices(await pinnedRead(conn, () => inspectMemberAccess(conn))),
            ...(await checkSchema(conn)).notices,
          ]
        : [];
      return {
        host: database.host,
        database: database.name,
        state: status.state,
        usable: status.usable,
        schema_version: status.current,
        latest_version: status.latest,
        can_migrate: status.canMigrate,
        notices,
      };
    });
    if (options.json) {
      console.log(formatOutput(out, true));
      return;
    }
    console.log(`Database:  ${out.host}/${out.database}`);
    console.log(`Schema:    ${out.state} (database ${out.schema_version}, this CLI ${out.latest_version})`);
    console.log(`Migrate:   ${out.can_migrate ? 'this login can migrate' : 'this login cannot migrate (not the schema owner)'}`);
    if (out.state === 'older' && !out.usable) console.log('\nRun `orbitmap db migrate` as the workspace owner.');
    if (out.state === 'newer' && !out.usable) console.log('\nUpdate the CLI: npm i -g orbitmap@latest');
    if (out.state === 'empty') console.log('\nNo workspace yet: run `orbitmap init --postgres`.');
    for (const notice of out.notices) console.log(`\nNotice: ${notice.split('\n').join('\n  ')}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
