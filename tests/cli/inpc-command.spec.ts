import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INPC_CHECK_NAMES, monthFlag, readInpcFile, requireInpcSource } from '../../src/cli/inpc-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-306 (#308) · `mnemosine inpc import|list|check`: the family is born
// with keys, list and check are reads the agent may call, import is a write it
// may not, and import refuses before any query when --source or the file is
// wrong, as list and check do for a month that is not YYYY-MM.

afterEach(() => resetLanguage());

function usage(fn: () => unknown): CliError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CliError) return e;
    throw e;
  }
  throw new Error('it did not refuse');
}

describe('mnemosine inpc, help by key', () => {
  it('the lane finds no description without key, and every key is in the family format', () => {
    expect(unkeyedInFamilies(['inpc'])).toEqual([]);
    expectEveryKeyInFormat(describedIn(node('inpc')), 'inpc');
  });

  it('the leaves show their description and their options in Spanish', () => {
    expectSpanishHelp('inpc import', 'help.inpc.import.description');
    expectSpanishHelp('inpc import', 'help.inpc.import.option.base');
    expectSpanishHelp('inpc list', 'help.inpc.list.option.since');
    expectSpanishHelp('inpc check', 'help.inpc.check.option.until');
  });

  it('list and check are reads the agent may call; import is a write it may not', () => {
    expect(riskOf(node('inpc list'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
    expect(riskOf(node('inpc check'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
    expect(riskOf(node('inpc import'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });

  it('the noun stays inpc in Spanish, and the verbs are importar, listar and verificar', () => {
    expect(node('inpc').aliases()).toEqual([]);
    expect(node('inpc import').aliases()).toEqual(['importar']);
    expect(node('inpc list').aliases()).toEqual(['listar']);
    expect(node('inpc check').aliases()).toEqual(['verificar']);
  });

  it('check names the three findings by their stable id', () => {
    expect(INPC_CHECK_NAMES).toEqual(['inpc-series-loaded', 'inpc-months-missing', 'inpc-base-ambiguity']);
  });
});

describe('the edge refuses before any query, by key, exit 2', () => {
  it('import without --source, or with one that is not dof, inegi or manual', () => {
    for (const source of [undefined, '   ']) {
      const e = usage(() => requireInpcSource(source));
      expect(e.exitCode).toBe(ExitCode.USAGE);
      expect(e.message).toContain('Missing --source');
    }
    const e = usage(() => requireInpcSource('banxico'));
    expect(e.exitCode).toBe(ExitCode.USAGE);
    expect(e.message).toContain('"banxico"');
    expect(requireInpcSource(' DOF ')).toBe('dof');
    expect(requireInpcSource('manual')).toBe('manual');
  });

  it('import of a file that cannot be read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm306-'));
    try {
      const e = usage(() => readInpcFile(path.join(dir, 'missing.csv')));
      expect(e.exitCode).toBe(ExitCode.USAGE);
      expect(e.message).toContain('cannot be read');
      const good = path.join(dir, 'good.csv');
      fs.writeFileSync(good, 'anio,mes,valor\n2025,12,140\n');
      expect(readInpcFile(good)).toBe('anio,mes,valor\n2025,12,140\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a month flag that is not YYYY-MM, or before the series starts', () => {
    expect(monthFlag('--until', undefined)).toBeUndefined();
    expect(monthFlag('--until', '2026-06')).toEqual({ anio: 2026, mes: 6 });
    for (const value of ['2026-13', '2026-6-1', 'junio', '1968-12']) {
      const e = usage(() => monthFlag('--since', value));
      expect(e.exitCode).toBe(ExitCode.USAGE);
      expect(e.message).toContain(`--since "${value}"`);
    }
  });
});
