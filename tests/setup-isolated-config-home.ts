/**
 * Every test file gets its own throwaway OrbitMap home.
 *
 * Commands write machine state (`state.json`: update check, notices, hook heartbeat,
 * last intent update). A test that runs a command without setting up its own config home
 * would otherwise write the developer's real ~/.orbitmap. Tests that manage
 * ORBITMAP_CONFIG_HOME themselves overwrite or delete this value as before.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['ORBITMAP_CONFIG_HOME'] = mkdtempSync(join(tmpdir(), 'orbitmap-test-home-'));
