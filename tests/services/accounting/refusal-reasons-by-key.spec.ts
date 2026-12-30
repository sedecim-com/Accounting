import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type pg from 'pg';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(), withTransaction: vi.fn(), currentTenant: vi.fn(), getClient: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { t, type TranslationKey } from '../../../src/i18n/index.js';
import { AccountingError, textIn, type KeyedText } from '../../../src/utils/errors.js';
import { validateJournalEntry } from '../../../src/services/accounting/validation.js';
import { iepsMoveLines } from '../../../src/services/accounting/ieps-cash-basis.js';
import { unitsOfProductionNote } from '../../../src/services/assets/depreciation.js';
import * as close from '../../../src/services/accounting/period-close.js';
import type { JournalEntry, JournalEntryLine } from '../../../src/types/index.js';

// MNE-001-796 (issue #1371). The reasons that travel inside a refusal of the
// books are keys: the refusal reads whole in its reader's language. The text
// of before is written here by hand, in the language each site wrote it.

type Finding = readonly [name: string, params: Record<string, string | number>, english: string, spanish: string];

/** What blocks a close and was written in English: the same bytes. */
const WRITTEN_IN_ENGLISH: readonly Finding[] = [
  ['previous_period_open', { period: 'Enero 2026', status: 'open' },
    "Enero 2026 is still 'open' and comes before this period: close it first (previous_period_open_at_close = block)",
    "Enero 2026 sigue en 'open' y va antes que este periodo: ciérralo primero (previous_period_open_at_close = block)"],
  ['entries_unposted', { count: 2 }, '2 unposted journal entries', '2 pólizas sin contabilizar'],
  ['entries_unposted', { count: 1 }, '1 unposted journal entries', '1 póliza sin contabilizar'],
  ['ai_drafts_pending', { count: 7, ids: 'd-1, d-2', more: 5 },
    '7 AI draft(s) dated inside this period are still pending review — approve or reject them first (mnemosine review): d-1, d-2 (+5)',
    '7 borradores de la IA con fecha de este periodo siguen en revisión: apruébalos o recházalos primero (mnemosine review): d-1, d-2 (+5)'],
  ['ai_drafts_pending', { count: 1, ids: 'd-1', more: 0 },
    '1 AI draft(s) dated inside this period are still pending review — approve or reject them first (mnemosine review): d-1',
    '1 borrador de la IA con fecha de este periodo sigue en revisión: apruébalos o recházalos primero (mnemosine review): d-1'],
  ['banks_unreconciled', { count: 2, accounts: 'Banco A; Banco B' },
    '2 bank account(s) with no balanced, approved or posted reconciliation session covering the period: Banco A; Banco B (bank_reconciliation_missing_at_close = block)',
    '2 cuentas bancarias sin una sesión de conciliación cuadrada, aprobada o contabilizada que cubra el periodo: Banco A; Banco B (bank_reconciliation_missing_at_close = block)'],
  ['assets_undepreciated', { count: 3 }, '3 assets without depreciation posted', '3 activos sin depreciación contabilizada'],
  ['trial_balance_off', { amount: '10.0000' }, 'Trial balance out of balance by 10.0000', 'La balanza de comprobación está descuadrada por 10.0000'],
  ['stale_openings', { count: 2 },
    '2 account(s) open at a figure the ledger does not give: a correction the carry did not reach (closing explain trial-balance lists them)',
    '2 cuentas abren con una cifra que el mayor no da: una corrección a la que el arrastre no llegó (closing explain trial-balance las lista)'],
];

/** What was written in Spanish: the twin has the bytes, and the source is new. */
const WRITTEN_IN_SPANISH: ReadonlyArray<readonly [name: string, spanish: string]> = [
  ['sessions_without_arithmetic',
    "4 sesión(es) de conciliación en 'balanced' sin aritmética calculada: su cuadre es un cero por omisión, no una verificación (054)"],
  ['bank_lines_unexplained',
    '4 movimiento(s) del extracto sin explicar al cierre: ni cotejo vivo ni partida conciliatoria los reclama'],
  ['ledger_checks', 'el mayor no pasa 4 verificación(es) bloqueante(s): ledger check las lista renglón por renglón'],
  ['rep_missing_received',
    '4 pago(s) a proveedor sobre gastos PPD sin REP: el REP es el comprobante que respalda el acreditamiento del IVA de ese pago'],
  ['rep_missing_issued', '4 cobro(s) sin REP emitido: obligación fiscal propia con plazo'],
  ['accounts_without_agrupador',
    '4 cuenta(s) con movimiento no tienen código agrupador del SAT: el catálogo del Anexo 24 de este periodo no se puede armar hasta mapearlas (account map check --check coverage las lista)'],
];

const findingKey = (name: string): TranslationKey => `accounting.close.finding.${name}` as TranslationKey;

describe('what blocks a close, by key', () => {
  it.each(WRITTEN_IN_ENGLISH)('%s %j', (name, params, english, spanish) => {
    expect(t(findingKey(name), params, 'en')).toBe(english);
    expect(t(findingKey(name), params, 'es')).toBe(spanish);
  });

  it.each(WRITTEN_IN_SPANISH)('%s keeps its Spanish and has an English of its own', (name, spanish) => {
    expect(t(findingKey(name), { count: 4 }, 'es')).toBe(spanish);
    expect(t(findingKey(name), { count: 4 }, 'en')).not.toMatch(/[áéíóúñ]|\b(el|los|las|que|sin)\b/i);
  });

  it('two unposted entries: the whole refusal in Spanish, and in English as it always read', () => {
    const refusal = new AccountingError('CANNOT_CLOSE_PERIOD', {
      key: 'error.CANNOT_CLOSE_PERIOD',
      lists: { issues: { join: '; ', items: [{ key: findingKey('entries_unposted'), params: { count: 2 } }, 'prosa tal cual'] } },
    });
    expect(refusal.message).toBe('Cannot close period: 2 unposted journal entries; prosa tal cual');
    expect(refusal.localized('en')).toBe(refusal.message);
    expect(refusal.localized('es')).toBe('No se puede cerrar el periodo: 2 pólizas sin contabilizar; prosa tal cual');
  });

  it.each([1, 7])('%i asset(s) by units of production: the note the close stores, and its Spanish', (n) => {
    const assets = Array.from({ length: n }, (_, i) => ({ asset_number: `AF-${i + 1}`, asset_name: 'Prensa' }));
    const finding = close.unitsOfProductionFinding(assets);
    expect(textIn(finding, 'en')).toBe(unitsOfProductionNote(assets));
    expect(textIn(finding, 'es')).toMatch(n === 1
      ? /^1 activo se omitió por .*: AF-1 Prensa\. La producción/
      : /^7 activos se omitieron por .*, AF-5 Prensa \(\+2 más\)\. La producción/);
  });
});

describe('what an entry dated in another period changes of a box (MNE-001-852)', () => {
  const schedule = { id: 'p1', description: 'Fleet insurance', remaining_amount: '100.0000' };
  const review = (pending: object[], movedByReversal: object[] = []) =>
    ({ periodo: 'Marzo 2026', reaccion: 'bloquear', pendientes: pending, movedByReversal }) as unknown as Parameters<typeof close.prepaidAmortizedCheck>[0];
  const kinds = [
    ['prepaid', close.prepaidAmortizedCheck, close.prepaidAmortizedParts],
    ['deferred', (r: ReturnType<typeof review>) => close.deferredRevenueCheck(r, []), (r: ReturnType<typeof review>) => close.deferredRevenueParts(r, [])],
  ] as const;

  it.each(kinds)('%s: an earlier month taken back in the period, alone, warns whatever the panel says', (_kind, check, parts) => {
    const alone = review([], [{ ...schedule, taken_back: true }]);
    expect(check(alone)).toMatchObject({
      is_complete: false, severity: 'warning',
      details: '1 schedule(s) with an earlier month that a reversal dated in Marzo 2026 took out of the ledger (closing explain)',
    });
    expect(textIn(parts(alone)[0], 'es')).toBe('1 calendario con un mes anterior que una reversa fechada en Marzo 2026 sacó del mayor (closing explain)');
  });

  it.each(kinds)('%s: its own month taken out by a later date, alone, warns and says that the period still holds it', (_kind, check, parts) => {
    const left = review([], [{ ...schedule, reversed_later: true }]);
    expect(check(left)).toMatchObject({
      is_complete: false, severity: 'warning',
      details: '1 whose month a reversal dated after Marzo 2026 took out: Marzo 2026 still holds it, and run again it would hold it twice (closing explain)',
    });
    expect(textIn(parts(left)[0], 'es')).toBe('1 con su mes fuera del mayor por una reversa fechada después de Marzo 2026: Marzo 2026 todavía lo tiene, y al correrlo otra vez lo tendría dos veces (closing explain)');
  });

  it.each(kinds)('%s: a month owed blocks, and the box says which of them the run no longer posts', (_kind, check, parts) => {
    const owed = review([schedule, { ...schedule, back_later: true }, { ...schedule, cancelled_later: true }]);
    expect(check(owed)).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(parts(owed).slice(1).map((p) => textIn(p, 'en'))).toEqual([
      '1 of them recorded again only by a reversal dated after Marzo 2026: the run has nothing to post',
      '1 of them cancelled by an entry dated after Marzo 2026: the run no longer posts their month',
    ]);
    expect(parts(owed).slice(1).map((p) => textIn(p, 'es'))).toEqual([
      '1 de ellos volvió al mayor sólo por una reversa fechada después de Marzo 2026: la corrida no tiene nada que asentar',
      '1 de ellos se canceló con un asiento fechado después de Marzo 2026: la corrida ya no asienta su mes',
    ]);
  });
});

describe('a box that opens with its title', () => {
  const review = { periodo: 'Marzo 2026', reaccion: 'bloquear', pendientes: [{}, {}] } as unknown as Parameters<typeof close.prepaidAmortizedCheck>[0];
  const backing = [{ accountId: '2150', ledger: '100', scheduled: '60' }] as unknown as Parameters<typeof close.deferredRevenueCheck>[1];
  const balances = Array.from({ length: 6 }, (_, i) => ({
    accountCode: `1120-${i}`, currency: 'USD', foreignBalance: '100.00', bookBalance: '1700.00', rate: i === 0 ? null : '17.5',
  }));
  const plan = { rows: [{}], errors: ['E-9 has no hire date'], total: '10.00', periodo: { nombre: 'Marzo 2026' } } as unknown as
    NonNullable<Parameters<typeof close.benefitsAccruedBox>[0]>;
  const side = { control: '10.00', subledger: '8.00', delta: '2.00', balanced: false };
  const census = {
    covered: { issued: true, received: false }, toFetch: [{ direction: 'issued' }], toPost: [], cancelledBooked: [],
  } as unknown as Parameters<typeof close.censusBox>[0];
  const gaps = [
    { period_name: 'Enero', revaluation: true, accrual: true },
    { period_name: 'Febrero', revaluation: true, accrual: false },
    { period_name: 'Marzo', revaluation: false, accrual: true },
  ];

  const boxes: ReadonlyArray<readonly [box: close.PeriodCloseChecklistItem, finding: KeyedText, english: string, spanish: string]> = [
    [close.prepaidAmortizedCheck(review), close.boxFinding('prepaid-amortized', close.prepaidAmortizedParts(review)),
      'Prepaid expenses amortized for the period: 2 prepaid schedule(s) not amortized in Marzo 2026 (prepaid run)',
      'Gastos anticipados amortizados en el periodo: 2 calendarios de gasto anticipado sin amortizar en Marzo 2026 (prepaid run)'],
    [close.deferredRevenueCheck(review, backing), close.boxFinding('deferred-revenue-recognized', close.deferredRevenueParts(review, backing)),
      'Deferred revenue recognized and backed for the period: 2 deferred-revenue schedule(s) not recognized in Marzo 2026 (deferred-revenue run); 2150: 100.0000 in the ledger, 60.0000 scheduled (40.0000 apart)',
      'Ingreso diferido reconocido y respaldado en el periodo: 2 calendarios de ingreso diferido sin reconocer en Marzo 2026 (deferred-revenue run); 2150: 100.0000 en el mayor, 60.0000 en calendarios (40.0000 de diferencia)'],
    [close.benefitsAccruedBox(plan, 'block'), close.boxFinding('benefits-accrued', close.benefitsAccruedParts(plan)),
      'Employee benefits accrued for the period: 1 employee(s) still to accrue in Marzo 2026, 10.00 in all (payroll accrue); 1 employee(s) whose record stops the accrual: E-9 has no hire date',
      'Prestaciones a los empleados devengadas en el periodo: 1 empleado por devengar en Marzo 2026, 10.00 en total (payroll accrue); 1 empleado cuyo expediente detiene el devengo: E-9 has no hire date'],
    [close.fxRevaluedBox(balances, 'block', '2026-03-31'), close.boxFinding('fx-revalued', close.fxRevaluedParts(balances, '2026-03-31')),
      'Foreign-currency balances revalued at the closing rate: 6 foreign-currency balance(s) at 2026-03-31 with no revaluation run: ' +
        '1120-0 USD 100.00 (book 1700.00, no closing rate); 1120-1 USD 100.00 (book 1700.00, rate 17.5); 1120-2 USD 100.00 (book 1700.00, rate 17.5); ' +
        '1120-3 USD 100.00 (book 1700.00, rate 17.5); 1120-4 USD 100.00 (book 1700.00, rate 17.5) (+1) (closing fx revalue)',
      'Saldos en moneda extranjera revaluados al tipo de cambio de cierre: 6 saldos en moneda extranjera al 2026-03-31 sin corrida de revaluación: ' +
        '1120-0 USD 100.00 (en libros 1700.00, sin tipo de cambio de cierre); 1120-1 USD 100.00 (en libros 1700.00, tipo de cambio 17.5); ' +
        '1120-2 USD 100.00 (en libros 1700.00, tipo de cambio 17.5); 1120-3 USD 100.00 (en libros 1700.00, tipo de cambio 17.5); ' +
        '1120-4 USD 100.00 (en libros 1700.00, tipo de cambio 17.5) (+1) (closing fx revalue)'],
    [close.subledgerDeltaCheck('ar-subledger-delta', side), close.boxFinding('ar-subledger-delta', close.subledgerDeltaParts('ar-subledger-delta', side)),
      'Receivables subledger agrees with its control account: control 10.00 vs subledger 8.00 · delta 2.00 (ar reconcile lists the causes)',
      'El auxiliar de clientes cuadra con su cuenta de control: control 10.00 contra auxiliar 8.00 · diferencia 2.00 (ar reconcile lista las causas)'],
    [close.subledgerDeltaCheck('ap-subledger-delta', side), close.boxFinding('ap-subledger-delta', close.subledgerDeltaParts('ap-subledger-delta', side)),
      'Payables subledger agrees with its control account: control 10.00 vs subledger 8.00 · delta 2.00 (ap reconcile lists the causes)',
      'El auxiliar de proveedores cuadra con su cuenta de control: control 10.00 contra auxiliar 8.00 · diferencia 2.00 (ap reconcile lista las causas)'],
    [close.censusBox(census, 'both_block'), close.boxFinding('sat-census-missing', close.censusParts(census)),
      'Every CFDI the SAT lists for the period is in the books: 1 issued CFDI the SAT lists or cancelled are not in the books; no SAT census loaded for received CFDI in the period: completeness cannot be claimed',
      'Todos los CFDI que el SAT lista en el periodo están en los libros: 1 CFDI emitidos que el SAT lista o canceló no están en los libros; no hay censo del SAT cargado para los CFDI recibidos del periodo: no se puede afirmar que estén completos'],
    [close.yearMonthsRevaluedAccruedBox(gaps, { fx: 'block', benefits: 'block' }, 'soft_close'),
      close.boxFinding('year-months-revalued-accrued', close.yearMonthsRevaluedAccruedParts(gaps)),
      'Every month of the fiscal year has its revaluation and its benefit accrual: Months of the fiscal year without them: Enero (revaluation, benefit accrual); Febrero (revaluation); Marzo (benefit accrual)',
      'Cada mes del ejercicio tiene su revaluación y su devengo de prestaciones: Meses del ejercicio que no los tienen: Enero (revaluación, devengo de prestaciones); Febrero (revaluación); Marzo (devengo de prestaciones)'],
    [close.yearAttestationsBox(['going_concern', 'subsequent_events'], 'require', 'soft_close'),
      close.boxFinding('year-attestations-signed', close.yearAttestationsParts(['going_concern', 'subsequent_events'])),
      'Going concern, subsequent events and inflationary environment attested: Not signed for the fiscal year: going_concern (NIF A-2, going concern uncertainties), subsequent_events (NIF B-13) (closing attestation record <kind> <year> --text <statement>)',
      'Negocio en marcha, hechos posteriores y entorno inflacionario atestados: Sin firmar para el ejercicio: going_concern (NIF A-2, going concern uncertainties), subsequent_events (NIF B-13) (closing attestation record <kind> <year> --text <statement>)'],
  ];

  it.each(boxes.map(([box, ...rest]) => [box.codigo, box, ...rest] as const))('%s', (_code, box, finding, english, spanish) => {
    expect(box).toMatchObject({ is_complete: false, severity: 'blocking' });
    // The box, which the close stores, is in English and says what the finding says.
    expect(`${box.item}: ${box.details}`).toBe(english);
    expect(textIn(finding, 'en')).toBe(english);
    expect(textIn(finding, 'es')).toBe(spanish);
  });

  it('a box with nothing to say has no details, and one with no control account keeps its warning', () => {
    expect(close.subledgerDeltaCheck('ar-subledger-delta', { ...side, balanced: true })).toMatchObject({ is_complete: true, severity: 'blocking', details: undefined });
    expect(close.subledgerDeltaCheck('ap-subledger-delta', null)).toMatchObject({
      is_complete: false, severity: 'warning', details: 'no control account mapped (role cxp): could not reconcile',
    });
    expect(close.benefitsAccruedParts(null)).toEqual([]);
  });
});

describe('why an entry is not posted, by key', () => {
  const ENTRY = { id: 'je-1', entity_id: 'e1', fiscal_period_id: 'fp-1', description: 'x', status: 'draft', entry_date: '2026-02-03' } as unknown as JournalEntry;
  const line = (over: Partial<JournalEntryLine>): JournalEntryLine => ({
    id: 'l', journal_entry_id: 'je-1', line_number: 1, account_id: 'acc-1', debit_amount: null, credit_amount: null,
    description: null, cost_center_id: null, project_id: null, currency_code: null, exchange_rate: null,
    foreign_debit: null, foreign_credit: null, ...over,
  } as JournalEntryLine);
  const pair = (one: Partial<JournalEntryLine> = {}, two: Partial<JournalEntryLine> = {}): JournalEntryLine[] => [
    line({ line_number: 1, debit_amount: '100.00', ...one }),
    line({ line_number: 2, account_id: 'acc-2', credit_amount: '100.00', ...two }),
  ];
  const account = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id, code: `C-${id}`, account_type: 'asset', normal_balance: 'debit', is_active: true, is_header: false, allow_manual_entries: true, ...over,
  });

  let period: Record<string, unknown> | null;
  let accounts: Array<Record<string, unknown>>;
  beforeEach(() => {
    period = { status: 'open', period_name: 'Enero 2026', covers_date: true, tenant_id: 't1' };
    accounts = [account('acc-1'), account('acc-2')];
    (query as unknown as Mock).mockImplementation((sql: string) => {
      if (sql.includes('FROM fiscal_periods')) return Promise.resolve({ rows: period ? [period] : [] });
      if (sql.includes('FROM policy_decisions')) return Promise.resolve({ rows: [{ asked_jurisdiction: 'MX' }] });
      return Promise.resolve({ rows: accounts });
    });
  });

  const cases: ReadonlyArray<readonly [name: string, arrange: () => JournalEntryLine[], english: string, spanish: string]> = [
    ['too few lines', () => [line({ debit_amount: '1' })],
      'Journal entry must have at least 2 lines', 'La póliza debe tener al menos 2 renglones'],
    ['unbalanced', () => pair({ debit_amount: '100.50' }),
      'Debits (100.5000) must equal credits (100.0000). Difference: 0.5000. [NIF A-1, ch. 20, double entry: every entry has to balance]',
      'Los cargos (100.5000) deben ser iguales a los abonos (100.0000). Diferencia: 0.5000. [NIF A-1, cap. 20, dualidad económica: todo asiento debe estar balanceado]'],
    ['both sides', () => pair({ credit_amount: '5' }, { credit_amount: '95.00' }),
      'Line 1: Must have exactly one of debit_amount or credit_amount', 'Renglón 1: debe llevar exactamente uno de los dos, debit_amount o credit_amount'],
    ['amounts not positive', () => pair({ debit_amount: '-1' }, { credit_amount: '-1' }),
      'Line 1: debit_amount must be positive; Line 2: credit_amount must be positive',
      'Renglón 1: debit_amount debe ser positivo; Renglón 2: credit_amount debe ser positivo'],
    ['no period', () => { period = null; return pair(); }, 'Fiscal period not found', 'No se encontró el periodo fiscal'],
    ['date outside the period', () => { period = { ...period, covers_date: false }; return pair(); },
      'Entry date 2026-02-03 lies outside its fiscal period Enero 2026: change the date again so the period follows it [RCFF art. 33, apartado B, fr. I: an entry is made in the month the operation takes place]',
      'La fecha de la póliza, 2026-02-03, queda fuera de su periodo fiscal Enero 2026: vuelve a cambiar la fecha para que el periodo la siga [RCFF art. 33, apartado B, fr. I: la póliza se hace en el mes en que ocurre la operación]'],
    ['closed period', () => { period = { ...period, status: 'hard_close' }; return pair(); },
      'Cannot post to hard_close period', 'No se puede contabilizar en un periodo en hard_close'],
    ['accounts it cannot take', () => { accounts = [account('acc-1', { is_active: false, is_header: true, allow_manual_entries: false })]; return pair(); },
      'Line 1: Account "C-acc-1" is inactive; Line 1: Cannot post to header account "C-acc-1"; Line 1: Account "C-acc-1" does not allow manual entries; Line 2: Account acc-2 does not exist in this entity',
      'Renglón 1: la cuenta "C-acc-1" está inactiva; Renglón 1: no se puede contabilizar en la cuenta de encabezado "C-acc-1"; Renglón 1: la cuenta "C-acc-1" no admite pólizas manuales; Renglón 2: la cuenta acc-2 no existe en esta entidad'],
    ['a currency with neither rate nor amount', () => pair({ currency_code: 'USD' }),
      'Line 1: Foreign currency requires exchange_rate [NIF B-15: transactions in a foreign currency are recognized at the historical exchange rate of the transaction date]; Line 1: Foreign currency requires foreign_debit or foreign_credit',
      'Renglón 1: la moneda extranjera necesita exchange_rate [NIF B-15: las operaciones en moneda extranjera se reconocen al tipo de cambio histórico de la fecha de la transacción]; Renglón 1: la moneda extranjera necesita foreign_debit o foreign_credit'],
    ['a conversion that does not match', () => pair({ currency_code: 'USD', exchange_rate: '18', foreign_debit: '5' }),
      'Line 1: Currency conversion mismatch. Expected 90.0000, got 100.0000', 'Renglón 1: la conversión de moneda no coincide. Se esperaba 90.0000 y llegó 100.0000'],
  ];

  it.each(cases)('%s', async (_name, arrange, english, spanish) => {
    const result = await validateJournalEntry(ENTRY, arrange(), { language: 'en' });
    expect(result.isValid).toBe(false);
    // `errors` is what `entry check` and the API publish: English, as before.
    expect(result.errors.join('; ')).toBe(english);
    expect(result.reasons.map((reason) => textIn(reason, 'en'))).toEqual(result.errors);
    expect(result.reasons.map((reason) => textIn(reason, 'es')).join('; ')).toBe(spanish);
  });

  it('a soft-closed period under `nothing` keeps the key of its own refusal', async () => {
    period = { ...period, status: 'soft_close' };
    const result = await validateJournalEntry({ ...ENTRY, entry_type: 'standard' } as JournalEntry, pair());
    expect(result.reasons).toEqual([expect.objectContaining({ key: 'error.PERIOD_CLOSED.soft_close' })]);
    expect(result.errors[0]).toContain('is in soft close');
  });
});

describe('the IEPS of a customer cheque, by key', () => {
  const event = { check: 'CH-1', date: '2026-05-04' };
  const client = (roles: string[]): pg.PoolClient =>
    ({ query: async () => ({ rows: roles.map((role) => ({ role, account_id: role })) }) }) as unknown as pg.PoolClient;
  const move = [{ invoiceId: 'i', invoiceNumber: 'F-1', amount: '8' }];

  it('the refusal names the cheque in the language of its reader', async () => {
    const refusal = await iepsMoveLines(client([]), 'e', 'p', move, 'release', event).catch((err: unknown) => err as AccountingError);
    expect(refusal).toBeInstanceOf(AccountingError);
    const { code, message } = refusal as AccountingError;
    expect(code).toBe('MISSING_ROLE_ACCOUNT');
    expect(message).toContain('parked IEPS that this cheque CH-1 cashed 2026-05-04 causes (LIEPS art. 10)');
    expect((refusal as AccountingError).localized('es')).toContain(
      'aparcó IEPS que se causa con el cobro del cheque CH-1 el 2026-05-04 (LIEPS art. 10)'
    );
  });

  it('the description of the line, which is stored, stays in English', async () => {
    const lines = await iepsMoveLines(client(['ieps_trasladado_no_cobrado', 'ieps_por_pagar']), 'e', 'p', move, 'release', event);
    expect(lines[0].description).toBe('IEPS released from ieps_trasladado_no_cobrado on cheque CH-1 cashed 2026-05-04 - Invoice F-1');
  });
});
