import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerImssCommand } from '../../src/cli/imss-command.js';
import { EN } from '../../src/i18n/en.js';
import { ES } from '../../src/i18n/es.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';
import { flat, node } from './helpers/help-by-key.js';
import {
  SHEET_NOTE_MARK,
  sheetFileName,
  sheetFirstLine,
} from '../../src/services/payroll/mx/sua-generator.js';

// ============================================================
// MNE-001-929 · `imss sua export` SAYS WHAT ITS OUTPUT IS
//
// The output has thirteen fields per worker. The SUA does not import it, and no
// official import layout is versioned in this repository, so nothing may call
// it the SUA import file: the help in both languages, the name of the file,
// its first line and the manuals call it a reconciliation sheet of the month's
// quotas against the employer liability. No figure, cross-check or refusal
// changes here; the command path and the stored form type are MNE-001-930's.
// ============================================================

afterEach(() => resetLanguage());

/** The help screen of a node of the real program, in one language. */
function helpOf(language: 'en' | 'es', ...names: string[]): string {
  setLanguage(language);
  return flat(node(names.join(' ')).helpInformation());
}

/** The whole `--help` of the leaf, examples included, as the terminal prints it. */
function printedHelp(): string {
  const program = new Command('mnemosine');
  registerImssCommand(program, { palette: {} as never, shutdown: () => undefined, reportError: () => undefined });
  const leaf = node('imss sua export', program);
  let text = '';
  leaf.configureOutput({ writeOut: (s: string) => { text += s; } });
  leaf.outputHelp();
  return flat(text);
}

/** A sentence may name the SUA import file only to deny that this is it. */
const CLAIMS_EN = /\bSUA file\b|(?<!not the |NOT the )\bSUA import file\b|load it into the SUA|SUA will import/;
const CLAIMS_ES = /archivo (mensual )?del SUA|archivo SUA|(?<!no es el |NO es el )archivo de importación (al|del|a) SUA|cárgal[oa] en el SUA/;

describe('MNE-001-929 · the help of imss sua export, in both languages', () => {
  it('in English it is a reconciliation sheet of the quotas against the liability, and the SUA does not import it', () => {
    const help = helpOf('en', 'imss', 'sua', 'export');
    expect(help).toMatch(/reconciliation sheet/);
    expect(help).toMatch(/IMSS and INFONAVIT quotas/);
    expect(help).toMatch(/employer liability/);
    expect(help).toMatch(/The SUA does not import this file/);
    expect(help).not.toMatch(CLAIMS_EN);
  });

  it('in Spanish it is a cédula de cotejo of the quotas against the liability, and it is not imported into the SUA', () => {
    const help = helpOf('es', 'imss', 'sua', 'export');
    expect(help).toMatch(/cédula de cotejo/);
    expect(help).toMatch(/cuotas del IMSS y del INFONAVIT/);
    expect(help).toMatch(/pasivo patronal/);
    expect(help).toMatch(/No se importa al SUA/);
    expect(help).not.toMatch(CLAIMS_ES);
  });

  it('the family and the group say the same in their own rows', () => {
    for (const names of [['imss'], ['imss', 'sua']]) {
      expect(helpOf('en', ...names), names.join(' ')).toMatch(/reconciliation sheet/);
      expect(helpOf('en', ...names), names.join(' ')).not.toMatch(CLAIMS_EN);
      expect(helpOf('es', ...names), names.join(' ')).toMatch(/cédula de cotejo/);
      expect(helpOf('es', ...names), names.join(' ')).not.toMatch(CLAIMS_ES);
    }
  });

  it('the examples name no file as the one the SUA imports', () => {
    const help = printedHelp();
    expect(help).toMatch(/Examples:/);
    expect(help).toMatch(/The SUA does not import it/);
    expect(help).not.toMatch(/SUA_2026-07\.txt/);
    expect(help).not.toMatch(CLAIMS_EN);
  });
});

describe('MNE-001-929 · no text of either catalogue calls the output the SUA file', () => {
  it('English', () => {
    const claims = Object.entries(EN).filter(([, text]) => CLAIMS_EN.test(text)).map(([key]) => key);
    expect(claims).toEqual([]);
  });

  it('Spanish', () => {
    const claims = Object.entries(ES).filter(([, text]) => CLAIMS_ES.test(text)).map(([key]) => key);
    expect(claims).toEqual([]);
  });

  it('what the terminal says after an export does not tell anybody to load the file into the SUA', () => {
    for (const key of ['imss.sua.not_filed', 'imss.sua.dry_run'] as const) {
      expect(t(key, { count: 2 }, 'en'), key).toMatch(/reconciliation sheet/);
      expect(t(key, { count: 2 }, 'es'), key).toMatch(/cédula de cotejo/i);
    }
    expect(t('imss.sua.not_filed', { count: 2 }, 'en')).toMatch(/the SUA does not import/);
    expect(t('imss.sua.not_filed', { count: 2 }, 'es')).toMatch(/no se importa al SUA/);
  });
});

describe('MNE-001-929 · the file: its name and its first line', () => {
  const entity = '0a1b2c3d-0000-4000-8000-000000000929';

  it('is no longer named SUA_…', () => {
    expect(sheetFileName(entity, 2026, 7)).toBe('cotejo_cuotas_0a1b2c3d_202607.txt');
    expect(sheetFileName(entity, 2026, 12)).toBe('cotejo_cuotas_0a1b2c3d_202612.txt');
  });

  it('opens with one marked line that says what it is and that the SUA does not import it', () => {
    const line = sheetFirstLine(2026, 7);
    expect(line.startsWith(SHEET_NOTE_MARK)).toBe(true);
    expect(line).not.toMatch(/[\r\n]/);
    // The file keeps the language it is written in, whoever exports it.
    expect(line).toBe(`${SHEET_NOTE_MARK}${t('payroll.sua.sheet.first_line', { period: '2026-07' }, 'es')}`);
    expect(line).toMatch(/Cédula de cotejo de las cuotas del IMSS y del INFONAVIT de 2026-07/);
    expect(line).toMatch(/pasivo patronal/);
    expect(line).toMatch(/NO es el archivo de importación del SUA/);
    setLanguage('en');
    expect(sheetFirstLine(2026, 7)).toBe(line);
  });

  it('a record never starts with the mark, so a reader tells the note from the workers', () => {
    // A record opens with the NSS, eleven digits.
    expect(/^\d/.test(SHEET_NOTE_MARK)).toBe(false);
  });

  it('the English twin of the first line says the same', () => {
    const en = t('payroll.sua.sheet.first_line', { period: '2026-07' }, 'en');
    expect(en).toMatch(/Reconciliation sheet of the IMSS and INFONAVIT quotas of 2026-07/);
    expect(en).toMatch(/NOT the SUA import file/);
  });
});

describe('MNE-001-929 · the manuals say the same', () => {
  const read = (file: string): string => readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

  it('the payroll manual calls it a reconciliation sheet and says the SUA does not import it', () => {
    const manual = read('src/ai/docs/payroll.md');
    expect(manual).toMatch(/quota reconciliation sheet/);
    expect(manual).toMatch(/The SUA does not import it/);
    expect(manual).not.toMatch(CLAIMS_EN);
    expect(manual).not.toMatch(/loads it into the SUA/);
    expect(manual).toContain('cotejo_cuotas_<entity>_<YYYYMM>.txt');
  });

  it('the command catalogue describes the leaf by what it delivers', () => {
    const catalogue = read('docs/cli-command-catalog.md');
    const row = catalogue.split('\n').find((l) => l.startsWith('| `mnemosine imss sua export`'))!;
    expect(row).toMatch(/cédula de cotejo/);
    expect(row).toMatch(/no se importa al SUA/);
    expect(row).not.toMatch(CLAIMS_ES);
  });
});
