import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readImportFile, requireSource } from '../../src/cli/legal-parameter-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-328 (#123) · `mnemosine legal-parameter list|import`: the family is
// born with keys, list is a read the agent may call, import is a write it may
// not, and import refuses before any query when --source or the file is missing.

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

describe('mnemosine legal-parameter, help by key', () => {
  it('the lane finds no description without key, and every key is in the family format', () => {
    expect(unkeyedInFamilies(['legal-parameter'])).toEqual([]);
    expectEveryKeyInFormat(describedIn(node('legal-parameter')), 'legal_parameter');
  });

  it('the leaves show their description and the source in Spanish', () => {
    expectSpanishHelp('legal-parameter list', 'help.legal_parameter.list.description');
    expectSpanishHelp('legal-parameter list', 'help.legal_parameter.list.option.as_of');
    expectSpanishHelp('legal-parameter import', 'help.legal_parameter.import.option.source');
  });

  it('list is a read the agent may call; import is a write it may not', () => {
    expect(riskOf(node('legal-parameter list'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
    expect(riskOf(node('legal-parameter import'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });

  it('the Spanish aliases are parametro-legal, listar and importar', () => {
    expect(node('legal-parameter').aliases()).toEqual(['parametro-legal']);
    expect(node('legal-parameter list').aliases()).toEqual(['listar']);
    expect(node('legal-parameter import').aliases()).toEqual(['importar']);
  });
});

describe('import refuses before any query', () => {
  it('without --source, by key, exit 2', () => {
    for (const source of [undefined, '   ']) {
      const e = usage(() => requireSource(source));
      expect(e.exitCode).toBe(ExitCode.USAGE);
      expect(e.message).toContain('Missing --source');
    }
    expect(requireSource(' https://dof.gob.mx/x ')).toBe('https://dof.gob.mx/x');
  });

  it('a file that does not exist or is not JSON, by key, exit 2', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm328-'));
    try {
      expect(usage(() => readImportFile(path.join(dir, 'missing.json'))).message).toContain('cannot be read');
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, '[{"key": ');
      const e = usage(() => readImportFile(bad));
      expect(e.exitCode).toBe(ExitCode.USAGE);
      expect(e.message).toContain('is not JSON');
      const good = path.join(dir, 'good.json');
      fs.writeFileSync(good, '[{"key":"a.b"}]');
      expect(readImportFile(good)).toEqual([{ key: 'a.b' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
