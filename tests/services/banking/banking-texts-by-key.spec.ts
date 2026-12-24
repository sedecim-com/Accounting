/**
 * MNE-001-826 to 829 (#1368), I9 by folder, parts 2d to 2g: the refusals,
 * warnings and findings of the bank reconciliation session, the treasury
 * postings, the statement import with its checks, and the bank file readers
 * leave by catalogue key.
 *
 * THE SPANISH OF BEFORE IS A FIXTURE, not a copy typed here:
 * `tests/fixtures/banking/spanish-before-keys.json` was read from the source of
 * develop at 2adbd916, each literal with its holes filled by the parameters the
 * key takes, one row per branch of a conditional fragment. The twin has to
 * render every row byte for byte, and the English has to carry every figure
 * and name the Spanish carries. The sites are driven below and in the specs of
 * each file; an unwired key would leave the row green and those red.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../../src/services/policy/policy-service.js', async (original) => ({
  ...(await original<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(),
}));

import { t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';
import { ES } from '../../../src/i18n/es.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import {
  abrirSesion,
  criteriosDeCierre,
  estadoDeSesion,
  rangoDelPeriodo,
  reopenSession,
} from '../../../src/services/banking/reconciliation-service.js';
import {
  desglosarComision,
  desglosarComisionConIvaDeclarado,
  desglosarInteres,
  desglosarInteresConRetencionDeclarada,
} from '../../../src/services/banking/treasury-posting.js';
import { normalizarExtracto } from '../../../src/services/banking/bank-statement-service.js';
import { runStatementChecks } from '../../../src/services/banking/statement-checks.js';
import { analizarFecha, analizarImporte, combinarCargoAbono, leerExtracto } from '../../../src/services/banking/parsers/index.js';
import type { ExtractoLeido } from '../../../src/services/banking/parsers/tipos.js';
import { textIn, type AppError } from '../../../src/utils/errors.js';

interface Before { key: TranslationKey; params: MessageParams; es: string }
const BEFORE = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'fixtures', 'banking', 'spanish-before-keys.json'), 'utf8')
) as Record<string, Before[]>;

/** The keys a task's block of es.ts declares, read from the source: the fixture must cover them. */
const esSource = readFileSync(join(__dirname, '..', '..', '..', 'src', 'i18n', 'es.ts'), 'utf8');
function keysOfBlock(task: string): string[] {
  const from = esSource.indexOf(`// ---- ${task} `);
  const to = esSource.indexOf(`// ---- end of ${task} ----`);
  expect(from, `${task} has no block in es.ts`).toBeGreaterThan(-1);
  return [...esSource.slice(from, to).matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]);
}

/** Keys with no Spanish of before of their own, each with its reason. */
const NEW_TWIN = new Map<string, string>([
  ['bank.reconciliation.finding.line', 'a code and a finding, no words'],
  ['error.RESOURCE_ALREADY_EXISTS.bank_session.draft_reissue_race', 'it was half English, half Spanish'],
  ['error.RESOURCE_ALREADY_EXISTS.bank_session.adjustment_reverse_race', 'it was half English, half Spanish'],
  ['error.VALIDATION_ERROR.bank_treasury.finer_than_minor_unit', 'it was English for every reader'],
  ['bank.treasury.skipped.finer_than_minor_unit', 'it was English for every reader'],
  ['bank.statement.check.line', 'a check name and a finding, no words'],
  ['bank.check.reconcile.note.without_document', 'born with MNE-001-1325, in both languages'],
]);

/** The one row with no words: the cell of a bank file and, after it, why it was not read. */
const WORDLESS = 'bank.reader.amount.value_because';

describe.each(Object.keys(BEFORE))('%s: the Spanish of before, and an English that says as much', (task) => {
  it('every row reads in Spanish byte for byte what its site wrote', () => {
    for (const { key, params, es } of BEFORE[task]) expect(t(key, params, 'es'), key).toBe(es);
  });

  it('the English is another text and carries every value the Spanish carries', () => {
    for (const { key, params, es } of BEFORE[task]) {
      const english = t(key, params, 'en');
      if (key !== WORDLESS) expect(english, key).not.toBe(es);
      for (const value of Object.values(params).map(String)) {
        if (es.includes(value) && /^<|\d/.test(value)) expect(english, `${key}: ${value}`).toContain(value);
      }
    }
  });

  it('the fixture covers every key of the block', () => {
    const covered = new Set<string>(BEFORE[task].map((row) => row.key));
    expect(keysOfBlock(task).filter((key) => !covered.has(key) && !NEW_TWIN.has(key))).toEqual([]);
    for (const key of covered) expect(ES).toHaveProperty([key]);
  });
});

/** What `act` throws or rejects with. */
async function caught(act: () => unknown): Promise<AppError> {
  try {
    await act();
  } catch (e) {
    return e as AppError;
  }
  throw new Error('it did not throw');
}

/** The site refuses with `key` and `params`, its code unchanged, in English and in the Spanish of before. */
async function refuses(
  act: () => unknown, key: TranslationKey, params: MessageParams, english: string | RegExp, spanish: string | RegExp
): Promise<void> {
  const err = await caught(act);
  expect(err.code).toBe(key.split('.')[1]);
  expect(err.messageKey?.key).toBe(key);
  expect(err.messageKey?.params ?? {}).toEqual(params);
  expect(err.message).toMatch(english);
  expect(err.localized('es')).toMatch(spanish);
}

describe('MNE-001-826 · reconciliation-service.ts, the refusals that need no session', () => {
  const V = 'error.VALIDATION_ERROR.bank_session.';
  const entity = { kind: 'entity', tenantId: 'T1', entityId: 'E1' } as const;
  const ctx = { userId: 'u1' };
  const key = (name: string) => `${V}${name}` as TranslationKey;
  const policies = (tolerance: string) =>
    vi.mocked(getPolicy).mockImplementation((_scope, name) =>
      Promise.resolve({ value: name === 'conciliacion_tolerancia' ? tolerance : 'bloquear_cierre', defined: true } as never));

  beforeEach(() => vi.mocked(getPolicy).mockReset());

  it('the scope and the period', async () => {
    await refuses(() => abrirSesion({ kind: 'tenant', tenantId: 'T1' } as never, { cuenta: 'x', periodo: '2026-08' }, ctx),
      key('needs_one_entity'), {}, /^This operation writes to one entity/, /^Esta operación escribe sobre una entidad concreta/);
    await refuses(() => rangoDelPeriodo('agosto'), key('period_unreadable'), { period: 'agosto' },
      'Unreadable period: "agosto". YYYY-MM is expected (for example 2026-08).',
      'Periodo ilegible: "agosto". Se espera YYYY-MM (por ejemplo 2026-08).');
    await refuses(() => rangoDelPeriodo('2026-13'), key('period_month_out_of_range'), { period: '2026-13' },
      'between 01 and 12', 'entre 01 y 12');
    await refuses(() => abrirSesion(entity, { cuenta: 'x', periodo: '2026-08', desde: '2026-08-01' }, ctx),
      key('period_given_twice'), {}, 'give only one', 'da una sola');
    await refuses(() => abrirSesion(entity, { cuenta: 'x' }, ctx), key('period_missing'), {},
      'The period of the session is missing', 'Falta el periodo de la sesión');
    await refuses(() => abrirSesion(entity, { cuenta: 'x', desde: '01/08/2026', hasta: '2026-08-31' }, ctx),
      key('date_unreadable'), { field: '--since', value: '01/08/2026' },
      'Unreadable date in --since: "01/08/2026"', 'Fecha ilegible en --since: "01/08/2026"');
    await refuses(() => abrirSesion(entity, { cuenta: 'x', desde: '2026-08-31', hasta: '2026-08-01' }, ctx),
      key('period_ends_before_start'), { until: '2026-08-01', since: '2026-08-31' },
      'The period ends (2026-08-01) before it starts (2026-08-31).', 'El periodo termina (2026-08-01) antes de empezar (2026-08-31).');
  });

  it('which session, and a reopening with no reason', async () => {
    await refuses(() => estadoDeSesion(entity, {}), key('which_session'), {}, /^Say which session/, /^Di qué sesión/);
    await refuses(() => reopenSession(entity, 's1', { reason: ' ' }, ctx), key('reopen_needs_reason'), {},
      'withdraws a signature', 'retira una firma');
  });

  it('the tolerance: the policy, its sign, its reading and its ceiling', async () => {
    policies('cero_exacto');
    await refuses(() => criteriosDeCierre('T1', 'E1', '1'), key('tolerance_not_allowed'), { policy: 'cero_exacto' },
      '`mnemosine pending reopen conciliacion_tolerancia` (if it was already defined) and then',
      '`mnemosine pending reopen conciliacion_tolerancia` (si ya estaba definida) y luego');
    policies('tolerancia_con_residual');
    await refuses(() => criteriosDeCierre('T1', 'E1', '-1'), key('tolerance_negative'), { value: '-1' },
      'Unreadable tolerance: "-1"', 'Tolerancia ilegible: "-1"');
    await refuses(() => criteriosDeCierre('T1', 'E1', 'abc'), key('amount_unreadable'), { field: '--tolerance', value: 'abc' },
      'Unreadable amount in --tolerance: "abc".', 'Importe ilegible en --tolerance: "abc".');
    await refuses(() => criteriosDeCierre('T1', 'E1', 'Infinity'), key('amount_not_finite'),
      { field: '--tolerance', value: 'Infinity' }, 'Non-finite amount', 'Importe no finito');
    const over = await caught(() => criteriosDeCierre('T1', 'E1', '50000'));
    expect(over.messageKey?.key).toBe(key('tolerance_over_ceiling'));
    expect(over.message).toContain('(50000.0000)');
    expect(over.localized('es')).toContain('La tolerancia que pides (50000.0000) pasa del techo irrompible');
  });
});

describe('MNE-001-827 · treasury-posting.ts, the split of a fee and of an interest', () => {
  const key = (name: string) => `error.VALIDATION_ERROR.bank_treasury.${name}` as TranslationKey;

  it('names the amount it could not read, in the reader\'s language', async () => {
    await refuses(() => desglosarComision('abc', '0.16'), key('amount_unreadable'), { field: 'fee', id: '', value: 'abc' },
      'Unreadable amount in the amount of the fee: "abc".', 'Importe ilegible en el importe de la comisión: "abc".');
    await refuses(() => desglosarInteres('850', 'x'), key('amount_unreadable'), { field: 'isr_rate', id: '', value: 'x' },
      'Unreadable amount in ISR withholding: "x".', 'Importe ilegible en retención de ISR: "x".');
    await refuses(() => desglosarComisionConIvaDeclarado('348', 'Infinity'), key('amount_not_finite'),
      { field: 'fee_vat', id: '', value: 'Infinity' }, 'Non-finite amount in the VAT of the fee', 'Importe no finito en el IVA de la comisión');
  });

  it('a rate, a sign and a tax greater than the charge', async () => {
    await refuses(() => desglosarComision('116', '16'), key('rate_out_of_range'), { rate: 'vat_rate', value: '16' },
      'The VAT rate has to be between 0 and 1', 'La tasa de IVA tiene que ir entre 0 y 1');
    await refuses(() => desglosarInteres('850', '15'), key('rate_out_of_range'), { rate: 'isr_rate', value: '15' },
      'The ISR withholding rate', 'La tasa de retención de ISR');
    await refuses(() => desglosarComision('-116', '0.16'), key('fee_not_positive_magnitude'), { amount: '-116.0000' },
      '-116.0000 was given', 'llegó -116.0000');
    await refuses(() => desglosarComisionConIvaDeclarado('48', '348'), key('fee_vat_over_total'),
      { vat: '348.0000', total: '48.0000' }, 'The VAT stated (348.0000) is greater than the whole charge (48.0000).',
      'El IVA declarado (348.0000) es mayor que el cargo entero (48.0000).');
    await refuses(() => desglosarInteresConRetencionDeclarada('850', '-150'), key('withholding_negative'), { amount: '-150.0000' },
      'not one it gives back', 'no uno que devuelve');
  });

  it('a fraction below the cent is refused in Spanish to a Spanish reader too', () =>
    refuses(() => desglosarComision('19.7520', '0.16'), key('finer_than_minor_unit'), { amount: '19.7520', decimals: 2 },
      '19.7520 is finer than the minor unit of the currency (2 decimals)', /^19\.7520 .*\(2 decimales\)/));
});

describe('MNE-001-828 · the import and the seven checks, by key', () => {
  const key = (name: string) => `error.VALIDATION_ERROR.bank_statement.${name}` as TranslationKey;
  const account = { account_name: 'Operativa', currency_code: 'MXN', account_type: 'checking' };
  const read = (over: Partial<ExtractoLeido> = {}): ExtractoLeido => ({
    formato: 'csv', lineas: [{ fecha: '2026-02-03', importe: '10.00', descripcion: 'x', crudo: {} }], avisos: [], ...over,
  } as ExtractoLeido);
  const normalize = (over: Partial<ExtractoLeido>, opts = {}) => () => normalizarExtracto(read(over), account, null, opts);

  it('what the import refuses names the piece of the file in the reader\'s language', async () => {
    await refuses(normalize({ periodoInicio: '01/02/2026' }), key('date_unreadable'),
      { field: 'period_start', at: '', value: '01/02/2026' },
      'Unreadable date in start of the period: "01/02/2026"', 'Fecha ilegible en periodo de inicio: "01/02/2026"');
    await refuses(normalize({ lineas: [{ fecha: '2026-02-03', importe: 'x', descripcion: '', crudo: {} }] as never }), key('amount_unreadable'),
      { field: 'line', at: 1, value: 'x' }, 'Unreadable amount in line 1: "x".', 'Importe ilegible en línea 1: "x".');
    await refuses(normalize({ lineas: [] }), key('no_period'), {}, 'there is no statement to store', 'no hay estado de cuenta que guardar');
    const clash = await caught(normalize({ saldoFinal: '1150.50' }, { saldoFinalEsperado: '9000.00' }));
    expect([clash.code, clash.statusCode]).toEqual(['RESOURCE_ALREADY_EXISTS', 409]);
    expect(clash.messageKey?.key).toBe('error.RESOURCE_ALREADY_EXISTS.bank_statement.closing_balance_differs');
    expect(clash.localized('es')).toContain('y --closing-balance afirma 9000.00');
  });

  it('what the import deduces leaves by key, after the reader\'s own warnings', () => {
    const warnings = normalize({ avisos: [{ key: 'bank.reader.csv.no_rows' }] }, { saldoFinalEsperado: '110.00' })().avisos;
    expect(warnings.map((a) => a.key)).toEqual([
      'bank.reader.csv.no_rows', 'bank.import.warning.period_deduced', 'bank.import.warning.opening_deduced',
      'bank.import.warning.closing_asserted', 'bank.import.warning.currency_assumed',
    ]);
    expect(textIn(warnings[4], 'en')).toBe('the file states no currency; that of the account was assumed (MXN)');
    expect(textIn(warnings[4], 'es')).toBe('el archivo no declara moneda; se asumió la de la cuenta (MXN)');
  });

  it('a finding is a key: an unknown check and a statement of another currency', async () => {
    const context = {
      cuenta: { id: 'c', nombre: 'Operativa', moneda: 'MXN', tipo: 'checking', ultimos4: null, huella: null },
      estado: {
        id: 's', numeroDeEstado: null, periodoInicio: '2026-02-01', periodoFin: '2026-02-28', saldoInicial: '0', saldoFinal: '0',
        moneda: 'USD', cuentaDeclarada: null, lineas: [], lineasDeclaradas: 0,
      },
      vecinos: [],
    } as unknown as Parameters<typeof runStatementChecks>[0];
    await refuses(() => runStatementChecks(context, ['cadena']), key('check_unknown'),
      { unknown: 'cadena', available: expect.stringContaining('cadena-de-saldos') as unknown as string },
      'Unknown check: cadena', 'Verificación desconocida: cadena');
    const [finding] = runStatementChecks(context, ['moneda']);
    expect(finding.detalle).toEqual({
      key: 'bank.statement.check.moneda.other_currency', params: { currency: 'USD', account: 'Operativa', accountCurrency: 'MXN' },
    });
  });
});

describe('MNE-001-829 · the bank file readers, by key', () => {
  const key = (name: string) => `error.VALIDATION_ERROR.bank_file.${name}` as TranslationKey;
  const both = (text: Parameters<typeof textIn>[0]) => [textIn(text, 'en'), textIn(text, 'es')];

  it('a file refused whole: empty in each format, broken XML, no profile and no reader', async () => {
    for (const format of ['csv', 'camt053', 'mt940']) {
      await refuses(() => leerExtracto('', { formato: format }), key('empty'), {}, 'The file is empty', 'El archivo está vacío');
    }
    await refuses(() => leerExtracto('<Document><BkToCstmrStmt>', { formato: 'camt053' }), key('xml_malformed'),
      { detail: expect.any(String) as unknown as string, line: '1' }, /^The file is not well-formed XML: .* \(line 1\)$/,
      /^El archivo no es XML bien formado: .* \(línea 1\)$/);
    await refuses(() => leerExtracto('COL_A,COL_B,COL_C\n1,2,3', { formato: 'csv' }), key('no_profile'),
      { header: 'COL_A,COL_B,COL_C', profiles: expect.stringContaining('generico') as unknown as string },
      'Header seen: «COL_A,COL_B,COL_C»', 'Encabezado visto: «COL_A,COL_B,COL_C»');
    const pending = await caught(() => leerExtracto('x', { formato: 'bai2' }));
    expect(pending.messageKey?.key).toBe(key('format_without_reader'));
    expect(pending.message).toContain('has no reader yet: US treasury format. No reader: it has not been written. Today these are read: csv');
    expect(pending.localized('es')).toContain(
      'todavía no tiene lector: Formato de tesorería estadounidense. Sin lector: no se ha escrito. Hoy se leen: csv');
  });

  it('a cell that was not read says why, and the warning of its line carries the reason', () => {
    const date = analizarFecha('31/02/2026', 'DD/MM/YYYY');
    expect(!date.ok && date.motivo).toEqual({ key: 'bank.reader.date.not_in_calendar', params: { value: '31/02/2026' } });
    const amount = combinarCargoAbono('1,23,456', '', { separadorDecimal: '.' });
    expect(!amount.ok && both(amount.motivo)).toEqual([
      'charge: «1,23,456»: the grouping of thousands does not add up («1,23,456»); the separator chosen was not the right one',
      'cargo: «1,23,456»: la agrupación de miles no cuadra («1,23,456»); el separador decidido no era el correcto',
    ]);
    const statement = leerExtracto('fecha,descripcion,importe,saldo\n2026-07-01,A,10.00,10.00\nayer,B,5.00,15.00', { formato: 'csv' });
    const left = statement.avisos.find((w) => w.key === 'bank.reader.csv.row_left_out');
    expect(left && both(left)).toEqual([
      'Line 3: «ayer» is not recognised as a date. It was left out: «ayer,B,5.00,15.00».',
      'Línea 3: «ayer» no se reconoce como fecha. Se omitió: «ayer,B,5.00,15.00».',
    ]);
  });

  it('a warning of an amount that was read is a key too', () => {
    const read = analizarImporte('1.23456', { separadorDecimal: '.' });
    expect(read.ok && read.avisos).toEqual([
      { key: 'bank.reader.amount.rounded', params: { value: '1.23456', decimals: 5, kept: 4 } },
    ]);
  });

  it('a list of warnings cut by its limit says how many it left out', () => {
    const rows = Array.from({ length: 4 }, (_, i) => `x${i},B,5.00,15.00`).join('\n');
    const warnings = leerExtracto(
      `fecha,descripcion,importe,saldo\n2026-07-01,A,10.00,10.00\n${rows}`, { formato: 'csv', maxAvisos: 2 }).avisos;
    const last = warnings[warnings.length - 1];
    expect(last.key).toBe('bank.reader.warnings_left_out');
    expect(both(last)[0]).toMatch(/^… and \d+ more warnings, left out by the limit of 2\.$/);
    expect(both(last)[1]).toMatch(/^… y \d+ avisos más, omitidos por el tope de 2\.$/);
  });
});
