import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// `currentTenant` lo usa report-service para resolver el inquilino de una
// política sin una segunda consulta. Devuelve un inquilino fijo: aquí no se
// prueba RLS, se prueba la balanza.
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));

// El origen del saldo inicial también sale del panel. Se sustituye por el
// lector, no por el valor, para poder afirmar CON QUÉ CLAVE se lee: una
// política sin lector es una pregunta que no cambia nada.
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

// El criterio de los asientos de cierre lo decide una política, y leerla es un
// viaje a la base. Se sustituye por su valor POR OMISIÓN —el estado de
// resultados los excluye, la balanza los incluye— para que estas pruebas sigan
// contando consultas de informe y no de panel. `predicadoSinCierre` se deja
// REAL: es el SQL que las aserciones de abajo comprueban.
vi.mock('../../../src/services/reporting/criterio-cierre.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-cierre.js')>();
  return {
    ...actual,
    criterioDeCierreEnInformes: vi.fn(async () => ({
      valor: 'estado_sin_cierre_balanza_con_cierre',
      enEstadoDeResultados: false,
      enBalanza: true,
    })),
    avisoDeCierreEnRango: vi.fn(async () => null),
  };
});

// El criterio de los asientos de cierre lo decide una política, y leerla es un
// viaje a la base. Se sustituye por su valor POR OMISIÓN —el estado de
// resultados los excluye, la balanza los incluye— para que estas pruebas sigan
// contando consultas de informe y no de panel. `predicadoSinCierre` se deja
// REAL: es el SQL que las aserciones de abajo comprueban.
vi.mock('../../../src/services/reporting/criterio-cierre.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-cierre.js')>();
  return {
    ...actual,
    criterioDeCierreEnInformes: vi.fn(async () => ({
      valor: 'estado_sin_cierre_balanza_con_cierre',
      enEstadoDeResultados: false,
      enBalanza: true,
    })),
    avisoDeCierreEnRango: vi.fn(async () => null),
  };
});

// T13 · El criterio de las cuentas archivadas también sale del panel, y
// leerlo es otro viaje a la base. Se sustituye por su valor POR OMISIÓN
// —«retirar la archivada que no lleva nada»— para que estas pruebas sigan
// contando consultas de informe y no de panel. `predicadoDeCuentaEnBalanza`
// se deja REAL: es el SQL que las aserciones de abajo comprueban.
vi.mock('../../../src/services/reporting/criterio-archivadas.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-archivadas.js')>();
  return {
    ...actual,
    criterioDeCuentasArchivadas: vi.fn(async () => ({
      valor: 'retirar_cuando_no_tiene_nada',
      retirarSinCifras: true,
    })),
  };
});

import {
  resolvePeriodRange,
  queryTrialBalanceRows,
  queryAccumulatedBalances,
  queryAccountBalance,
  queryEntryMovementsOnAccount,
  totalTrialBalance,
  getTrialBalance,
  queryAccountAncestry,
  queryLedgerNetsWithoutReversalPairs,
  queryInvoiceEntryNetOnAccount,
  queryHeldNoteIvaByCashedReceipt,
  queryOpenInvoicedAdvance,
  queryIssuedInvoiceVatTaken,
  queryVatOvercreditBills,
  postedBalanceOnAccountSql,
  queryPostedLinesOnAccount,
  queryEntriesMovingAccounts,
  queryEntriesNetOnAccounts,
  queryWithholdingNetByEntry,
  queryBalanceSheetRows,
  buildBalanceSheetSection,
  getBalanceSheet,
  queryUnclosedEarnings,
  queryIncomeStatementRows,
  queryPeriodMovementByAccount,
  queryEntryMovementsTouching,
  queryOpeningAndMovement,
  queryEntryEffectByCounterpart,
  queryAssetDisposalMovements,
  queryForeignBalancesByAccount,
  queryRevaluationNetByAccount,
  queryIepsParkedByInvoice, queryIepsMovedForInvoice, queryIepsKeptOnAccount, queryIepsTakenByRows, queryReceivedIepsParkedByBill,
  queryBankBookBalanceAsOf,
  queryFeeVatParked,
  queryBankFeeVatEntriesInRange,
  queryIssuedCreditNoteEntriesInRange,
  buildIncomeStatementSection,
  getIncomeStatement,
  queryLedgerRows,
  countLedgerRows,
  getGeneralLedger,
  queryAgedReceivableRows,
  queryAgedPayableRows,
  getAgedReceivables,
  getAgedPayables,
  totalAging,
  bookAmountDueSql,
  getPeriodMovementByAccountType,
} from '../../../src/services/reporting/report-service.js';
import { query, currentTenant } from '../../../src/database/connection.js';
import { amountDueAsOfSql, voidedAfterSql } from '../../../src/services/ar/customer-service.js';
import { billAmountDueAsOfSql } from '../../../src/services/ap/bill-amount-due-as-of.js';
import { sqlKeepsMexicanBooks } from '../../../src/services/jurisdiction/jurisdiction.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { avisoDeCierreEnRango, criterioDeCierreEnInformes, predicadoSinCierre } from '../../../src/services/reporting/criterio-cierre.js';
import { criterioDeCuentasArchivadas } from '../../../src/services/reporting/criterio-archivadas.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { minorUnitDecimalsSql } from '../../../src/services/fx/conversion.js';

const mockQuery = query as unknown as Mock;
const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

beforeEach(() => mockQuery.mockReset());

const sql = (call: number) => String(mockQuery.mock.calls[call][0]).replace(/\s+/g, ' ');
const params = (call: number) => mockQuery.mock.calls[call][1];

/** A trial-balance row shaped the way Postgres hands it back: money as strings. */
const tbRow = (code: string, debit: string, credit: string) => ({
  account_id: `id-${code}`,
  account_code: code,
  account_name: `Account ${code}`,
  account_type: 'asset',
  debit_total: debit,
  credit_total: credit,
  ending_balance: String(Number(debit) - Number(credit)),
});

// ============================================================
// The properties worth pinning are the ones that produce a WRONG
// NUMBER when they break, not the ones that produce an error.
// ============================================================

describe('the (jel JOIN je) pair — the defect that must never come back', () => {
  it.each([
    ['trial balance', () => queryTrialBalanceRows(ENTITY)],
    ['balance sheet', () => queryBalanceSheetRows(ENTITY, '2026-12-31')],
    ['income statement', () => queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31' })],
  ])('%s pre-filters the join instead of chaining two LEFT JOINs', async (_name, run) => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await run();
    // The pair is parenthesized and the status predicate lives INSIDE it.
    expect(sql(0)).toMatch(
      /LEFT JOIN \(journal_entry_lines jel JOIN journal_entries je ON je\.id = jel\.journal_entry_id AND je\.status = 'posted'/
    );
    // A second, chained LEFT JOIN onto journal_entries would let draft and
    // void lines survive the failed predicate and be summed.
    expect(sql(0)).not.toMatch(/LEFT JOIN journal_entries/);
  });
});

describe('queryTrialBalanceRows on the caller\'s transaction (MNE-001-058)', () => {
  it('reads on the client it is given, and passes it to both panel readers, never the pool', async () => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [tbRow('1146', '10', '0')] });
    const client = { query: clientQuery } as unknown as import('pg').PoolClient;
    const rows = await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-05-01', untilDate: '2026-05-31' }, client);
    expect(rows).toHaveLength(1);
    expect(clientQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(criterioDeCierreEnInformes).toHaveBeenLastCalledWith(ENTITY, client);
    expect(criterioDeCuentasArchivadas).toHaveBeenLastCalledWith(ENTITY, client);
  });
});

describe('queryTrialBalanceRows', () => {
  // ══════════════════════════════════════════════════════════
  // T13 · ESTA PRUEBA AFIRMABA EL DEFECTO. Se reescribe, no se borra.
  //
  // Decía «scopes to the entity and to active accounts» y exigía, literal,
  // `WHERE a.entity_id = $1 AND a.is_active = true`. Su gemela de más abajo
  // —«keeps a retired account that still carries a balance»— exigía lo
  // CONTRARIO para el balance general. Entre las dos no describían un
  // criterio: describían una asimetría, y la sostenían en verde.
  //
  // Lo que esa asimetría costaba, medido: archivar sólo exige saldo de por
  // vida cero, que es exactamente lo que tiene una cuenta de resultados
  // barrida por el cierre. Así que `account archive 4100` pasaba sin
  // `--force` y el estado de resultados de un ejercicio FIRMADO pasaba de
  // Revenue 10 000 a 0.0000 —la utilidad de 6 000 a una pérdida de 4 000—
  // mientras el balance general al 31-dic seguía cuadrando. Ningún control
  // avisaba, y esta prueba estaba en verde durante todo el trayecto.
  //
  // Lo que se afirma ahora es la regla única: el informe enseña la cuenta que
  // lleva algo EN SU PERIODO. `is_active` no puede tapar dinero; sólo decide
  // el renglón vacío, y eso es lo que el panel bifurca.
  // ══════════════════════════════════════════════════════════
  it('acota a la entidad, y `is_active` deja de poder tapar una cuenta con movimiento', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY);
    // La cuenta VIVA entra siempre —la balanza conserva a propósito las que
    // no se movieron—; la ARCHIVADA entra cuando el mayor la respalda.
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1 AND \(a\.is_active = true OR EXISTS \(/);
    // El `OR` es todo el arreglo. Convertido en `AND` se pierden las dos
    // propiedades a la vez, así que se afirma que NO es un `AND`.
    expect(sql(0)).not.toMatch(/a\.is_active = true AND EXISTS/);
    // Y el rescate mira el MAYOR, no el saldo: una cuenta con 100 al debe y
    // 100 al haber tiene saldo cero y SÍ se movió.
    expect(sql(0)).toMatch(
      /EXISTS \(SELECT 1 FROM journal_entry_lines arch_jel JOIN journal_entries arch_je ON arch_je\.id = arch_jel\.journal_entry_id WHERE arch_jel\.account_id = a\.id AND arch_je\.status = 'posted'\)/
    );
    // Sin tope no hay parámetro nuevo: el rescate reaprovecha el `$n` del
    // informe en vez de duplicar el corte.
    expect(params(0)).toEqual([ENTITY]);
  });

  it('el rescate de la archivada usa EL MISMO $n del corte, no una copia', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { asOfDate: '2026-12-31' });
    // `$2` aparece dos veces —el recorte del movimiento y el tope del
    // rescate— y los parámetros siguen siendo dos. Un tercer parámetro con la
    // misma fecha sería una copia que un día se puede mover sola.
    expect(sql(0)).toMatch(/AND je\.entry_date <= \$2/);
    expect(sql(0)).toMatch(/AND arch_je\.entry_date <= \$2\)\)/);
    expect(params(0)).toEqual([ENTITY, '2026-12-31']);
  });

  it('con periodo fiscal, el tope del rescate es la FECHA FIN de ese periodo', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { fiscalPeriodId: 'fp-3' });
    // El movimiento se recorta por `fiscal_period_id` y el arrastre por fecha:
    // el rescate tiene que traducir el periodo a su corte, o una archivada con
    // saldo arrastrado se caería de la balanza y con ella su SaldoIni.
    expect(sql(0)).toMatch(
      /AND arch_je\.entry_date <= \(SELECT fp\.end_date FROM fiscal_periods fp WHERE fp\.id = \$2\)/
    );
    expect(params(0)).toEqual([ENTITY, 'fp-3']);
  });

  it('`sinceDate` a solas NO hace de tope: es cota inferior, y borraría el arrastre', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-03-01' });
    expect(sql(0)).toMatch(/AND je\.entry_date >= \$2/);
    expect(sql(0)).toMatch(/AND arch_je\.status = 'posted'\)\)/);
    expect(sql(0)).not.toMatch(/arch_je\.entry_date/);
  });

  it('EN CRUDO no hay criterio de catálogo: el cotejo ve todas las cuentas', async () => {
    // LA AFIRMACIÓN QUE ESTABA AQUÍ ERA FALSA, Y MEDIDA AL REVÉS. Decía «las
    // materializadas materializan TODO lo posteado»; no lo hacían: las dos
    // filtraban `a.is_active = true` (comprobado con `SELECT definition FROM
    // pg_matviews`). Dejar el mayor sin predicado contra unas vistas que sí
    // filtraban no quitaba una deriva inventada: la INTRODUCÍA, permanente,
    // en cualquier entidad con una cuenta archivada con movimiento, y
    // `report view show` pedía para siempre un «rebuild» que no arreglaba nada.
    //
    // Ahora es cierto, porque la migración 071 alinea las vistas con la regla:
    // los dos lados del cotejo leen el mismo juego de cuentas.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { ignoreClosingPolicy: true });
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1 GROUP BY/);
    expect(sql(0)).not.toMatch(/is_active/);
  });

  it('leaves the closing entries out for a tax figure, even when the panel keeps them (MNE-001-059)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-01-01', untilDate: '2026-12-31' });
    expect(sql(0)).not.toMatch(/entry_type = 'closing'/);
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-01-01', untilDate: '2026-12-31', excludeClosingEntries: true });
    expect(sql(1)).toMatch(/AND NOT \(je\.entry_type = 'closing'/);
  });

  it('leaves every reversed entry and every reversal out when asked (MNE-001-849)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-01-01', untilDate: '2026-12-31' });
    expect(sql(0)).not.toMatch(/reversed_by_entry_id/);
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-01-01', untilDate: '2026-12-31', excludeReversedPairs: true });
    expect(sql(1)).toMatch(/je\.status = 'posted' AND je\.entry_date >= \$2 AND je\.entry_date <= \$3 AND je\.reversed_by_entry_id IS NULL AND NOT je\.is_reversal\)/);
  });

  it('keeps zero-activity accounts: a missing row is not a zero balance', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY);
    expect(sql(0)).not.toMatch(/HAVING/);
  });

  it('filters by fiscal period id, inside the join', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { fiscalPeriodId: 'fp-1' });
    expect(sql(0)).toMatch(/je\.status = 'posted' AND je\.fiscal_period_id = \$2\)/);
    expect(params(0)).toEqual([ENTITY, 'fp-1']);
  });

  it('omits the level filter entirely when no level was asked for', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, {});
    expect(sql(0)).not.toMatch(/account_level/);
  });

  it('lets a date range replace the as-of cutoff for period activity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { sinceDate: '2026-01-01', untilDate: '2026-03-31' });
    expect(sql(0)).toMatch(/AND je\.entry_date >= \$2 AND je\.entry_date <= \$3\)/);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-03-31']);
  });

  it('prefers the fiscal period over the dates when both arrive', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryTrialBalanceRows(ENTITY, { fiscalPeriodId: 'fp-1', asOfDate: '2026-06-30', sinceDate: '2026-01-01' });
    expect(params(0)).toEqual([ENTITY, 'fp-1']);
  });
});

describe('totalTrialBalance — the footing', () => {
  it('adds money with Decimal, so a cent never evaporates', () => {
    const rows = Array.from({ length: 10 }, () => ({ debit_total: '0.10', credit_total: '0.10' }));
    const totals = totalTrialBalance(rows);
    // 0.1 * 10 in binary floating point is 0.9999999999999999.
    expect(totals.total_debits).toBe('1.0000');
    expect(totals.is_balanced).toBe(true);
  });

  it('returns strings, never numbers', () => {
    const totals = totalTrialBalance([{ debit_total: '5', credit_total: '5' }]);
    expect(typeof totals.total_debits).toBe('string');
    expect(typeof totals.total_credits).toBe('string');
  });

  it('tolerates a cent and refuses two', () => {
    expect(totalTrialBalance([{ debit_total: '100.01', credit_total: '100.00' }]).is_balanced).toBe(true);
    expect(totalTrialBalance([{ debit_total: '100.02', credit_total: '100.00' }]).is_balanced).toBe(false);
  });

  it('honours the caller scale, so the agent can round without the API doing so', () => {
    expect(totalTrialBalance([{ debit_total: '1.5', credit_total: '1.5' }], 2).total_debits).toBe('1.50');
  });
});

describe('getTrialBalance — truncation must never change the answer', () => {
  it('foots over EVERY account and pages only what is displayed', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [tbRow('1000', '100', '0'), tbRow('2000', '0', '60'), tbRow('3000', '0', '40')],
    });
    const report = await getTrialBalance(ENTITY, { limit: 1 });
    expect(report.rows).toHaveLength(1);
    // total is what makes render() announce the cut instead of lying.
    expect(report.total).toBe(3);
    // The footing covers all three rows, not the single displayed one.
    expect(report.totals.total_debits).toBe('100.0000');
    expect(report.totals.total_credits).toBe('100.0000');
    expect(report.totals.is_balanced).toBe(true);
  });

  it('offsets without losing the total', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [tbRow('1000', '10', '0'), tbRow('2000', '20', '0'), tbRow('3000', '30', '0')],
    });
    const report = await getTrialBalance(ENTITY, { limit: 1, offset: 1 });
    expect(report.rows[0].account_code).toBe('2000');
    expect(report.total).toBe(3);
  });

  it('excludeZero drops zero-balance accounts and the total follows', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [tbRow('1000', '100', '0'), tbRow('1500', '0', '0'), tbRow('2000', '0', '100')],
    });
    const report = await getTrialBalance(ENTITY, { excludeZero: true });
    expect(report.rows.map((r) => r.account_code)).toEqual(['1000', '2000']);
    expect(report.total).toBe(2);
  });

  it('returns every account when no limit is given: a statement is not a page', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1000', '1', '0'), tbRow('2000', '0', '1')] });
    const report = await getTrialBalance(ENTITY);
    expect(report.rows).toHaveLength(2);
    expect(report.total).toBe(2);
  });
});

// ============================================================
// F07a · LA CUARTA COLUMNA
//
// Lo que se fija aquí es la ARITMÉTICA y la forma de las consultas. Que las
// cifras sean las del mayor lo sostiene
// tests/integration/f07a-balanza-de-cuatro-columnas.int.spec.ts, contra
// Postgres: con un arnés que fabrica las filas, un saldo inicial derivado del
// mayor no se puede demostrar —sólo se puede reproducir la resta—.
// ============================================================

/** Una fila del índice de acumulados, tal y como la devuelve Postgres. */
const accRow = (code: string, balance: string) => ({ account_id: `id-${code}`, balance });

const DERIVAR = {
  key: 'anexo24_balanza_saldo_inicial',
  value: 'derivar_del_mayor',
  defined: false,
  question: '',
  rationale: null,
  // J0.2: la respuesta dice ahora de qué jurisdicción es. Null = universal:
  // this key declares no default by jurisdiction (MNE-001-324).
  jurisdiction: null,
  link: 'universal_default' as const,
};

describe('queryAccumulatedBalances — la suma del mayor para TODAS las cuentas', () => {
  beforeEach(() => vi.mocked(criterioDeCierreEnInformes).mockClear());

  it('el inicial es ESTRICTAMENTE anterior al corte y el final lo incluye', async () => {
    // La diferencia entre `<` y `<=` es el movimiento del propio periodo
    // contado dentro de su saldo inicial.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-03-01', inclusive: false });
    expect(sql(0)).toMatch(/AND je\.entry_date < \$2/);
    expect(params(0)).toEqual([ENTITY, '2026-03-01']);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-03-31', inclusive: true });
    expect(sql(1)).toMatch(/AND je\.entry_date <= \$2/);
  });

  it('with a period, a shared day is ordered by period: earlier ones join the beginning, later ones leave the end', async () => {
    // December 31 is December's and period 13's (#304). By date alone the
    // closing balance missed December's last day in SaldoIni, and December
    // generated after the close counted the close in SaldoFin.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-12-31', inclusive: false, periodId: 'p13' });
    expect(sql(0)).toMatch(/AND \(je\.entry_date < \$2 OR EXISTS \(SELECT 1 FROM fiscal_periods own JOIN fiscal_periods cut ON cut\.id = \$3/);
    expect(sql(0)).toMatch(/own\.period_number < cut\.period_number/);
    expect(params(0)).toEqual([ENTITY, '2026-12-31', 'p13']);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-12-31', inclusive: true, periodId: 'p12' });
    expect(sql(1)).toMatch(/AND je\.entry_date <= \$2 AND NOT EXISTS/);
    expect(sql(1)).toMatch(/own\.period_number > cut\.period_number/);
    // Only on the year's last day, and only when both periods contain it: an
    // adjustment period overlapping a mid-year month, or an entry dated
    // outside its own period, is still read by its date and still reported.
    expect(sql(1)).toMatch(/JOIN fiscal_years fy ON fy\.id = cut\.fiscal_year_id WHERE own\.id = je\.fiscal_period_id AND je\.entry_date = fy\.end_date/);
    expect(sql(1)).toMatch(/je\.entry_date BETWEEN own\.start_date AND own\.end_date AND je\.entry_date BETWEEN cut\.start_date AND cut\.end_date/);
  });

  it('sin corte suma la historia posteada entera', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { inclusive: true });
    expect(sql(0)).not.toMatch(/entry_date/);
    expect(params(0)).toEqual([ENTITY]);
  });

  it('acota por entidad DENTRO del SQL y sólo cuenta lo posteado', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-03-01', inclusive: false });
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1/);
    expect(sql(0)).toMatch(/je\.status = 'posted'/);
    expect(sql(0)).toMatch(/GROUP BY jel\.account_id/);
  });

  it('lleva el mismo criterio de asientos de cierre que la balanza', async () => {
    // Las tres columnas tienen que hablar del mismo libro: un inicial que
    // cuenta el cierre del ejercicio dentro de una balanza que no lo cuenta
    // arrastra al mes de enero el ejercicio ya barrido.
    vi.mocked(criterioDeCierreEnInformes).mockResolvedValueOnce({
      valor: 'excluir_siempre',
      enEstadoDeResultados: false,
      enBalanza: false,
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { date: '2026-03-01', inclusive: false });
    expect(sql(0)).toMatch(/AND NOT \(je\.entry_type = 'closing'/);
  });

  it('y el cotejo de las vistas lo puede saltar, como en la balanza', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(ENTITY, { inclusive: true }, { ignoreClosingPolicy: true });
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
    expect(sql(0)).not.toMatch(/entry_type/);
  });
});

describe('queryAccountBalance — one account, raw, on the caller connection', () => {
  beforeEach(() => vi.mocked(criterioDeCierreEnInformes).mockClear());

  it('narrows the accumulated query to the account and never reads the panel', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ account_id: 'acc-1', balance: '1500.0000' }] });
    const balance = await queryAccountBalance(ENTITY, 'acc-1');
    expect(balance.toFixed(4)).toBe('1500.0000');
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1 AND a\.id = \$2 GROUP BY jel\.account_id/);
    expect(sql(0)).not.toMatch(/entry_date|entry_type/);
    expect(params(0)).toEqual([ENTITY, 'acc-1']);
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
  });

  it('reads an account without lines as zero', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await queryAccountBalance(ENTITY, 'acc-1')).toFixed(4)).toBe('0.0000');
  });

  it('runs on the given transaction client instead of the pool', async () => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [{ account_id: 'acc-1', balance: '7.5000' }] });
    const balance = await queryAccountBalance(ENTITY, 'acc-1', { query: clientQuery } as never);
    expect(balance.toFixed(4)).toBe('7.5000');
    expect(clientQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('bounds the entity on the entry side too, not only on the account', async () => {
    // Review of #522: a line whose account belongs to the entity but whose
    // entry belongs to another must not count — the same bound the per-entry
    // list applies, so a balance and the list that explains it agree.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccountBalance(ENTITY, 'acc-1');
    expect(sql(0)).toMatch(/ON je\.id = jel\.journal_entry_id AND je\.entity_id = \$1 AND je\.status = 'posted'/);
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1/);
  });

  it('refuses a transaction client when the panel would be read outside it', async () => {
    const clientQuery = vi.fn();
    await expect(
      queryAccumulatedBalances(ENTITY, { inclusive: true }, { client: { query: clientQuery } as never })
    ).rejects.toThrow(/ignoreClosingPolicy/);
    expect(clientQuery).not.toHaveBeenCalled();
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
  });

  it('keeps the account filter after the date and period parameters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(
      ENTITY,
      { date: '2026-12-31', inclusive: true, periodId: 'p12' },
      { ignoreClosingPolicy: true, accountId: 'acc-1' }
    );
    expect(sql(0)).toMatch(/AND a\.id = \$4/);
    expect(params(0)).toEqual([ENTITY, '2026-12-31', 'p12', 'acc-1']);
  });

  it('narrows to a set of accounts after the cut, on the caller client (MNE-001-436)', async () => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [] });
    await queryAccumulatedBalances(
      ENTITY,
      { date: '2026-01-31', inclusive: true },
      { ignoreClosingPolicy: true, accountIds: ['acc-1220', 'acc-1230'], client: { query: clientQuery } as never }
    );
    const text = String(clientQuery.mock.calls[0][0]).replace(/\s+/g, ' ');
    expect(text).toMatch(/AND je\.entry_date <= \$2/);
    expect(text).toMatch(/WHERE a\.entity_id = \$1 AND a\.id = ANY\(\$3::uuid\[\]\) GROUP BY jel\.account_id/);
    expect(clientQuery.mock.calls[0][1]).toEqual([ENTITY, '2026-01-31', ['acc-1220', 'acc-1230']]);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('queryEntryMovementsOnAccount — one account, entry by entry', () => {
  it('without filters: posted entries of the account, scoped in the SQL, oldest first', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1');
    expect(sql(0)).toMatch(/JOIN accounts a ON a\.id = jel\.account_id AND a\.entity_id = \$1 WHERE je\.entity_id = \$1 AND je\.status = 'posted' AND jel\.account_id = \$2 GROUP BY/);
    expect(sql(0)).toMatch(/SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\)::text AS amount/);
    expect(sql(0)).not.toMatch(/HAVING|LIMIT|reverses_entry_id/);
    expect(sql(0)).toMatch(/ORDER BY je\.entry_date ASC, je\.entry_number ASC/);
    expect(params(0)).toEqual([ENTITY, 'acc-1']);
  });

  it('excluding source types also excludes the reversals of those entries', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { excludeSourceTypes: ['invoice'], order: 'newest', limit: 50 });
    expect(sql(0)).toMatch(/AND \(je\.source_type IS NULL OR NOT \(je\.source_type = ANY\(\$3::text\[\]\)\)\)/);
    expect(sql(0)).toMatch(/WHERE orig\.id = je\.reverses_entry_id AND orig\.entity_id = je\.entity_id AND orig\.source_type = ANY\(\$3::text\[\]\)/);
    expect(sql(0)).toMatch(/ORDER BY je\.entry_date DESC, je\.entry_number DESC LIMIT \$4/);
    expect(params(0)).toEqual([ENTITY, 'acc-1', ['invoice'], 50]);
  });

  it('excludes entries by id and keeps only net debits', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ journal_entry_id: 'je-1', amount: '10.0000' }] });
    const rows = await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { excludeEntryIds: ['je-0'], netDebitsOnly: true });
    expect(rows).toEqual([{ journal_entry_id: 'je-1', amount: '10.0000' }]);
    expect(sql(0)).toMatch(/AND NOT \(je\.id = ANY\(\$3::uuid\[\]\)\)/);
    expect(sql(0)).toMatch(/HAVING SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\) > 0/);
    expect(params(0)).toEqual([ENTITY, 'acc-1', ['je-0']]);
  });

  it('cuts by date after the other filters, so the limit keeps the last placeholder (MNE-001-435)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', {
      excludeSourceTypes: ['bill'],
      excludeEntryIds: ['je-0'],
      asOf: '2026-03-31',
      order: 'newest',
      limit: 200,
    });
    expect(sql(0)).toMatch(/AND NOT \(je\.id = ANY\(\$4::uuid\[\]\)\) AND je\.entry_date <= \$5::date GROUP BY/);
    expect(sql(0)).toMatch(/ORDER BY je\.entry_date DESC, je\.entry_number DESC LIMIT \$6/);
    expect(params(0)).toEqual([ENTITY, 'acc-1', ['bill'], ['je-0'], '2026-03-31', 200]);
  });

  it('reads only the named entries when asked (MNE-001-435)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { entryIds: ['je-a', 'je-b'] });
    expect(sql(0)).toMatch(/AND jel\.account_id = \$2 AND je\.id = ANY\(\$3::uuid\[\]\) GROUP BY/);
    expect(params(0)).toEqual([ENTITY, 'acc-1', ['je-a', 'je-b']]);
  });

  it('carries the creator and the total and count over every row, not over the page (MNE-001-435)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { limit: 2 });
    expect(sql(0)).toMatch(/je\.created_by::text AS created_by/);
    expect(sql(0)).toMatch(
      /\(SUM\(SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\)\) OVER \(\)\)::text AS total_amount/
    );
    expect(sql(0)).toMatch(/\(COUNT\(\*\) OVER \(\)\)::int AS total_entries/);
    expect(sql(0)).toMatch(/GROUP BY je\.id, je\.entry_number, je\.entry_date, je\.description, je\.created_by/);
  });

  it('keeps only the named source types and the entries that reverse them (MNE-001-436)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { onlySourceTypes: ['fx_revaluation'] });
    expect(sql(0)).toMatch(
      /AND jel\.account_id = \$2 AND \(je\.source_type = ANY\(\$3::text\[\]\) OR EXISTS \( SELECT 1 FROM journal_entries orig WHERE orig\.id = je\.reverses_entry_id AND orig\.entity_id = je\.entity_id AND orig\.source_type = ANY\(\$3::text\[\]\)\)\) GROUP BY/
    );
    expect(params(0)).toEqual([ENTITY, 'acc-1', ['fx_revaluation']]);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { onlySourceTypes: ['fx_revaluation'], asOf: '2026-03-31' });
    expect(sql(1)).toMatch(/orig\.source_type = ANY\(\$3::text\[\]\)\)\) AND je\.entry_date <= \$4::date GROUP BY/);
    expect(params(1)).toEqual([ENTITY, 'acc-1', ['fx_revaluation'], '2026-03-31']);
  });

  it("runs on the caller's transaction client when given one, with the same SQL (MNE-001-437)", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { entryIds: ['je-a'] });
    const pooled = sql(0);
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ journal_entry_id: 'je-a', amount: '16.0000' }] }) };
    const rows = await queryEntryMovementsOnAccount(ENTITY, 'acc-1', { entryIds: ['je-a'], client: client as never });
    expect(rows).toEqual([{ journal_entry_id: 'je-a', amount: '16.0000' }]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(String(client.query.mock.calls[0][0]).replace(/\s+/g, ' ')).toBe(pooled);
    expect(client.query.mock.calls[0][1]).toEqual([ENTITY, 'acc-1', ['je-a']]);
  });
});

describe('getTrialBalance — el saldo inicial que el Anexo 24 exige', () => {
  beforeEach(() => {
    vi.mocked(getPolicy).mockReset();
    vi.mocked(getPolicy).mockResolvedValue(DERIVAR);
    vi.mocked(criterioDeCierreEnInformes).mockClear();
  });

  /** El guion de consultas de una balanza por rango de fechas. */
  const conRango = (opts: {
    filas: ReturnType<typeof tbRow>[];
    previo?: { period_name: string; status: string } | null;
    iniciales?: ReturnType<typeof accRow>[];
    finales?: ReturnType<typeof accRow>[];
  }) => {
    mockQuery.mockResolvedValueOnce({ rows: opts.filas });
    mockQuery.mockResolvedValueOnce({ rows: opts.previo ? [opts.previo] : [] });
    mockQuery.mockResolvedValueOnce({ rows: opts.iniciales ?? [] });
    mockQuery.mockResolvedValueOnce({ rows: opts.finales ?? [] });
  };

  const MARZO = { sinceDate: '2026-03-01', untilDate: '2026-03-31' };

  it('una balanza sin un ANTES no inventa la columna: se queda en tres', async () => {
    // `asOfDate` y la historia completa arrancan en el origen de los libros.
    // Una columna de ceros ahí se leería como arrastre, y además costaría dos
    // consultas por informe a las superficies que hoy hacen una.
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '100', '0')] });
    const report = await getTrialBalance(ENTITY, { asOfDate: '2026-06-30' });
    expect(report.inicial).toBeUndefined();
    expect(report.rows[0].beginning_balance).toBeUndefined();
    expect(mockQuery.mock.calls).toHaveLength(1);
  });

  it('la balanza de un rango publica SaldoIni y SaldoFin, y cuadra', async () => {
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [accRow('1120', '100')],
      finales: [accRow('1120', '120')],
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    const fila = report.rows[0];
    expect(fila.beginning_balance).toBe('100.0000');
    expect(fila.debit_total).toBe('30');
    expect(fila.credit_total).toBe('10');
    expect(fila.final_balance).toBe('120.0000');
    expect(fila.cuadra).toBe(true);
    expect(report.inicial!.descuadres).toEqual([]);
    // Y `ending_balance` sigue siendo lo que era: el movimiento neto del rango.
    expect(fila.ending_balance).toBe('20');
  });

  // MNE-001-777: the rows, the opening and the closing balances and the notice read it once each before.
  it('reads the closing criterion once and hands it to the rows, both balances and the notice', async () => {
    vi.mocked(avisoDeCierreEnRango).mockClear();
    conRango({ filas: [tbRow('1120', '30', '10')], previo: null });
    await getTrialBalance(ENTITY, MARZO);
    expect(criterioDeCierreEnInformes).toHaveBeenCalledTimes(1);
    const read: unknown = await vi.mocked(criterioDeCierreEnInformes).mock.results[0].value;
    expect(vi.mocked(avisoDeCierreEnRango).mock.calls).toEqual([[ENTITY, MARZO, 'trial-balance', read]]);
  });

  it('with the policy ignored, only the notice reads it, as before', async () => {
    vi.mocked(avisoDeCierreEnRango).mockClear();
    conRango({ filas: [tbRow('1120', '30', '10')], previo: null });
    await getTrialBalance(ENTITY, { ...MARZO, ignoreClosingPolicy: true });
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
    expect(vi.mocked(avisoDeCierreEnRango).mock.calls[0][3]).toBeUndefined();
  });

  it('el SaldoFin se pide aparte: no se recompone, y por eso puede acusar', async () => {
    // Escrito como inicial + debe − haber, el recálculo del SAT saldría bien
    // SIEMPRE. Aquí el mayor dice otra cosa y la cuenta se señala en vez de
    // absorberse.
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [accRow('1120', '100')],
      finales: [accRow('1120', '999')],
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    expect(report.rows[0].final_balance).toBe('999.0000');
    expect(report.rows[0].cuadra).toBe(false);
    expect(report.inicial!.descuadres).toEqual([
      {
        account_id: 'id-1120',
        account_code: '1120',
        esperado: '120.0000',
        obtenido: '999.0000',
        diferencia: '-879.0000',
      },
    ]);
    expect(report.inicial!.note).toMatch(/1 account\(s\) fail SaldoIni \+ Debe − Haber = SaldoFin/);
  });

  it('la cuenta que no aparece en el acumulado vale cero, no desaparece', async () => {
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [],
      finales: [accRow('1120', '20')],
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    expect(report.rows[0].beginning_balance).toBe('0.0000');
    expect(report.rows[0].cuadra).toBe(true);
  });

  it('el dinero sale como cadena de cuatro decimales, nunca como número', async () => {
    conRango({
      filas: [tbRow('1120', '0.1', '0')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [accRow('1120', '0.2')],
      finales: [accRow('1120', '0.3')],
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    expect(typeof report.rows[0].beginning_balance).toBe('string');
    expect(report.rows[0].beginning_balance).toBe('0.2000');
    // 0.2 + 0.1 en coma flotante es 0.30000000000000004: con Decimal cuadra.
    expect(report.rows[0].cuadra).toBe(true);
  });

  it('FIRME lo jura el periodo ANTERIOR, no el consultado', async () => {
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: { period_name: 'Periodo 2/2026', status: 'open' },
      iniciales: [accRow('1120', '100')],
      finales: [accRow('1120', '120')],
    });
    const abierto = await getTrialBalance(ENTITY, MARZO);
    expect(abierto.inicial!.firme).toBe(false);
    expect(abierto.inicial!.periodo_anterior).toEqual({
      period_name: 'Periodo 2/2026',
      status: 'open',
    });
    // Calculable y no firme: la cifra existe y todavía puede cambiar. Decirlo
    // es la mitad del trabajo, porque esto se firma.
    expect(abierto.inicial!.note).toMatch(/derived from the ledger/);
    expect(abierto.inicial!.note).toMatch(/NOT firm/);

    mockQuery.mockReset();
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [accRow('1120', '100')],
      finales: [accRow('1120', '120')],
    });
    const cerrado = await getTrialBalance(ENTITY, MARZO);
    expect(cerrado.inicial!.firme).toBe(true);
    expect(cerrado.inicial!.note).toMatch(/Firm: Periodo 2\/2026 is hard_close/);
  });

  it('sin periodo anterior el inicial debería ser cero, y si no lo es lo dice', async () => {
    conRango({
      filas: [tbRow('1120', '30', '10')],
      previo: null,
      iniciales: [accRow('1120', '100')],
      finales: [accRow('1120', '120')],
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    expect(report.inicial!.firme).toBe(false);
    expect(report.inicial!.periodo_anterior).toBeNull();
    expect(report.inicial!.note).toMatch(/No earlier fiscal period/);
    expect(report.inicial!.note).toMatch(/1 account\(s\) already carry a balance/);
  });

  it('el periodo fiscal fecha la balanza con su propio rango, y acotado a la entidad', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '30', '10')] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'fp-3', period_name: 'Periodo 3/2026', start_date: '2026-03-01', end_date: '2026-03-31' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ period_name: 'Periodo 2/2026', status: 'hard_close' }] });
    mockQuery.mockResolvedValueOnce({ rows: [accRow('1120', '100')] });
    mockQuery.mockResolvedValueOnce({ rows: [accRow('1120', '120')] });

    const report = await getTrialBalance(ENTITY, { fiscalPeriodId: 'fp-3' });
    // Un id de periodo de OTRA entidad no puede fechar esta balanza.
    expect(sql(1)).toMatch(/FROM fiscal_periods WHERE id = \$1 AND entity_id = \$2/);
    expect(params(1)).toEqual(['fp-3', ENTITY]);
    // Both cuts carry the period: on a day two periods share, the order of
    // the books decides which side of the cut an entry falls (#304).
    expect(params(3)).toEqual([ENTITY, '2026-03-01', 'fp-3']); // inicial: antes del día 1
    expect(params(4)).toEqual([ENTITY, '2026-03-31', 'fp-3']); // final: hasta el último
    expect(report.inicial!.desde).toBe('2026-03-01');
  });

  it('un periodo que no es de esta entidad no produce saldo inicial ninguno', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '0', '0')] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const report = await getTrialBalance(ENTITY, { fiscalPeriodId: 'de-otra-entidad' });
    expect(report.inicial).toBeUndefined();
    expect(mockQuery.mock.calls).toHaveLength(2);
  });

  it('--exclude-zero ya no tira la cuenta que arrastra saldo sin haberse movido', async () => {
    // Es justo la cuenta que el Anexo 24 necesita: el SAT recalcula sobre su
    // SaldoIni. Filtrando por el movimiento —que es cero— desaparecía.
    conRango({
      filas: [tbRow('1120', '0', '0'), tbRow('1130', '0', '0')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
      iniciales: [accRow('1120', '500')],
      finales: [accRow('1120', '500')],
    });
    const report = await getTrialBalance(ENTITY, { ...MARZO, excludeZero: true });
    expect(report.rows.map((r) => r.account_code)).toEqual(['1120']);
    expect(report.total).toBe(1);
  });

  it('lee la política del panel con su clave literal', async () => {
    conRango({
      filas: [tbRow('1120', '0', '0')],
      previo: { period_name: 'Periodo 2/2026', status: 'hard_close' },
    });
    const report = await getTrialBalance(ENTITY, MARZO);
    expect(getPolicy).toHaveBeenCalledWith(
      { tenantId: 'ten-1', entityId: ENTITY },
      'anexo24_balanza_saldo_inicial'
    );
    expect(report.inicial!.criterio).toBe('derivar_del_mayor');
    expect(report.inicial!.origen).toBe('mayor');
  });

  it('sin contexto de inquilino, lo resuelve por la entidad antes de leer el panel', async () => {
    // El CLI y el REST fijan el contexto RLS; un trabajo de fondo no. El
    // patrón de la casa es el mismo de criterio-cierre: contexto, y si no,
    // legal_entities.
    vi.mocked(currentTenant).mockReturnValueOnce(undefined);
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '0', '0')] });
    mockQuery.mockResolvedValueOnce({ rows: [{ tenant_id: 'ten-de-la-entidad' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await getTrialBalance(ENTITY, MARZO);
    expect(sql(1)).toMatch(/SELECT tenant_id FROM legal_entities WHERE id = \$1/);
    expect(getPolicy).toHaveBeenCalledWith(
      { tenantId: 'ten-de-la-entidad', entityId: ENTITY },
      'anexo24_balanza_saldo_inicial'
    );
  });

  it('una entidad sin inquilino no revienta el informe: aplica el criterio por omisión', async () => {
    // Un informe no debe morir por no poder leer una política, que es la misma
    // regla que criterio-cierre declara para el criterio del cierre.
    vi.mocked(currentTenant).mockReturnValueOnce(undefined);
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '0', '0')] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const report = await getTrialBalance(ENTITY, MARZO);
    expect(getPolicy).not.toHaveBeenCalled();
    expect(report.inicial!.criterio).toBe('derivar_del_mayor');
    expect(report.inicial!.origen).toBe('mayor');
  });

  it('exigir_cierre_duro lee el arrastre que sembró el cierre, no el mayor', async () => {
    vi.mocked(getPolicy).mockResolvedValue({ ...DERIVAR, value: 'exigir_cierre_duro' });
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '30', '10')] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'fp-3', period_name: 'Periodo 3/2026', start_date: '2026-03-01', end_date: '2026-03-31' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ period_name: 'Periodo 2/2026', status: 'hard_close' }] });
    mockQuery.mockResolvedValueOnce({ rows: [accRow('1120', '100')] });
    mockQuery.mockResolvedValueOnce({ rows: [accRow('1120', '120')] });

    const report = await getTrialBalance(ENTITY, { fiscalPeriodId: 'fp-3' });
    expect(sql(3)).toMatch(/beginning_balance::text AS balance FROM account_balances/);
    expect(params(3)).toEqual([ENTITY, 'fp-3']);
    expect(report.inicial!.origen).toBe('arrastre_del_cierre');
    expect(report.rows[0].beginning_balance).toBe('100.0000');
    expect(report.inicial!.note).toMatch(/carried forward by the hard close of Periodo 2\/2026/);
  });

  it('exigir_cierre_duro se NIEGA en vez de publicar ceros cuando no hay arrastre', async () => {
    // El criterio que el usuario eligió dice exactamente esto. La alternativa
    // —un cero— es una declaración firmada de que la empresa abrió el mes en
    // nada, y ésa es la mentira que F07a vino a quitar del suelo.
    vi.mocked(getPolicy).mockResolvedValue({ ...DERIVAR, value: 'exigir_cierre_duro' });
    mockQuery.mockResolvedValueOnce({ rows: [tbRow('1120', '30', '10')] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'fp-3', period_name: 'Periodo 3/2026', start_date: '2026-03-01', end_date: '2026-03-31' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ period_name: 'Periodo 2/2026', status: 'soft_close' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const err = await getTrialBalance(ENTITY, { fiscalPeriodId: 'fp-3' }).then(
      () => null,
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err!.message).toMatch(/anexo24_balanza_saldo_inicial.*exigir_cierre_duro/);
    expect(err!.message).toMatch(/Periodo 2\/2026 is in 'soft_close'/);
    expect((err as ValidationError).localized('es')).toMatch(/Periodo 2\/2026 está en 'soft_close'/);
    expect(err!.message).toMatch(/derivar_del_mayor/);
  });
});

describe('buildBalanceSheetSection — contra accounts NET, they do not inflate', () => {
  const rows = [
    { id: 'a', code: '1200', name: 'Equipo', account_type: 'asset', fs_category: 'fixed_assets', balance: '1000.0000' },
    { id: 'b', code: '1290', name: 'Depreciación Acumulada', account_type: 'contra_asset', fs_category: 'fixed_assets', balance: '-400.0000' },
  ];

  it('subtracts accumulated depreciation instead of adding its absolute value', () => {
    const section = buildBalanceSheetSection(rows, ['asset', 'contra_asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(section.total).toBe('600.0000');
    expect(section.subsections[0].accounts.map((a) => a.balance)).toEqual(['1000.0000', '-400.0000']);
  });

  it('flips the sign for credit-natural sections rather than taking abs()', () => {
    const liabilities = [
      { id: 'c', code: '2110', name: 'Proveedores', account_type: 'liability', fs_category: 'current_liabilities', balance: '-16008.0000' },
    ];
    const section = buildBalanceSheetSection(liabilities, ['liability', 'contra_liability'], { key: 'liabilities', name: 'Liabilities' }, -1);
    expect(section.total).toBe('16008.0000');
  });

  it('groups accounts with no fs_category under "Other" rather than dropping them', () => {
    const orphan = [{ id: 'd', code: '1999', name: 'Sin categoría', account_type: 'asset', fs_category: null, balance: '5.0000' }];
    const section = buildBalanceSheetSection(orphan, ['asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(section.subsections[0].name).toBe('Other');
    // The label is prettified for a human and will be translated; the key is
    // the stored `fs_category`, and is what a consumer branches on (I11).
    expect(section.subsections[0].key).toBe('other');
    expect(section.total).toBe('5.0000');
  });

  it('every amount it produces is a string', () => {
    const section = buildBalanceSheetSection(rows, ['asset', 'contra_asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(typeof section.total).toBe('string');
    expect(typeof section.subsections[0].total).toBe('string');
    expect(typeof section.subsections[0].accounts[0].balance).toBe('string');
  });
});

describe('queryBalanceSheetRows / getBalanceSheet', () => {
  it('cuts at the as-of date and only on permanent accounts', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryBalanceSheetRows(ENTITY, '2026-12-31');
    expect(sql(0)).toMatch(/AND je\.entry_date <= \$2/);
    expect(sql(0)).toMatch(/a\.account_type IN \('asset', 'liability', 'equity', 'contra_asset', 'contra_liability', 'contra_equity'\)/);
    expect(params(0)).toEqual([ENTITY, '2026-12-31']);
  });

  it('adds liabilities and equity into the balancing figure', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '100.0000' },
        { id: 'b', code: '2110', name: 'Proveedores', account_type: 'liability', fs_category: 'current_liabilities', balance: '-60.0000' },
        { id: 'c', code: '3100', name: 'Capital', account_type: 'equity', fs_category: 'equity', balance: '-40.0000' },
      ],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '0' }] }); // nothing unclosed
    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' });
    expect(bs.assets.total).toBe('100.0000');
    expect(bs.total_liabilities_and_equity).toBe('100.0000');
    expect(bs.is_balanced).toBe(true);
    expect(bs.out_of_balance).toBe('0.0000');
  });
});

// ============================================================
// The identity A = L + E, which the statement used to violate and then
// explain away. The number that closed the gap on real data was exactly
// the unclosed result of the period: assets -261.12 against liabilities
// plus equity 16,008.00, a gap of 16,269.12 — the P&L nobody had swept.
// ============================================================

describe('the result of the period belongs to equity', () => {
  const PERMANENT = [
    { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '100.0000' },
    { id: 'b', code: '2110', name: 'Proveedores', account_type: 'liability', fs_category: 'current_liabilities', balance: '-70.0000' },
  ];

  it('makes the statement foot when a period is still open', async () => {
    mockQuery.mockResolvedValueOnce({ rows: PERMANENT });
    // Revenue 50 credit, expense 20 debit → debit-positive net of -30.
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '-30.0000' }] });

    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2026-06-30' });
    expect(bs.equity.subsections.map((s) => s.name)).toContain('Result Of The Period');
    expect(bs.equity.subsections.map((s) => s.key)).toContain('result_of_the_period');
    expect(bs.equity.total).toBe('30.0000');
    expect(bs.total_liabilities_and_equity).toBe('100.0000');
    expect(bs.assets.total).toBe('100.0000');
    expect(bs.is_balanced).toBe(true);
  });

  it('sums temporary accounts from INCEPTION, so a closed year cannot double count', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '0' }] });
    await getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' });

    const earningsSql = sql(1);
    // `contra_revenue` is not in accounts' CHECK: it never matched (#1504).
    expect(earningsSql).toMatch(/account_type IN \('revenue', 'expense'\)/);
    // A closing entry debits revenue and credits expense, so a closed year
    // nets to zero here on its own. The total is NOT bounded by a fiscal-year
    // start, which would double count it against retained earnings: the
    // fiscal years only split what is left (#1504).
    expect(earningsSql).toMatch(/COALESCE\(\(SELECT SUM\(net\) FROM lines\), 0\) AS balance/);
    expect(params(1)).toEqual([ENTITY, '2026-12-31']);
  });

  // #1504 · NIF B-6 / C-11: the result of the year not yet closed is its own
  // item. Hand figures: 2026 sold 500 never swept, 2027 sold 80; bank 580.
  it('presents an earlier unswept year apart from the result of the period, and names it', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '580.0000' }],
    });
    mockQuery.mockResolvedValueOnce({
      rows: [{ balance: '-580.0000', prior_years: '-500.0000', prior_end: '2026-12-31', years: [2026] }],
    });
    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2027-02-28' });
    expect(bs.equity.subsections.map((s) => [s.key, s.total])).toEqual([
      ['unswept_prior_years', '500.0000'],
      ['result_of_the_period', '80.0000'],
    ]);
    expect(bs.earned_capital.subsections).toEqual(['unswept_prior_years', 'result_of_the_period']);
    expect(bs.unswept_prior_years).toEqual({ amount: '500.0000', through: '2026-12-31', years: [2026] });
    expect(bs.equity.total).toBe('580.0000');
    expect(bs.is_balanced).toBe(true);
  });

  it('a swept prior year leaves no prior-years line and no warning', async () => {
    mockQuery.mockResolvedValueOnce({ rows: PERMANENT });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '-30.0000', prior_years: '0', prior_end: '2025-12-31', years: null }] });
    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2026-06-30' });
    expect(bs.equity.subsections.map((s) => s.key)).toEqual(['result_of_the_period']);
    expect(bs.unswept_prior_years).toBeUndefined();
  });

  it('omits the line entirely when there is nothing unclosed', async () => {
    mockQuery.mockResolvedValueOnce({ rows: PERMANENT });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '0' }] });
    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' });
    expect(bs.equity.subsections.map((s) => s.name)).not.toContain('Result Of The Period');
    expect(bs.equity.subsections.map((s) => s.key)).not.toContain('result_of_the_period');
  });

  it('reports the gap instead of hiding it when the ledger is genuinely inconsistent', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '100.0000' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '0' }] });
    const bs = await getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' });
    expect(bs.is_balanced).toBe(false);
    expect(bs.out_of_balance).toBe('100.0000');
  });

  // ══════════════════════════════════════════════════════════
  // T13 · LA OTRA MITAD DE LA ASIMETRÍA, tambien reescrita.
  //
  // Esta prueba decía «keeps a retired account that still carries a balance on
  // the statement» y afirmaba `not.toMatch(/a.is_active/)` como si fuera una
  // particularidad DEL BALANCE GENERAL —su comentario lo justificaba caso por
  // caso: «filtering by is_active removed real money»—, mientras su gemela de
  // arriba exigía el filtro para la balanza. Cada una era razonable a solas y
  // juntas fijaban dos contabilidades dentro del mismo servicio.
  //
  // No era una preferencia: era la misma regla vista desde un lado. Aquí se
  // afirma la regla ENTERA y sobre las TRES consultas que la comparten, que es
  // lo que ninguna de las dos hacía — y el estado de resultados, que es por
  // donde salía el daño, no tenía NI UNA prueba sobre esto.
  // ══════════════════════════════════════════════════════════
  it.each([
    ['balance general', () => getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' }), 2],
    [
      'estado de resultados',
      () => queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31' }),
      1,
    ],
    ['arrastre del resultado', () => queryUnclosedEarnings(ENTITY, '2026-12-31'), 1],
  ])(
    '%s: ninguna cuenta se cae por estar archivada — lo que decide es llevar cifra',
    async (_nombre, correr, consultas) => {
      for (let n = 0; n < consultas; n++) {
        mockQuery.mockResolvedValueOnce({ rows: n === 1 ? [{ balance: '0' }] : [] });
      }
      await correr();
      // Filtrar por `is_active` aquí sólo puede borrar una cuenta que SÍ
      // llevaba cifra: el HAVING (o el JOIN interno) ya dejó fuera a las que
      // no. Es lo que imprimía Revenue 0.0000 sobre un ejercicio firmado.
      expect(sql(0)).not.toMatch(/a\.is_active/);
    }
  );

  it('el estado de resultados no consulta el panel de cuentas archivadas', async () => {
    // Su HAVING ya incluye exactamente a las cuentas con actividad en el
    // rango: no queda nada que un despacho pueda preferir. La bifurcación
    // existe SÓLO en la balanza, que es la que conserva renglones vacíos.
    vi.mocked(criterioDeCuentasArchivadas).mockClear();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(criterioDeCuentasArchivadas).not.toHaveBeenCalled();
  });
});

// ============================================================
// MNE-001-652 (#597) · CONTRIBUTED CAPITAL, THEN EARNED CAPITAL
//
// NIF B-6 presents capital contable as contributed capital plus earned
// capital, and NIF C-11 (migration 346's header) puts the reserves, the
// accumulated results and the ORI in earned capital; the result of the period
// is an accumulated result not yet swept. Hand figures: bank 3,800.00 = share
// capital 2,500.00 + legal reserve 100.00 + prior years 400.00 + ORI 500.00 +
// the result of the period 300.00. Earned capital: 1,300.00.
//
// The ORI account is numbered 3050 on purpose, BEFORE the reserve: the order
// of the statement must come from what each line is, not from a code.
// ============================================================

describe('equity presents contributed capital, then earned capital (MNE-001-652)', () => {
  const EQUITY_ROWS = [
    { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '3800.0000' },
    { id: 'o', code: '3050', name: 'Superávit por revaluación', account_type: 'equity', fs_category: 'ori', balance: '-500.0000' },
    { id: 'c', code: '3100', name: 'Capital social', account_type: 'equity', fs_category: 'equity', balance: '-2500.0000' },
    { id: 'r', code: '3150', name: 'Reserva legal', account_type: 'equity', fs_category: 'earned_capital', balance: '-100.0000' },
    { id: 'p', code: '3200', name: 'Resultado de ejercicios anteriores', account_type: 'equity', fs_category: 'earned_capital', balance: '-400.0000' },
  ];

  async function sheet(rows: typeof EQUITY_ROWS, unclosed: string) {
    mockQuery.mockResolvedValueOnce({ rows });
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: unclosed }] });
    return getBalanceSheet(ENTITY, { asOfDate: '2026-12-31' });
  }

  it('orders the subsections contributed, reserves and results, result of the period, ORI', async () => {
    const bs = await sheet(EQUITY_ROWS, '-300.0000');
    expect(bs.equity.subsections.map((s) => [s.key, s.total])).toEqual([
      ['equity', '2500.0000'],
      ['earned_capital', '500.0000'],
      ['result_of_the_period', '300.0000'],
      ['ori', '500.0000'],
    ]);
    expect(bs.equity.total).toBe('3800.0000');
    expect(bs.is_balanced).toBe(true);
    // Still two queries: the grouping reads what the one statement query brought.
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('totals earned capital over the reserves, the results, the result of the period and the ORI', async () => {
    const bs = await sheet(EQUITY_ROWS, '-300.0000');
    expect(bs.earned_capital).toEqual({
      key: 'earned_capital',
      total: '1300.0000',
      subsections: ['earned_capital', 'result_of_the_period', 'ori'],
    });
    // Contributed + earned = equity, with nothing left over.
    expect(Number(bs.equity.subsections[0].total) + Number(bs.earned_capital.total)).toBe(3800);
  });

  it('a loss of the period reduces earned capital', async () => {
    const bs = await sheet(EQUITY_ROWS, '200.0000');
    expect(bs.earned_capital.total).toBe('800.0000');
    expect(bs.equity.total).toBe('3300.0000');
  });

  it('an entity with only contributed capital has no earned capital to present', async () => {
    const bs = await sheet(
      [
        { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '2500.0000' },
        { id: 'c', code: '3100', name: 'Capital social', account_type: 'equity', fs_category: 'equity', balance: '-2500.0000' },
      ],
      '0'
    );
    expect(bs.earned_capital).toEqual({ key: 'earned_capital', total: '0.0000', subsections: [] });
  });

  it('a category outside both components keeps its own line, after earned capital', async () => {
    // An equity account with no fs_category (`other`), numbered first of all.
    const bs = await sheet(
      [
        { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '3810.0000' },
        { id: 'x', code: '3010', name: 'Sin clasificar', account_type: 'equity', fs_category: '', balance: '-10.0000' },
        ...EQUITY_ROWS.slice(1),
      ],
      '-300.0000'
    );
    expect(bs.equity.subsections.map((s) => s.key)).toEqual([
      'equity', 'earned_capital', 'result_of_the_period', 'ori', 'other',
    ]);
    expect(bs.earned_capital.total).toBe('1300.0000');
  });
});

describe('income statement', () => {
  it('keeps the historical HAVING by default and widens it only on request', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(sql(0)).toMatch(/HAVING COALESCE\(SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\), 0\) != 0/);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31', include: 'any-activity' });
    expect(sql(1)).toMatch(/HAVING COALESCE\(SUM\(COALESCE\(jel\.debit_amount, 0\)\), 0\) != 0 OR/);
  });

  it('bounds the range with BETWEEN in parameter order', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryIncomeStatementRows(ENTITY, { startDate: '2026-01-01', endDate: '2026-03-31' });
    expect(sql(0)).toMatch(/je\.entry_date BETWEEN \$2 AND \$3/);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-03-31']);
  });

  it('reports revenue positive even though it is credit-natural', () => {
    const section = buildIncomeStatementSection(
      [{ id: 'r', code: '4100', name: 'Ventas', account_type: 'revenue', fs_category: null, debit_total: '0', credit_total: '1000' }],
      'revenue'
    );
    expect(section.total).toBe('1000.0000');
    expect(section.accounts[0].amount).toBe('1000.0000');
  });

  it('does not let a sales return inflate revenue the way abs() would', () => {
    const section = buildIncomeStatementSection(
      [
        { id: 'r', code: '4100', name: 'Ventas', account_type: 'revenue', fs_category: null, debit_total: '0', credit_total: '1000' },
        { id: 'x', code: '4400', name: 'Devoluciones', account_type: 'revenue', fs_category: null, debit_total: '300', credit_total: '0' },
      ],
      'revenue'
    );
    // Netted: 1000 − 300. abs() would have said 1300.
    expect(section.total).toBe('700.0000');
    expect(section.accounts[1].amount).toBe('-300.0000');
  });

  it('nets income as revenue minus expenses, as strings', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 'r', code: '4100', name: 'Ventas', account_type: 'revenue', fs_category: null, debit_total: '0', credit_total: '1000' },
        { id: 'e', code: '6100', name: 'Gastos', account_type: 'expense', fs_category: null, debit_total: '400', credit_total: '0' },
      ],
    });
    // The panel's `income_statement_classification` (MNE-001-870): nobody answered.
    vi.mocked(getPolicy).mockResolvedValueOnce({ key: 'income_statement_classification', value: 'by_function', defined: false } as Awaited<ReturnType<typeof getPolicy>>);
    const is = await getIncomeStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(is.net_income).toBe('600.0000');
    expect(typeof is.net_income).toBe('string');
    expect(is.presentation.levels).toMatchObject({ operating_profit: '600.0000', net_income: is.net_income });
    expect(getPolicy).toHaveBeenCalledWith(expect.objectContaining({ entityId: ENTITY }), 'income_statement_classification', undefined);
  });
});

describe('the cash-flow statement reads (MNE-001-052)', () => {
  // The indirect method starts from net income, so both reads follow the
  // income statement's closing switch, not the trial balance's.
  const closingCounted = () =>
    vi.mocked(criterioDeCierreEnInformes).mockResolvedValueOnce({
      valor: 'incluir_siempre_y_advertir',
      enEstadoDeResultados: true,
      enBalanza: true,
    });

  it('queryPeriodMovementByAccount: posted lines in the range, cash left out, only accounts that moved', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryPeriodMovementByAccount(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      excludeAccountIds: ['id-1111'],
    });
    const s = sql(0);
    // The inner (jel JOIN je) pair, with the entity bound on the entry's side
    // as well as on the account's.
    expect(s).toMatch(
      /FROM accounts a JOIN \(journal_entry_lines jel JOIN journal_entries je ON je\.id = jel\.journal_entry_id AND je\.entity_id = \$1 AND je\.status = 'posted' AND je\.entry_date BETWEEN \$2 AND \$3 AND NOT \(je\.entry_type = 'closing'/
    );
    expect(s).toMatch(/WHERE a\.entity_id = \$1 AND NOT \(a\.id = ANY\(\$4::uuid\[\]\)\) GROUP BY a\.id/);
    expect(s).toMatch(/a\.account_type, a\.account_subtype, a\.fs_category/);
    expect(s).toMatch(
      /HAVING COALESCE\(SUM\(COALESCE\(jel\.debit_amount, 0\)\), 0\) <> 0 OR COALESCE\(SUM\(COALESCE\(jel\.credit_amount, 0\)\), 0\) <> 0 ORDER BY a\.code/
    );
    expect(s).not.toMatch(/LEFT JOIN/);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-01-31', ['id-1111']]);
  });

  it('queryPeriodMovementByAccount counts the closing entries when the income statement does', async () => {
    closingCounted();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryPeriodMovementByAccount(ENTITY, { startDate: '2026-01-01', endDate: '2026-12-31', excludeAccountIds: [] });
    expect(sql(0)).not.toContain("je.entry_type = 'closing'");
    expect(sql(0)).toMatch(/je\.entry_date BETWEEN \$2 AND \$3 \) ON jel\.account_id = a\.id/);
  });

  it('queryEntryMovementsTouching: per entry and account, entries with a line on one set and none on the other', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsTouching(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      withLineOn: ['id-1210'],
      withoutLineOn: ['id-1111'],
    });
    const s = sql(0);
    expect(s).toMatch(
      /JOIN \(journal_entry_lines jel JOIN journal_entries je ON je\.id = jel\.journal_entry_id AND je\.entity_id = \$1 AND je\.status = 'posted' AND je\.entry_date BETWEEN \$2 AND \$3 AND NOT \(je\.entry_type = 'closing'/
    );
    expect(s).toMatch(
      /WHERE a\.entity_id = \$1 AND EXISTS \(SELECT 1 FROM journal_entry_lines t WHERE t\.journal_entry_id = jel\.journal_entry_id AND t\.account_id = ANY\(\$4::uuid\[\]\)\) AND NOT EXISTS \(SELECT 1 FROM journal_entry_lines c WHERE c\.journal_entry_id = jel\.journal_entry_id AND c\.account_id = ANY\(\$5::uuid\[\]\)\)/
    );
    expect(s).toMatch(/GROUP BY jel\.journal_entry_id, je\.entry_number, je\.entry_date, je\.description, a\.id, a\.code, a\.name ORDER BY je\.entry_date, je\.entry_number, a\.code/);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-01-31', ['id-1210'], ['id-1111']]);
  });

  it('queryEntryMovementsTouching counts the closing entries when the income statement does', async () => {
    closingCounted();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryMovementsTouching(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      withLineOn: ['id-3100'],
      withoutLineOn: ['id-1111'],
    });
    expect(sql(0)).not.toContain("je.entry_type = 'closing'");
  });

  it('neither read repeats the sum E1.2 counts five times in this file', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await queryPeriodMovementByAccount(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31', excludeAccountIds: [] });
    await queryEntryMovementsTouching(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      withLineOn: ['id-1210'],
      withoutLineOn: [],
    });
    for (const call of [0, 1]) {
      expect(sql(call)).not.toContain('COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))');
    }
  });
});

describe('the cash-flow tie-out read (MNE-001-433)', () => {
  it('queryOpeningAndMovement: one statement, the opening before the range and the movement inside it', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ opening: '3800.0000', movement: '977.0000' }] });
    const r = await queryOpeningAndMovement(ENTITY, {
      accountIds: ['id-1110', 'id-1111'],
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    });
    expect(r).toEqual({ opening: '3800.0000', movement: '977.0000' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const s = sql(0);
    expect(s).toMatch(
      /COALESCE\(SUM\(CASE WHEN je\.entry_date < \$2 THEN COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\) ELSE 0 END\), 0\)::text AS opening/
    );
    expect(s).toMatch(
      /COALESCE\(SUM\(CASE WHEN je\.entry_date BETWEEN \$2 AND \$3 THEN COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\) ELSE 0 END\), 0\)::text AS movement/
    );
    // The inner (jel JOIN je) pair, with the entity bound on the entry's side
    // and on the account's, and the cut at the end of the range.
    expect(s).toMatch(
      /FROM \(journal_entry_lines jel JOIN journal_entries je ON je\.id = jel\.journal_entry_id AND je\.status = 'posted' AND je\.entity_id = \$1 AND je\.entry_date <= \$3\) JOIN accounts a ON a\.id = jel\.account_id AND a\.entity_id = \$1 WHERE jel\.account_id = ANY\(\$4::uuid\[\]\)$/
    );
    expect(s).not.toMatch(/LEFT JOIN|GROUP BY/);
    expect(params(0)).toEqual([ENTITY, '2026-02-01', '2026-02-28', ['id-1110', 'id-1111']]);
  });

  it('counts the closing entries and reads no closing policy: a closing entry never touches cash', async () => {
    vi.mocked(criterioDeCierreEnInformes).mockClear();
    mockQuery.mockResolvedValueOnce({ rows: [{ opening: '0', movement: '0' }] });
    await queryOpeningAndMovement(ENTITY, { accountIds: ['id-1111'], startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(sql(0)).not.toContain('entry_type');
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
  });

  it('a range that ends before it starts goes to Postgres as given, so its answer is today\'s', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ opening: '5000.0000', movement: '0' }] });
    const r = await queryOpeningAndMovement(ENTITY, { accountIds: ['id-1111'], startDate: '2026-03-01', endDate: '2026-01-15' });
    expect(r).toEqual({ opening: '5000.0000', movement: '0' });
    expect(params(0)).toEqual([ENTITY, '2026-03-01', '2026-01-15', ['id-1111']]);
  });

  it('a missing row reads as zero, as the consumer read it', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(
      await queryOpeningAndMovement(ENTITY, { accountIds: ['id-1111'], startDate: '2026-01-01', endDate: '2026-01-31' })
    ).toEqual({ opening: '0', movement: '0' });
  });

  it('does not repeat the sum E1.2 counts five times in this file', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryOpeningAndMovement(ENTITY, { accountIds: ['id-1111'], startDate: '2026-01-01', endDate: '2026-01-31' });
    expect(sql(0)).not.toContain('COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))');
  });
});

describe('the residue suspects read (MNE-001-434)', () => {
  const OPTS = { accountIds: ['id-1110', 'id-1111'], startDate: '2026-01-01', endDate: '2026-01-31', limit: 40 };
  const ROW = {
    entry_number: 'PD-0003',
    entry_date: '2026-01-15',
    description: 'Amortización de préstamo con intereses',
    effect: '-2000.000000000000000000',
    counterpart_code: '3100',
    counterpart_name: 'Capital Social',
    counterpart_type: 'equity',
    counterpart_subtype: null,
    counterpart_fs: 'contributed_capital',
    counterpart_role: null,
  };

  it('queryEntryEffectByCounterpart: one statement, the net on cash per entry spread over its other lines', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });
    const r = await queryEntryEffectByCounterpart(ENTITY, OPTS);
    expect(r).toEqual([ROW]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const s = sql(0);
    // Each posted entry's net on the cash ids, in the range, only when it moved
    // cash: the inner (jel JOIN je) pair, with the entity and the range inside.
    expect(s).toMatch(
      /^WITH cash AS \( SELECT jel\.journal_entry_id AS je_id, SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\) AS effect FROM \(journal_entry_lines jel JOIN journal_entries je ON je\.id = jel\.journal_entry_id AND je\.status = 'posted' AND je\.entity_id = \$1 AND je\.entry_date BETWEEN \$2 AND \$3\) WHERE jel\.account_id = ANY\(\$4::uuid\[\]\) GROUP BY jel\.journal_entry_id HAVING SUM\(COALESCE\(jel\.debit_amount, 0\) - COALESCE\(jel\.credit_amount, 0\)\) <> 0 \)/
    );
    // The split stays in SQL numeric: effect × line ÷ Σ lines of the entry,
    // over the lines that are not cash.
    expect(s).toContain(
      'counterparts AS ( SELECT e.je_id, jel.account_id, e.effect * (COALESCE(jel.debit_amount, 0) + COALESCE(jel.credit_amount, 0)) / NULLIF(SUM(COALESCE(jel.debit_amount, 0) + COALESCE(jel.credit_amount, 0)) OVER (PARTITION BY e.je_id), 0) AS effect FROM cash e JOIN journal_entry_lines jel ON jel.journal_entry_id = e.je_id WHERE NOT (jel.account_id = ANY($4::uuid[])) )'
    );
    // The entity bound on the entry's side, the account's and the role's.
    expect(s).toContain(
      'FROM counterparts c JOIN journal_entries je ON je.id = c.je_id AND je.entity_id = $1 JOIN accounts a ON a.id = c.account_id AND a.entity_id = $1 LEFT JOIN account_roles ar ON ar.account_id = a.id AND ar.entity_id = $1'
    );
    expect(s).toContain('SUM(c.effect)::text AS effect');
    expect(s).toContain('MIN(ar.role) AS counterpart_role');
    // The order is total (MNE-001-817): the counterparts of one entry tie on
    // the first three keys, so the account code, unique per entity, breaks the
    // tie in bytes and LIMIT keeps the same rows every time.
    expect(s).toMatch(
      /GROUP BY je\.entry_number, je\.entry_date::text, je\.description, a\.code, a\.name, a\.account_type, a\.account_subtype, a\.fs_category ORDER BY ABS\(SUM\(c\.effect\)\) DESC, je\.entry_date::text, je\.entry_number, a\.code COLLATE "C" LIMIT \$5$/
    );
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-01-31', ['id-1110', 'id-1111'], 40]);
  });

  it('reads no table outside the ledger, and no closing policy: a closing entry never touches cash', async () => {
    vi.mocked(criterioDeCierreEnInformes).mockClear();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryEntryEffectByCounterpart(ENTITY, OPTS)).toEqual([]);
    expect(sql(0)).not.toMatch(/fixed_assets|EXISTS|entry_type/);
    expect(criterioDeCierreEnInformes).not.toHaveBeenCalled();
  });

  it('does not repeat the sum E1.2 counts five times in this file', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryEntryEffectByCounterpart(ENTITY, OPTS);
    expect(sql(0)).not.toContain('COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))');
  });
});

describe('decision review #1504 · the lines of the asset disposals of a range', () => {
  it('one statement: the entries of an approved disposal draft and their mirrors, cash left out, bound to the entity', async () => {
    const ROW = {
      entry_id: 'je-9', entry_number: 'PD-0009', entry_date: '2026-09-15', description: 'Sale of AF-0001',
      account_id: 'id-1290', code: '1290', name: 'Depreciación Acumulada', account_type: 'contra_asset',
      account_subtype: null, fs_category: 'non_current_assets', cash_flow_activity: null,
      debit_total: '80000.0000', credit_total: '0.0000',
    };
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });
    const r = await queryAssetDisposalMovements(ENTITY, {
      startDate: '2026-09-01', endDate: '2026-09-30', excludeAccountIds: ['id-1111'], producer: 'mnemosine/asset-disposal',
    });
    expect(r).toEqual([ROW]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const s = sql(0);
    // The inner (jel JOIN je) pair, posted, in the range, the cash left out.
    expect(s).toContain(
      "JOIN (journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted' AND je.entry_date BETWEEN $2 AND $3) ON jel.account_id = a.id WHERE a.entity_id = $1 AND NOT (a.id = ANY($4::uuid[]))"
    );
    // The entry, or the one it reverses, was posted by a draft of the producer
    // with the stored reference of an asset of the entity.
    expect(s).toContain(
      "EXISTS (SELECT 1 FROM journal_entries o JOIN ai_drafts d ON d.id = o.source_id AND d.entity_id = $1 AND d.ai_model = $5 AND d.journal_entry_id = o.id JOIN fixed_assets fa ON fa.entity_id = $1 AND d.payload ->> 'reference' = 'asset-dispose:' || fa.id::text WHERE o.id = COALESCE(je.reverses_entry_id, je.id) AND o.entity_id = $1 AND o.source_type = 'ai_draft')"
    );
    expect(s).toMatch(/ORDER BY je\.entry_date, je\.entry_number COLLATE "C", a\.code COLLATE "C"$/);
    expect(params(0)).toEqual([ENTITY, '2026-09-01', '2026-09-30', ['id-1111'], 'mnemosine/asset-disposal']);
  });
});

// MNE-001-617 · the two ledger sums of the closing revaluation, moved here
// verbatim from fx-revaluation.ts. Each test pins the whole statement, the
// parameter order and the connection it runs on.
describe('the FX revaluation reads (MNE-001-617)', () => {
  /** E1.2 counts five copies of this sum in report-service.ts: a moved read must not add a sixth. */
  const COUNTED_BY_E1_2 = 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))';
  const folded = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();

  it('foreign balances: per account and currency, the scope\'s FX columns and book value, on the caller\'s client', async () => {
    // By hand: USD 1 000.0000 in 1150 born at 17.50 is 17 500.0000 of book value.
    const rows = [{ account_id: 'acc-1150', code: '1150', currency: 'USD', foreign: '1000.0000', book: '17500.0000', scope: 'revalued' }];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const out = await queryForeignBalancesByAccount(ENTITY, '2026-08-31', 'MXN', { query: clientQuery } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([ENTITY, '2026-08-31', 'MXN']);
    expect(folded(text)).toBe(
      "WITH revalued AS ( SELECT account_id FROM account_roles WHERE entity_id = $1 AND role IN ('cxc', 'cxp', 'banco') " +
        'UNION SELECT gl_account_id FROM bank_accounts WHERE entity_id = $1 ' +
        'UNION SELECT id FROM accounts WHERE entity_id = $1 AND fx_monetary IS TRUE ), ' +
        'candidates AS ( SELECT a.id, a.code, a.id IN (SELECT account_id FROM revalued) AS revalued FROM accounts a ' +
        'WHERE a.entity_id = $1 AND (a.id IN (SELECT account_id FROM revalued) ' +
        "OR (a.fx_monetary IS NULL AND a.account_type IN ('asset', 'liability', 'contra_asset', 'contra_liability'))) ) " +
        'SELECT l.account_id, c.code, l.currency_code AS currency, ' +
        'SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0))::text AS foreign, ' +
        'SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS book, ' +
        "CASE WHEN c.revalued THEN 'revalued' ELSE 'unmarked' END AS scope " +
        'FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id ' +
        'JOIN candidates c ON c.id = l.account_id ' +
        "WHERE je.entity_id = $1 AND je.status = 'posted' AND je.entry_date <= $2::date " +
        'AND l.currency_code IS NOT NULL AND l.currency_code <> $3 ' +
        'GROUP BY l.account_id, c.code, l.currency_code, c.revalued ORDER BY c.code, l.currency_code'
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('foreign balances read through the pool without a client, and nothing foreign is an empty list', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryForeignBalancesByAccount(ENTITY, '2026-08-31', 'MXN')).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, '2026-08-31', 'MXN']);
  });

  it('the revaluation net: per account over the given entries, the gain and loss accounts left out, on the caller\'s client', async () => {
    // By hand: +700.0000 then −700.0000 on 1150 nets to 0.0000.
    const rows = [{ account_id: 'acc-1150', net: '0.0000' }];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const ids = ['je-r1', 'je-r2'];
    const out = await queryRevaluationNetByAccount(ENTITY, ids, { query: clientQuery } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([['je-r1', 'je-r2'], ENTITY]);
    // A copy, not the caller's array.
    expect((values as unknown[])[0]).not.toBe(ids);
    expect(folded(text)).toBe(
      'SELECT account_id, SUM(COALESCE(debit_amount, 0) - COALESCE(credit_amount, 0))::text AS net ' +
        'FROM journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[]) ' +
        'AND account_id NOT IN (SELECT account_id FROM account_roles ' +
        "WHERE entity_id = $2 AND role IN ('utilidad_cambiaria', 'perdida_cambiaria')) " +
        'GROUP BY account_id'
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('the revaluation net reads through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryRevaluationNetByAccount(ENTITY, ['je-r1'])).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([['je-r1'], ENTITY]);
  });
});

// MNE-001-618 · the four ledger sums of the IEPS on cash basis, moved here
// verbatim from ieps-cash-basis.ts. Each test pins the whole statement, the
// parameter order and the connection it runs on.
describe('the IEPS cash-basis reads (MNE-001-618)', () => {
  /** E1.2 counts five copies of this sum in report-service.ts: a moved read must not add a sixth. */
  const COUNTED_BY_E1_2 = 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))';
  const folded = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();
  const FROM_ROLES =
    'FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id ' +
    'JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = je.entity_id AND ar.qualifier IS NULL ';
  const LIVE = "WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.is_reversal = false ";
  const onClient = (rows: unknown[]) => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    return { clientQuery, client: { query: clientQuery } as never };
  };
  const call = (clientQuery: Mock) => clientQuery.mock.calls[0] as [string, unknown[]];

  it('parked: credit − debit on the uncollected role of the invoice\'s own posted, unreversed entry, on the caller\'s client', async () => {
    // By hand: IEPS 8% on a 1 000.00 sale parks 80.0000 in 2181.
    const { clientQuery, client } = onClient([{ ieps_parked: '80.0000' }]);
    expect(await queryIepsParkedByInvoice(ENTITY, 'inv-a', client)).toBe('80.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, 'inv-a', 'ieps_trasladado_no_cobrado']);
    expect(folded(text)).toBe(
      'SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS ieps_parked ' +
        FROM_ROLES +
        "WHERE je.entity_id = $1 AND je.source_type = 'invoice' AND je.source_id = $2 " +
        "AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND ar.role = $3"
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('parked reads through the pool without a client, and no row is 0', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIepsParkedByInvoice(ENTITY, 'inv-a')).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, 'inv-a', 'ieps_trasladado_no_cobrado']);
  });

  it('moved: debit − credit on the uncollected role over the invoice\'s tagged lines, by one receipt or by all, on the caller\'s client', async () => {
    // By hand: a collection of half the invoice moved 80.0000 × 1/2 = 40.0000 out of 2181.
    const { clientQuery, client } = onClient([{ moved: '40.0000' }]);
    expect(await queryIepsMovedForInvoice(ENTITY, 'inv-a', 'pay-1', client)).toBe('40.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, 'ieps_trasladado_no_cobrado', 'inv-a', 'pay-1']);
    expect(folded(text)).toBe(
      'SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS moved ' +
        FROM_ROLES +
        LIVE +
        "AND ar.role = $2 AND l.tags -> 'ieps_release' ->> 'invoice_id' = $3 " +
        "AND ($4::text IS NULL OR l.tags -> 'ieps_release' ->> 'payment_id' = $4::text)"
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('moved by every receipt binds a null receipt, through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIepsMovedForInvoice(ENTITY, 'inv-a', null)).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, 'ieps_trasladado_no_cobrado', 'inv-a', null]);
  });

  it('kept: credit − debit over both IEPS roles on the receipt\'s tagged lines, on the caller\'s client', async () => {
    // By hand: an unapply that kept 80.0000 caused left 2181 Cr 80.0000 alone on the receipt's tag.
    const { clientQuery, client } = onClient([{ kept: '80.0000' }]);
    expect(await queryIepsKeptOnAccount(ENTITY, 'pay-1', client)).toBe('80.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, ['ieps_trasladado_no_cobrado', 'ieps_por_pagar'], 'pay-1']);
    expect(folded(text)).toBe(
      'SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS kept ' +
        FROM_ROLES +
        LIVE +
        "AND ar.role = ANY($2::text[]) AND l.tags -> 'ieps_release' ->> 'payment_id' = $3"
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('kept reads through the pool without a client, and no row is 0', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIepsKeptOnAccount(ENTITY, 'pay-1')).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, ['ieps_trasladado_no_cobrado', 'ieps_por_pagar'], 'pay-1']);
  });

  it('taken: per allocation row, the share released from 2181 and the net over both roles, in one statement on the caller\'s client', async () => {
    // By hand: row-1 released nothing and took 80 × 1 000 / 1 080 = 74.0741 from the cash on account.
    const rows = [{ allocation_id: 'row-1', released: '0', taken: '74.0741' }];
    const { clientQuery, client } = onClient(rows);
    const ids = ['row-1', 'row-2'];
    expect(await queryIepsTakenByRows(ENTITY, ids, client)).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, 'ieps_trasladado_no_cobrado', ['ieps_trasladado_no_cobrado', 'ieps_por_pagar'], ['row-1', 'row-2']]);
    // A copy, not the caller's array.
    expect(values[3]).not.toBe(ids);
    expect(folded(text)).toBe(
      "SELECT l.tags -> 'ieps_release' ->> 'allocation_id' AS allocation_id, " +
        'SUM(CASE WHEN ar.role = $2 THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) ELSE 0 END)::text AS released, ' +
        'SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS taken ' +
        FROM_ROLES +
        LIVE +
        "AND ar.role = ANY($3::text[]) AND l.tags -> 'ieps_release' ->> 'allocation_id' = ANY($4::text[]) GROUP BY 1"
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('taken reads through the pool without a client, and no tagged row is an empty list', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIepsTakenByRows(ENTITY, ['row-1'])).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, 'ieps_trasladado_no_cobrado', ['ieps_trasladado_no_cobrado', 'ieps_por_pagar'], ['row-1']]);
  });

  // MNE-001-495 · the received IEPS a bill parked on the pending role, read in
  // two hops like ivaStillParked: the bill's own entry, and the entries whose
  // source is that entry (its corrections).
  it('received parked: debit − credit on the pending role over the bill entry and the entries it sources, on the caller\'s client', async () => {
    // By hand: IEPS 8% on a 1 000.00 purchase parks 80.0000 on the pending role.
    const { clientQuery, client } = onClient([{ ieps_parked: '80.0000' }]);
    expect(await queryReceivedIepsParkedByBill(ENTITY, 'bill-a', client)).toBe('80.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, 'bill-a', 'ieps_pendiente_acreditar']);
    expect(folded(text)).toBe(
      'SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS ieps_parked ' +
        FROM_ROLES +
        "WHERE je.entity_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND ar.role = $3 " +
        "AND ((je.source_type = 'bill' AND je.source_id = $2) OR je.source_id IN (SELECT j2.id FROM journal_entries j2 " +
        "WHERE j2.entity_id = $1 AND j2.source_type = 'bill' AND j2.source_id = $2))"
    );
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('received parked reads through the pool without a client, and no row is 0', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryReceivedIepsParkedByBill(ENTITY, 'bill-a')).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, 'bill-a', 'ieps_pendiente_acreditar']);
  });
});

// MNE-001-621 · the bank reconciliation's book balance (saldoDeLibros) and
// the VAT a bank fee still has parked (releaseFeeVat), moved here from
// reconciliation-service.ts and treasury-posting.ts. Each test pins the whole
// SQL, the parameter order and the connection it runs on.
describe('the bank reconciliation and fee VAT reads (MNE-001-621)', () => {
  /** E1.2 counts five copies of this sum in report-service.ts: a moved read must not add a sixth. */
  const COUNTED_BY_E1_2 = 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))';
  const folded = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();
  const onClient = (rows: unknown[]) => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    return { clientQuery, client: { query: clientQuery } as never };
  };
  const call = (clientQuery: Mock) => clientQuery.mock.calls[0] as [string, unknown[]];
  // #1501: in the account's own currency; a foreign account reads the foreign
  // columns of the lines in its currency, a functional one as before.
  const FUNCTIONAL = '(SELECT functional_currency FROM legal_entities WHERE id = $2)';
  const BOOK_BALANCE =
    `SELECT COALESCE(SUM(CASE WHEN ba.currency_code = ${FUNCTIONAL} ` +
    'THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) ' +
    'ELSE COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0) END), 0)::text AS balance ' +
    'FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id ' +
    'JOIN bank_accounts ba ON ba.gl_account_id = l.account_id ' +
    "WHERE ba.id = $1 AND ba.entity_id = $2 AND j.entity_id = $2 AND j.status = 'posted' " +
    `AND j.entry_date <= $3::date AND (ba.currency_code = ${FUNCTIONAL} OR l.currency_code = ba.currency_code)`;
  const FEE_VAT_PARKED =
    'SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS parked ' +
    'FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id ' +
    'WHERE je.entity_id = $1 AND je.source_type = ANY($2::text[]) AND je.source_id = $3 ' +
    "AND je.status = 'posted' AND l.account_id = $4";

  it('book balance: the posted lines on the bank account\'s GL account up to a date, bound to the entity on both ends, on the caller\'s client', async () => {
    // By hand: 265 000.00 in the books at 31 Jul 2026.
    const { clientQuery, client } = onClient([{ balance: '265000.0000' }]);
    expect(await queryBankBookBalanceAsOf(ENTITY, 'bank-1', '2026-07-31', client)).toBe('265000.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual(['bank-1', ENTITY, '2026-07-31']);
    expect(folded(text)).toBe(BOOK_BALANCE);
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('book balance reads through the pool without a client', async () => {
    // By hand: 10 000.00 − 100.00 = 9 900.00 at 31 Aug 2026.
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: '9900.0000' }] });
    expect(await queryBankBookBalanceAsOf(ENTITY, 'bank-1', '2026-08-31')).toBe('9900.0000');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(folded(sql(0))).toBe(BOOK_BALANCE);
    expect(params(0)).toEqual(['bank-1', ENTITY, '2026-08-31']);
  });

  it('fee VAT parked: the account\'s posted net over the movement\'s fee and release entries, on the caller\'s client', async () => {
    // By hand: a fee of 116.00 at 16% parked Dr 16.0000 in 1135, nothing released yet.
    const { clientQuery, client } = onClient([{ parked: '16.0000' }]);
    const values: Parameters<typeof queryFeeVatParked>[0] = [ENTITY, ['bank_fee', 'bank_fee_vat_release'], 'mov-1', 'acc-1135'];
    expect(await queryFeeVatParked(values, client)).toBe('16.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, sent] = call(clientQuery);
    expect(sent).toEqual([ENTITY, ['bank_fee', 'bank_fee_vat_release'], 'mov-1', 'acc-1135']);
    expect(folded(text)).toBe(FEE_VAT_PARKED);
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('fee VAT parked reads through the pool without a client, and no row is 0', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryFeeVatParked([ENTITY, ['bank_fee'], 'mov-1', 'acc-1135'])).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(folded(sql(0))).toBe(FEE_VAT_PARKED);
    expect(params(0)).toEqual([ENTITY, ['bank_fee'], 'mov-1', 'acc-1135']);
  });
});

// MNE-001-623 · the IVA paper's bank fees (feesOfRange, bank-fee-iva.ts) and
// issued credit notes (notesOfRange, issued-credit-notes.ts), moved here whole:
// each sum is a column of a statement that reads the document's other figures.
// Each test pins the whole SQL, the parameter order and the connection it runs on.
describe('the IVA paper bank fee and issued credit note reads (MNE-001-623)', () => {
  /** E1.2 counts five copies of this sum in report-service.ts: a moved read must not add a sixth. */
  const COUNTED_BY_E1_2 = 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))';
  const folded = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();
  const role = (name: string) => `(SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = '${name}')`;
  const onClient = (rows: unknown[]) => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    return { clientQuery, client: { query: clientQuery } as never };
  };
  const call = (clientQuery: Mock) => clientQuery.mock.calls[0] as [string, unknown[]];
  const BANK_FEES =
    "WITH fee AS ( SELECT je.id, 'release'::text AS kind, je.source_id::text AS fee_id FROM journal_entries je " +
    "WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = $4 " +
    "UNION SELECT je.id, 'adjustment'::text, ra.id::text FROM reconciliation_adjustments ra " +
    "JOIN journal_entries je ON je.entity_id = $1 AND je.status = 'posted' " +
    "AND (je.id = ra.journal_entry_id OR (je.source_type = 'bank_reconciliation' AND je.source_id = ra.id)) " +
    "WHERE ra.entity_id = $1 AND ra.tipo = 'iva-comision') " +
    'SELECT f.fee_id, f.kind, je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date, ' +
    'm.entry_number AS mirror_number, m.entry_date::text AS mirror_date, ' +
    '(SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) FROM journal_entry_lines l ' +
    `WHERE l.journal_entry_id = je.id AND l.account_id IN ${role('iva_acreditable')})::text AS iva, ` +
    'b.base::text AS fee_base, b.parked::text AS fee_parked ' +
    'FROM fee f JOIN journal_entries je ON je.id = f.id ' +
    "LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted' " +
    `LEFT JOIN LATERAL ( SELECT SUM(l.debit_amount) FILTER (WHERE l.account_id IN ${role('comision_bancaria')}) AS base, ` +
    `SUM(l.debit_amount) FILTER (WHERE l.account_id IN ${role('iva_pendiente_acreditar')}) AS parked ` +
    'FROM journal_entries fe JOIN journal_entry_lines l ON l.journal_entry_id = fe.id ' +
    "WHERE f.kind = 'release' AND fe.entity_id = $1 AND fe.status = 'posted' AND fe.source_type = $5 " +
    'AND fe.source_id = je.source_id AND fe.reversed_by_entry_id IS NULL ) b ON true ' +
    'WHERE (je.entry_date >= $2::date AND je.entry_date <= $3::date) ' +
    'OR (m.entry_date >= $2::date AND m.entry_date <= $3::date) ' +
    'ORDER BY je.entry_date, je.entry_number';
  // MNE-001-1308: the figures and the rows, pinned; the laterals between them are what the note had applied and given
  // back on each side of the range, which the integration spec of that task reads over real rows.
  const ISSUED_NOTES_FIGURES =
    'SELECT cn.id::text, cn.credit_note_number, cn.type, cn.status, cn.invoice_id::text, ' +
    'cn.subtotal::text, cn.tax_amount::text, cn.total_amount::text, ' +
    'je.id::text AS entry_id, je.entry_number, je.entry_date::text AS entry_date, ' +
    'm.entry_number AS mirror_number, m.entry_date::text AS mirror_date, ' +
    '(SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) FROM journal_entry_lines l ' +
    `WHERE l.journal_entry_id = je.id AND l.account_id IN ${role('iva_trasladado')})::text AS iva, ` +
    '(SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) FROM journal_entry_lines l ' +
    `WHERE l.journal_entry_id = je.id AND l.account_id IN ${role('iva_trasladado_no_cobrado')})::text AS parked, ` +
    'i.invoice_number, i.total_amount::text AS invoice_total, i.tax_amount::text AS invoice_tax, ' +
    'i.exchange_rate::text AS invoice_rate, i.terms, i.memo, i.cfdi_uuid, ';
  const ISSUED_NOTES_ROWS =
    'FROM credit_notes cn ' +
    "JOIN journal_entries je ON je.id = cn.journal_entry_id AND je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'credit_note' " +
    "LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = $1 AND m.status = 'posted' " +
    'LEFT JOIN invoices i ON i.id = cn.invoice_id AND i.entity_id = $1 ';
  const ISSUED_NOTES_FILTER =
    "WHERE cn.entity_id = $1 AND cn.status <> 'draft' " +
    'AND ((je.entry_date >= $2::date AND je.entry_date <= $3::date) OR (m.entry_date >= $2::date AND m.entry_date <= $3::date) ' +
    "OR (je.entry_date < $2::date AND cn.status <> 'void' AND m.id IS NULL AND cn.type <> 'anticipo' " +
    'AND LEAST(a.own_before + a.other_before + r.refunded_before, a.own_end + a.other_end + r.refunded_end) < cn.total_amount)) ' +
    'ORDER BY cn.credit_note_number';
  const readsIssuedNotes = (text: string): void => {
    expect(text.startsWith(ISSUED_NOTES_FIGURES)).toBe(true);
    expect(text).toContain(ISSUED_NOTES_ROWS);
    expect(text.endsWith(ISSUED_NOTES_FILTER)).toBe(true);
  };

  it('bank fees: each fee entry of the month with what it moved on 1130, its mirror and its fee\'s base, on the caller\'s client', async () => {
    // By hand: a release of 40.0000 whose bank_fee entry debited 6310 by 250.00 and 1135 by 40.00.
    const row = {
      fee_id: 'mov-1', kind: 'release', entry_id: 'je-1', entry_number: 'JE-0101', entry_date: '2026-06-12',
      mirror_number: null, mirror_date: null, iva: '40.0000', fee_base: '250.0000', fee_parked: '40.0000',
    };
    const { clientQuery, client } = onClient([row]);
    const sources = { release: 'bank_fee_vat_release', fee: 'bank_fee' };
    expect(await queryBankFeeVatEntriesInRange(ENTITY, '2026-06-01', '2026-06-30', sources, client)).toEqual([row]);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, '2026-06-01', '2026-06-30', 'bank_fee_vat_release', 'bank_fee']);
    expect(folded(text)).toBe(BANK_FEES);
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('bank fees read through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryBankFeeVatEntriesInRange(ENTITY, '2026-07-01', '2026-07-31', { release: 'r', fee: 'f' })).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(folded(sql(0))).toBe(BANK_FEES);
    expect(params(0)).toEqual([ENTITY, '2026-07-01', '2026-07-31', 'r', 'f']);
  });

  it('issued notes: each note whose entry or mirror is in the month, or that had something left to give back, with what its entry moved on 2120 and 2125, on the caller\'s client', async () => {
    // By hand: a note of 1 000.00 + 160.00 whose entry debited 2120 by 160.00 and 2125 by nothing.
    const row = {
      id: 'cn-1', credit_note_number: 'NC-0001', type: 'devolucion', status: 'issued', invoice_id: null,
      subtotal: '1000.0000', tax_amount: '160.0000', total_amount: '1160.0000',
      entry_id: 'je-2', entry_number: 'JE-0102', entry_date: '2026-06-15', mirror_number: null, mirror_date: null,
      iva: '160.0000', parked: '0', invoice_number: null, invoice_total: null, invoice_tax: null,
      invoice_rate: null, terms: null, memo: null, cfdi_uuid: null, owed: null,
      own_before: '0', own_end: '0', other_before: '0', other_end: '1160.0000', refunded_before: '0', refunded_end: '0',
    };
    const { clientQuery, client } = onClient([row]);
    expect(await queryIssuedCreditNoteEntriesInRange(ENTITY, '2026-06-01', '2026-06-30', 'America/Monterrey', client)).toEqual([row]);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = call(clientQuery);
    expect(values).toEqual([ENTITY, '2026-06-01', '2026-06-30', 'America/Monterrey']);
    readsIssuedNotes(folded(text));
    expect(String(text)).not.toContain(COUNTED_BY_E1_2);
  });

  it('issued notes read through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIssuedCreditNoteEntriesInRange(ENTITY, '2026-07-01', '2026-07-31', 'America/Monterrey')).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    readsIssuedNotes(folded(sql(0)));
    expect(params(0)).toEqual([ENTITY, '2026-07-01', '2026-07-31', 'America/Monterrey']);
  });
});

describe('general ledger', () => {
  it('filters by account id, code and dates in a stable parameter order', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryLedgerRows(ENTITY, { accountId: 'acc-1', startDate: '2026-01-01', endDate: '2026-03-31', limit: 50, offset: 10 });
    expect(sql(0)).toMatch(/WHERE a\.entity_id = \$1 AND je\.status = 'posted' AND a\.id = \$2 AND je\.entry_date >= \$3 AND je\.entry_date <= \$4/);
    expect(params(0)).toEqual([ENTITY, 'acc-1', '2026-01-01', '2026-03-31', 50, 10]);
  });

  it('accepts an account code, which is what a person types', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryLedgerRows(ENTITY, { accountCode: '1110', limit: 101 });
    expect(sql(0)).toMatch(/AND a\.code = \$2/);
    expect(params(0)).toEqual([ENTITY, '1110', 101, 0]);
  });

  it('counts with exactly the same predicate it selects with', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '412' }] });
    await countLedgerRows(ENTITY, { accountCode: '1110', startDate: '2026-01-01' });
    expect(sql(0)).toMatch(/SELECT COUNT\(\*\) as count/);
    expect(sql(0)).toMatch(/AND a\.code = \$2 AND je\.entry_date >= \$3/);
    expect(params(0)).toEqual([ENTITY, '1110', '2026-01-01']);
  });

  it('reports the true total next to a short page', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '412' }] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ debit_amount: '10.0000', credit_amount: null }, { debit_amount: null, credit_amount: '4.0000' }],
    });
    const gl = await getGeneralLedger(ENTITY, { limit: 2 });
    expect(gl.total).toBe(412);
    expect(gl.rows).toHaveLength(2);
    expect(gl.period_debits).toBe('10.0000');
    expect(gl.period_credits).toBe('4.0000');
  });

  it('treats a null amount as zero without turning it into NaN', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ debit_amount: null, credit_amount: null }] });
    const gl = await getGeneralLedger(ENTITY, { limit: 10 });
    expect(gl.period_debits).toBe('0.0000');
  });
});

describe('ageing', () => {
  it('receivables: only open invoices with something still due', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedReceivableRows(ENTITY, { asOfDate: '2026-08-25' });
    expect(sql(0)).toMatch(/i\.status IN \('sent', 'viewed', 'partially_paid', 'overdue'\)/);
    expect(sql(0)).toMatch(/AND i\.amount_due > 0/);
    expect(sql(0)).toMatch(/\(\$2::date - i\.due_date\) as days_overdue/);
    expect(params(0)).toEqual([ENTITY, '2026-08-25']);
  });

  it('payables: only bills that are approved, posted or partly paid', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-25' });
    expect(sql(0)).toMatch(/b\.status IN \('approved', 'posted', 'partially_paid'\)/);
    expect(sql(0)).toMatch(/AND b\.amount_due > 0/);
  });

  it('orders by party for the API and by age for a human chasing money', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-25', order: 'party' });
    expect(sql(0)).toMatch(/ORDER BY v\.company_name, b\.due_date/);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-25', order: 'overdue' });
    expect(sql(1)).toMatch(/ORDER BY days_overdue DESC, v\.company_name/);
  });

  it('the order option cannot smuggle SQL in: it is a closed choice', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-25', order: 'x; DROP TABLE bills' as never });
    expect(sql(0)).toMatch(/ORDER BY v\.company_name, b\.due_date$/);
    expect(sql(0)).not.toMatch(/DROP TABLE/);
  });

  // MNE-001-648 (#596): a stated cutoff reads what was owed that day.
  it('receivables as of the cutoff: the balance of that day, its book value and the void after it, in one query', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // #1504: the instants of the day are cut on the entity's calendar, its `zona_horaria`.
    vi.mocked(getPolicy).mockResolvedValueOnce({ value: 'America/Hermosillo' } as never);
    await queryAgedReceivableRows(ENTITY, { asOfDate: '2026-08-31', reconstruct: true });
    expect(getPolicy).toHaveBeenLastCalledWith({ tenantId: 'ten-1', entityId: ENTITY }, 'zona_horaria', undefined);
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    expect(sql(0)).toContain(flat(`CROSS JOIN LATERAL (SELECT ${amountDueAsOfSql('$2', '$4')} AS amount_due OFFSET 0) d`));
    expect(sql(0)).toContain(flat(`${bookAmountDueSql('i', '$1', 'd.amount_due')} as book_amount_due`));
    expect(sql(0)).toMatch(/ROUND\(d\.amount_due \* i\.exchange_rate, CASE \(SELECT functional_currency /);
    expect(sql(0)).toMatch(/\(\$2::date - i\.due_date\) as days_overdue/);
    expect(sql(0)).toMatch(/WHERE i\.entity_id = \$1 AND i\.invoice_date <= \$2::date/);
    expect(sql(0)).toContain(flat(`(i.status <> ALL($3::text[]) OR (i.status = 'void' AND ${voidedAfterSql('$2')}))`));
    expect(sql(0)).toMatch(/AND d\.amount_due > 0/);
    expect(sql(0)).not.toMatch(/i\.amount_due/);
    expect(params(0)).toEqual([ENTITY, '2026-08-31', ['draft', 'void', 'cancelled'], 'America/Hermosillo']);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  // MNE-001-649 (#596): payables read the same way.
  it('payables as of the cutoff: the balance of that day, its book value and the void after it, in one query', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-31', reconstruct: true });
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    expect(sql(0)).toContain(flat(`CROSS JOIN LATERAL (SELECT ${billAmountDueAsOfSql('$2')} AS amount_due OFFSET 0) d`));
    expect(sql(0)).toContain(flat(`${bookAmountDueSql('b', '$1', 'd.amount_due')} as book_amount_due`));
    expect(sql(0)).toMatch(/\(\$2::date - b\.due_date\) as days_overdue/);
    expect(sql(0)).toMatch(/WHERE b\.entity_id = \$1 AND b\.bill_date <= \$2::date/);
    expect(sql(0)).toContain(flat(`(b.status <> ALL($3::text[]) OR (b.status = 'void' AND ${voidedAfterSql('$2', 'b')}))`));
    expect(sql(0)).toMatch(/AND d\.amount_due > 0/);
    expect(sql(0)).not.toMatch(/IN \('approved', 'posted', 'partially_paid'\)/);
    expect(params(0)).toEqual([ENTITY, '2026-08-31', ['draft', 'pending_approval', 'void', 'cancelled']]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('the bill balance of a day subtracts what stood by then: cash, discount, notes and a short pay', () => {
    const asOf = billAmountDueAsOfSql('$2');
    expect(asOf).toMatch(/COALESCE\(pa\.applied_on, p\.payment_date\) <= \$2::date/);
    expect(asOf).toMatch(/p\.reversed_at::date > \$2::date/);
    expect(asOf).toMatch(/pa\.unapplied_at::date > \$2::date/);
    expect(asOf).toMatch(/pa\.amount_applied \+ COALESCE\(pa\.discount_amount, 0\)/);
    expect(asOf).toMatch(/je\.source_type = 'vendor_credit_note'/);
    expect(asOf).toMatch(/je\.entry_date <= \$2::date/);
    expect(asOf).toMatch(/ORDER BY last\.created_at DESC/);
  });

  it('the report says which balances it read, for receivables and payables alike', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    expect((await getAgedReceivables(ENTITY, { asOfDate: '2026-08-31', reconstruct: true })).balance_basis).toBe('as_of_date');
    expect((await getAgedReceivables(ENTITY, { asOfDate: '2026-08-31' })).balance_basis).toBe('current');
    expect((await getAgedPayables(ENTITY, { asOfDate: '2026-08-31', reconstruct: true })).balance_basis).toBe('as_of_date');
    expect((await getAgedPayables(ENTITY, { asOfDate: '2026-08-31' })).balance_basis).toBe('current');
    expect(sql(1)).toMatch(/i\.status IN \('sent', 'viewed', 'partially_paid', 'overdue'\) AND i\.amount_due > 0/);
    // Each payables report reads its bills, then the balances in the entity's favour of the same day (MNE-001-898).
    expect(sql(3)).toMatch(/vp\.payment_date <= \$3::date/);
    expect(sql(4)).toMatch(/b\.status IN \('approved', 'posted', 'partially_paid'\)\s+AND b\.amount_due > 0/);
    expect(sql(5)).toMatch(/AND vp\.status = 'completed' AND/);
  });

  // MNE-001-647 (#596). MXN 1 000 + 2 000 and USD 3 000 at 17.50 (book
  // 52 500): the defect printed one total, 6 000.
  const MIXED = [
    { currency_code: 'MXN', amount_due: '1000.0000', book_amount_due: '1000.0000' },
    { currency_code: 'USD', amount_due: '3000.0000', book_amount_due: '52500.0000' },
    { currency_code: 'MXN', amount_due: '2000.0000', book_amount_due: '2000.0000' },
  ];

  it('the currency and the book value come in the statement that reads the rows: one query', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedReceivableRows(ENTITY, { asOfDate: '2026-08-25' });
    expect(sql(0)).toMatch(/i\.currency_code, i\.total_amount, i\.amount_due,/);
    expect(sql(0)).toContain(`${bookAmountDueSql('i', '$1')} as book_amount_due`);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryAgedPayableRows(ENTITY, { asOfDate: '2026-08-25' });
    expect(sql(1)).toMatch(/b\.currency_code, b\.total_amount, b\.amount_due,/);
    expect(sql(1)).toContain(`${bookAmountDueSql('b', '$1')} as book_amount_due`);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('the book value is the balance at the rate the document was posted at, and the balance itself in the functional currency', () => {
    expect(bookAmountDueSql('i', '$1')).toBe(
      'CASE WHEN i.currency_code IS NULL OR i.currency_code = ' +
        '(SELECT functional_currency FROM legal_entities WHERE id = $1) ' +
        // MNE-001-862: rounded to the minor unit of the functional currency, as the posting is.
        'THEN i.amount_due ELSE ROUND(i.amount_due * i.exchange_rate, ' +
        `${minorUnitDecimalsSql('(SELECT functional_currency FROM legal_entities WHERE id = $1)')})::numeric(19,4) END`
    );
  });

  it('totals per currency and never across: dollars are not added to pesos', () => {
    expect(totalAging(MIXED)).toEqual({
      totals_by_currency: [
        { currency_code: 'MXN', documents: 2, amount_due: '3000.0000', book_amount_due: '3000.0000' },
        { currency_code: 'USD', documents: 1, amount_due: '3000.0000', book_amount_due: '52500.0000' },
      ],
      total_book_amount_due: '55500.0000',
    });
    expect(JSON.stringify(totalAging(MIXED))).not.toContain('6000');
  });

  it('an empty listing totals nothing, at the scale asked for', () => {
    expect(totalAging([], 2)).toEqual({ totals_by_currency: [], total_book_amount_due: '0.00' });
  });

  it('receivables are totalled over every open document, not over the page', async () => {
    mockQuery.mockResolvedValueOnce({ rows: MIXED });
    const aging = await getAgedReceivables(ENTITY, { asOfDate: '2026-08-25', limit: 1 });
    expect(aging.rows).toHaveLength(1);
    expect(aging.total).toBe(3);
    expect(aging.totals_by_currency.map((t) => [t.currency_code, t.documents])).toEqual([['MXN', 2], ['USD', 1]]);
    expect(aging.total_book_amount_due).toBe('55500.0000');
    expect(aging).not.toHaveProperty('total_due');
  });

  it('payables total the same way', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { currency_code: 'MXN', amount_due: '1160.0000', book_amount_due: '1160.0000' },
        { currency_code: 'MXN', amount_due: '2900.0000', book_amount_due: '2900.0000' },
      ],
    }).mockResolvedValueOnce({ rows: [{ credit_number: 'VCR-1', amount_left: '116.0000' }, { credit_number: 'VCR-2', amount_left: '0.4000' }] });
    const aging = await getAgedPayables(ENTITY, { asOfDate: '2026-08-25' });
    expect(aging.totals_by_currency).toEqual([
      { currency_code: 'MXN', documents: 2, amount_due: '4060.0000', book_amount_due: '4060.0000' },
    ]);
    // MNE-001-898: what a vendor owes the entity is a figure of its own, never off what is due.
    expect(aging.total_book_amount_due).toBe('4060.0000');
    expect(aging.total_vendor_credits).toBe('116.4000');
  });
});

describe('resolvePeriodRange — the entity owns the definition of a period', () => {
  it('prefers a fiscal period matched by name over calendar arithmetic', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'fp-8', period_name: 'August 2026', start_date: '2026-08-01', end_date: '2026-08-31' }],
    });
    const range = await resolvePeriodRange(ENTITY, 'August 2026');
    expect(range.fiscal_period_id).toBe('fp-8');
    expect(range.matched_fiscal_period).toBe(true);
    // Read inside the firm the process works under.
    expect(params(0)).toEqual([ENTITY, 'August 2026', 'ten-1']);
  });

  it('falls back to the calendar month and SAYS it did not match a period', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // no period named 2026-02
    mockQuery.mockResolvedValueOnce({ rows: [] }); // none with those exact bounds
    const range = await resolvePeriodRange(ENTITY, '2026-02');
    expect(range).toMatchObject({
      start_date: '2026-02-01',
      end_date: '2026-02-28',
      matched_fiscal_period: false,
    });
  });

  it('gets February right in a leap year', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await resolvePeriodRange(ENTITY, '2028-02')).end_date).toBe('2028-02-29');
  });

  it('adopts a fiscal period whose bounds coincide with the calendar expression', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'fp-1', period_name: '2026-01', start_date: '2026-01-01', end_date: '2026-01-31' }],
    });
    const range = await resolvePeriodRange(ENTITY, '2026-01');
    expect(range.fiscal_period_id).toBe('fp-1');
    expect(range.matched_fiscal_period).toBe(true);
  });

  it('understands quarters and fiscal years', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    expect(await resolvePeriodRange(ENTITY, '2026-Q3')).toMatchObject({ start_date: '2026-07-01', end_date: '2026-09-30' });
    expect(await resolvePeriodRange(ENTITY, 'FY2026')).toMatchObject({ start_date: '2026-01-01', end_date: '2026-12-31' });
  });

  // MNE-001-1034. Answers by the SQL asked, so the case does not depend on the order of the reads.
  const calendarOf = (startMonth: number, stored: Record<number, [string, string]> = {}, known = true) =>
    mockQuery.mockImplementation(async (sql: string, values: unknown[]) => {
      if (!/fiscal_year_start_month/.test(sql)) return { rows: [] };
      const dates = stored[values[1] as number];
      return { rows: known ? [{ start_month: startMonth, start_date: dates?.[0] ?? null, end_date: dates?.[1] ?? null }] : [] };
    });

  it('a year is the fiscal year of the entity, stored or not (MNE-001-1034)', async () => {
    const july2027 = { start_date: '2026-07-01', end_date: '2027-06-30', matched_fiscal_period: false, fiscal_year: true };
    calendarOf(7);
    expect(await resolvePeriodRange(ENTITY, '2027')).toEqual({ ...july2027, period_name: '2027' });
    calendarOf(7, { 2027: ['2026-07-01', '2027-06-30'] });
    expect(await resolvePeriodRange(ENTITY, 'FY2027')).toEqual({ ...july2027, period_name: 'FY2027' });
    // The stored year wins over the computed one: a year that began later.
    calendarOf(7, { 2027: ['2026-10-15', '2027-06-30'] });
    expect((await resolvePeriodRange(ENTITY, '2027')).start_date).toBe('2026-10-15');
  });

  it('the first year of a company starts on the day it was incorporated, stored or not (MNE-001-348)', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      ({ rows: /fiscal_year_start_month/.test(sql) ? [{ start_month: 1, start_date: null, end_date: null, incorporated_on: '2026-12-10' }] : [] }));
    expect(await resolvePeriodRange(ENTITY, '2026')).toEqual({
      start_date: '2026-12-10', end_date: '2026-12-31', period_name: '2026', matched_fiscal_period: false, fiscal_year: true,
    });
    // The year after it is the calendar one, and answers as it always did.
    expect(await resolvePeriodRange(ENTITY, '2027')).toStrictEqual({
      start_date: '2027-01-01', end_date: '2027-12-31', period_name: '2027', matched_fiscal_period: false,
    });
    // December has the bounds of that year: the year is never answered with the month's period.
    expect(mockQuery.mock.calls.filter((c) => /end_date = \$3/.test(String(c[0])) && c[1][1] === '2026-12-10')).toEqual([]);
  });

  it('a year is the one written, never its last two digits in the 1900s (MNE-001-1034)', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      ({ rows: /fiscal_year_start_month/.test(sql) ? [{ start_month: 1, start_date: null, end_date: null, incorporated_on: null }] : [] }));
    const range = async (expr: string) => {
      const r = await resolvePeriodRange(ENTITY, expr);
      return [r.start_date, r.end_date];
    };
    expect(await range('0099')).toEqual(['0099-01-01', '0099-12-31']);
    expect(await range('FY0026')).toEqual(['0026-01-01', '0026-12-31']);
    expect(await range('0026-02')).toEqual(['0026-02-01', '0026-02-28']);
    expect(await range('0026-Q1')).toEqual(['0026-01-01', '0026-03-31']);
    expect(await range('0026..2026')).toEqual(['0026-01-01', '2026-12-31']);
    calendarOf(7);
    expect(await range('0100')).toEqual(['0099-07-01', '0100-06-30']);
    await expect(resolvePeriodRange(ENTITY, '0000')).rejects.toThrow('No period matches "0000"');
    await expect(resolvePeriodRange(ENTITY, '2026..0026')).rejects.toThrow('before it starts');
  });

  it('the year whose first day would be in the year 0000 is refused as 0000 is, in every form and month (MNE-001-1034)', async () => {
    const start = async (expr: string) => (await resolvePeriodRange(ENTITY, expr)).start_date;
    for (const month of [2, 7, 12]) {
      calendarOf(month);
      for (const expr of ['0001', 'FY0001', 'fy0001', '0001..2027', 'FY0001..FY0001', '0001..0002']) {
        await expect(resolvePeriodRange(ENTITY, expr), `${month} ${expr}`).rejects.toThrow(`No period matches "${expr.split('..')[0]}"`);
      }
      expect(await start('0002')).toBe(`0001-${String(month).padStart(2, '0')}-01`);
      expect(await start('0002..2027')).toBe(`0001-${String(month).padStart(2, '0')}-01`);
      // A month and a quarter are of the calendar, and those of the year 1 are dates.
      expect(await start('0001-01')).toBe('0001-01-01');
      expect(await start('0001-Q1')).toBe('0001-01-01');
    }
    calendarOf(1);
    expect(await start('0001')).toBe('0001-01-01');
    expect(await start('FY0001..2027')).toBe('0001-01-01');
    // The dates of a stored year win over the computed ones here too.
    calendarOf(7, { 1: ['0001-01-15', '0001-06-30'] });
    expect(await start('0001')).toBe('0001-01-15');
  });

  it('only a month may find a period that starts after its first day (MNE-001-348)', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await resolvePeriodRange(ENTITY, '2026-05');
    await resolvePeriodRange(ENTITY, '2026-Q2');
    const asked = mockQuery.mock.calls.filter((c) => /end_date = \$3/.test(String(c[0])));
    expect(asked.map((c) => c[1])).toEqual([
      [ENTITY, '2026-05-01', '2026-05-31', true, 'ten-1'], [ENTITY, '2026-04-01', '2026-06-30', false, 'ten-1'],
    ]);
  });

  it('a range of years takes both ends from the fiscal years, and a quarter stays of the calendar', async () => {
    calendarOf(7, { 2027: ['2026-07-01', '2027-06-30'] });
    expect(await resolvePeriodRange(ENTITY, '2027..2028')).toMatchObject({ start_date: '2026-07-01', end_date: '2028-06-30', fiscal_year: true });
    const quarter = await resolvePeriodRange(ENTITY, '2027-Q1');
    expect(quarter).toEqual({ start_date: '2027-01-01', end_date: '2027-03-31', period_name: '2027-Q1', matched_fiscal_period: false });
    expect(await resolvePeriodRange(ENTITY, '2027-01..2027')).toMatchObject({ start_date: '2027-01-01', end_date: '2027-06-30', fiscal_year: true });
  });

  it('a January entity answers what it always answered, key by key', async () => {
    const before = { start_date: '2026-01-01', end_date: '2026-12-31', period_name: '2026', matched_fiscal_period: false };
    calendarOf(1);
    expect(await resolvePeriodRange(ENTITY, '2026')).toStrictEqual(before);
    calendarOf(1, { 2026: ['2026-01-01', '2026-12-31'] });
    expect(await resolvePeriodRange(ENTITY, '2026')).toStrictEqual(before);
    expect(await resolvePeriodRange(ENTITY, '2025..2026')).toStrictEqual({ ...before, start_date: '2025-01-01', period_name: '2025..2026' });
  });

  it('the year is read under the tenant in force, once, and an entity it does not hold tells nothing', async () => {
    calendarOf(7, {}, false);
    expect(await resolvePeriodRange(ENTITY, '2027')).toStrictEqual({
      start_date: '2027-01-01', end_date: '2027-12-31', period_name: '2027', matched_fiscal_period: false,
    });
    const asked = mockQuery.mock.calls.filter((c) => /fiscal_year_start_month/.test(String(c[0])));
    expect(asked).toHaveLength(1);
    expect(asked[0][1]).toEqual([ENTITY, 2027, 'ten-1']);
    expect(String(asked[0][0])).toMatch(/le\.tenant_id = \$3/);
  });

  it('spans a..b by taking the start of one and the end of the other', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const range = await resolvePeriodRange(ENTITY, '2026-01..2026-06');
    expect(range).toMatchObject({ start_date: '2026-01-01', end_date: '2026-06-30' });
  });

  it('refuses a range that runs backwards instead of returning nothing', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await expect(resolvePeriodRange(ENTITY, '2026-06..2026-01')).rejects.toThrow(ValidationError);
  });

  it('names the periods it knows when nothing matches', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // exact
    mockQuery.mockResolvedValueOnce({ rows: [] }); // fuzzy
    mockQuery.mockResolvedValueOnce({ rows: [{ period_name: 'January 2026' }] });
    await expect(resolvePeriodRange(ENTITY, 'brumario')).rejects.toThrow(/Known periods: January 2026/);
  });

  it('spans several periods when one name matches many', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // no exact match
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 'fp-1', period_name: 'Q1 M1', start_date: '2026-01-01', end_date: '2026-01-31' },
        { id: 'fp-2', period_name: 'Q1 M2', start_date: '2026-02-01', end_date: '2026-02-28' },
      ],
    });
    const range = await resolvePeriodRange(ENTITY, 'Q1');
    expect(range).toMatchObject({ start_date: '2026-01-01', end_date: '2026-02-28', matched_fiscal_period: false });
    // Without a single period there is no id to hand on: saying so beats guessing.
    expect(range.fiscal_period_id).toBeUndefined();
  });

  it('every period lookup is scoped to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await resolvePeriodRange(ENTITY, '2026-03');
    for (const call of mockQuery.mock.calls) {
      expect(String(call[0])).toMatch(/entity_id = \$1/);
      expect((call[1] as unknown[])[0]).toBe(ENTITY);
    }
  });
});

// ============================================================
// THE KEY IS THE IDENTITY; THE NAME IS A LABEL (I11 · issue #153)
//
// Three surfaces used to branch on the English label: the agent's tool
// (`report-tools.ts`, which also derived `category` from it), the REST payload
// and `report … --json`. The label is going to be translated, so each section
// and subsection now carries a key that does not change with the language.
// These cases pin the keys the consumers rely on, and that every section has
// one — a section published with an empty key would silently become "other"
// for whoever groups by it.
// ============================================================
describe('report sections carry a stable key', () => {
  const ROWS = [
    { id: 'a', code: '1110', name: 'Bancos', account_type: 'asset', fs_category: 'current_assets', balance: '1000.0000' },
    { id: 'b', code: '1999', name: 'Sin categoría', account_type: 'asset', fs_category: null, balance: '5.0000' },
  ];

  it('the section key is the one the consumers branch on, and the label stays English for now', () => {
    const section = buildBalanceSheetSection(ROWS, ['asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(section.key).toBe('assets');
    expect(section.name).toBe('Assets');
  });

  it('subsection keys are the stored fs_category, not the prettified label', () => {
    const section = buildBalanceSheetSection(ROWS, ['asset'], { key: 'assets', name: 'Assets' }, 1);
    const byKey = Object.fromEntries(section.subsections.map((s) => [s.key, s.name]));
    expect(byKey).toEqual({ current_assets: 'Current Assets', other: 'Other' });
  });

  it('every subsection has a non-empty key', () => {
    const section = buildBalanceSheetSection(ROWS, ['asset'], { key: 'assets', name: 'Assets' }, 1);
    expect(section.subsections.every((s) => s.key.length > 0)).toBe(true);
    expect(section.subsections).not.toHaveLength(0);
  });
});

/**
 * What the firm publishes on the chain has to be the same number the firm
 * reports to itself. This function is the single place where that figure is
 * computed, so the reader of the aggregates cannot drift away from the income
 * statement by re-deriving it with its own SQL.
 */
describe('getPeriodMovementByAccountType — the published figure and the income statement', () => {
  const PERIOD = 'fp-08';
  /** `params` hands back `any`; the bound list is read as values, not as a shape. */
  const bound = () => params(0) as unknown[];

  /** A grouped row the way Postgres hands it back: money and counts as strings. */
  const groupRow = (
    account_type: string,
    debit_total: string,
    credit_total: string,
    transaction_count = '1'
  ) => ({ account_type, debit_total, credit_total, transaction_count, currency_code: 'MXN' });

  it('a sales return does not inflate revenue: the section sign is applied once', async () => {
    // Sale 10 000 (credit) and a sales return 2 000 (debit) both land in
    // `revenue`. The firm's income statement reports 8 000; flipping the sign
    // per ROW — or abs()-ing it — would publish 12 000.
    mockQuery.mockResolvedValueOnce({ rows: [groupRow('revenue', '2000.00', '10000.00', '2')] });
    const [revenue] = await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(revenue.total).toBe('8000.0000');
  });

  it('a purchase return does not inflate expenses either', async () => {
    // Cost 3 000 (debit) less a purchase return 1 000 (credit) is 2 000.
    mockQuery.mockResolvedValueOnce({ rows: [groupRow('expense', '3000.00', '1000.00')] });
    const [expense] = await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(expense.total).toBe('2000.0000');
  });

  it('debit-natural types keep the debit-positive sign, credit-natural ones flip', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        groupRow('asset', '500.00', '0.00'),
        groupRow('liability', '0.00', '700.00'),
        groupRow('equity', '0.00', '900.00'),
        groupRow('expense', '300.00', '0.00'),
      ],
    });
    const byType = Object.fromEntries(
      (await getPeriodMovementByAccountType(ENTITY, PERIOD)).map((m) => [m.account_type, m.total])
    );
    expect(byType).toEqual({
      asset: '500.0000',
      liability: '700.0000',
      equity: '900.0000',
      expense: '300.0000',
    });
  });

  it('the count is of entries, not of lines: a privacy threshold counts documents', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [groupRow('revenue', '0.00', '100.00', '3')] });
    const [revenue] = await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(revenue.transaction_count).toBe(3);
    expect(sql(0)).toContain('COUNT(DISTINCT je.id)');
  });

  it('the closing entry is excluded exactly where the panel excludes it', async () => {
    // Default panel value: the income statement drops closing entries, the
    // trial balance keeps them. The annual sweep must not show up as revenue.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(criterioDeCierreEnInformes).toHaveBeenCalledWith(ENTITY);
    expect(bound()[2]).toEqual(['asset', 'liability', 'equity']);
    expect(sql(0)).toContain('a.account_type = ANY($3::text[]) OR NOT');
  });

  it('both panel flags reach the query, not just one', async () => {
    (criterioDeCierreEnInformes as unknown as Mock).mockResolvedValueOnce({
      valor: 'ambos_con_cierre',
      enEstadoDeResultados: true,
      enBalanza: true,
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(bound()[2]).toEqual(['revenue', 'expense', 'asset', 'liability', 'equity']);
  });

  it('a panel that keeps the closing entry nowhere hands an empty list, not a missing filter', async () => {
    (criterioDeCierreEnInformes as unknown as Mock).mockResolvedValueOnce({
      valor: 'ninguno_con_cierre',
      enEstadoDeResultados: false,
      enBalanza: false,
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(bound()[2]).toEqual([]);
  });

  it('the movement is scoped to the entity, the period and what is posted', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getPeriodMovementByAccountType(ENTITY, PERIOD);
    expect(sql(0)).toContain("je.entity_id = $1 AND je.fiscal_period_id = $2 AND je.status = 'posted'");
    expect(bound()[0]).toBe(ENTITY);
    expect(bound()[1]).toBe(PERIOD);
  });
});

describe('getTrialBalance({ rollUp }) — #323: a ledger account carries its subaccounts', () => {
  const ANCESTRY = [
    { account_id: 'id-1100', account_level: 1, ancestors: [] },
    { account_id: 'id-1110', account_level: 2, ancestors: ['id-1100'] },
    { account_id: 'id-1111', account_level: 3, ancestors: ['id-1110', 'id-1100'] },
  ];
  const answer = (sqlText: string) =>
    /WITH RECURSIVE up/.test(sqlText)
      ? { rows: ANCESTRY }
      : { rows: [tbRow('1100', '0', '0'), tbRow('1110', '10', '0'), tbRow('1111', '90', '30')] };

  it('sums the subtree, cuts the level AFTER the sum and foots the own figures once', async () => {
    mockQuery.mockImplementation(async (q: string) => answer(q));
    const report = await getTrialBalance(ENTITY, { rollUp: true, maxLevel: 2 });
    expect(report.rows.map((r) => [r.account_code, r.debit_total, r.credit_total])).toEqual([
      ['1100', '100.0000', '30.0000'],
      ['1110', '100.0000', '30.0000'],
    ]);
    // The SQL never saw maxLevel: cutting there would drop 1111's money.
    const tbCall = mockQuery.mock.calls.find((c) => !/WITH RECURSIVE up/.test(String(c[0])));
    expect(String(tbCall?.[0])).not.toMatch(/account_level\s*<=/);
    expect(report.totals.total_debits).toBe('100.0000');
    expect(report.totals.total_credits).toBe('30.0000');
  });

  it('a level cut alone rolls up too: --level never drops the deeper levels\' money (#100)', async () => {
    mockQuery.mockImplementation(async (q: string) => answer(q));
    const report = await getTrialBalance(ENTITY, { maxLevel: 2 });
    expect(report.rows.map((r) => [r.account_code, r.debit_total, r.credit_total])).toEqual([
      ['1100', '100.0000', '30.0000'],
      ['1110', '100.0000', '30.0000'],
    ]);
    expect(mockQuery.mock.calls.some((c) => /account_level\s*<=/.test(String(c[0])))).toBe(false);
    expect(report.totals.total_debits).toBe('100.0000');
  });

  it('without rollUp nothing is summed and the ancestry is never read', async () => {
    mockQuery.mockImplementation(async (q: string) => answer(q));
    const report = await getTrialBalance(ENTITY);
    expect(report.rows.find((r) => r.account_code === '1100')?.debit_total).toBe('0');
    expect(mockQuery.mock.calls.some((c) => /WITH RECURSIVE up/.test(String(c[0])))).toBe(false);
  });
});

describe('queryAccountAncestry — one recursive CTE, scoped and cycle-safe', () => {
  it('scopes both sides by entity, ends on a cycle with UNION and maps level and ancestors', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { account_id: 'a', account_level: '1', ancestors: [] },
        { account_id: 'b', account_level: 2, ancestors: ['a'] },
      ],
    });
    const m = await queryAccountAncestry(ENTITY);
    expect(params(0)).toEqual([ENTITY]);
    expect(sql(0)).toContain('p.entity_id = $1');
    expect(sql(0)).toMatch(/UNION SELECT/);
    expect(sql(0)).not.toContain('UNION ALL');
    expect(m.get('a')).toEqual({ level: 1, ancestors: [] });
    expect(m.get('b')).toEqual({ level: 2, ancestors: ['a'] });
  });
});

// ============================================================
// MNE-001-616 · the three ledger sums that lived in ar-ap-posting.ts and
// opening-balance.ts, moved here verbatim. Each test pins the predicates
// that decide the figure, the parameter order, and the connection it runs on.
// ============================================================

/** E1.2 counts five copies of this sum in report-service.ts: a moved read must not add a sixth. */
const E1_2_COUNTED_SUM = 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))';

describe('queryLedgerNetsWithoutReversalPairs — the opening check\'s ledger (MNE-001-616)', () => {
  it('every account of the entity, with its parent, net at the cut, reversal pairs left out', async () => {
    const rows = [
      { id: 'id-1110', code: '1110', parent_code: null, normal_balance: 'debit', codigo_agrupador_sat: '102.01', net: '1000.0000' },
      { id: 'id-3100', code: '3100', parent_code: null, normal_balance: 'credit', codigo_agrupador_sat: null, net: '-1000.0000' },
    ];
    mockQuery.mockResolvedValueOnce({ rows });
    expect(await queryLedgerNetsWithoutReversalPairs(ENTITY, '2026-01-01')).toEqual(rows);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, '2026-01-01']);
    const s = sql(0);
    expect(s).toMatch(
      /^SELECT a\.id, a\.code, p\.code AS parent_code, a\.normal_balance, a\.codigo_agrupador_sat, COALESCE\(SUM\(COALESCE\(l\.debit_amount, 0\) - COALESCE\(l\.credit_amount, 0\)\) FILTER \(WHERE e\.id IS NOT NULL\), 0\)::text AS net FROM accounts a/
    );
    // An account without lines still comes back, at zero: LEFT JOINs, and the
    // entry's predicates inside its ON so a draft line is dropped, not its account.
    expect(s).toContain('LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = a.entity_id');
    expect(s).toContain('LEFT JOIN journal_entry_lines l ON l.account_id = a.id');
    expect(s).toContain(
      "LEFT JOIN journal_entries e ON e.id = l.journal_entry_id AND e.entity_id = a.entity_id AND e.status = 'posted' AND e.entry_date <= $2::date AND e.reversed_by_entry_id IS NULL AND e.reverses_entry_id IS NULL"
    );
    expect(s).toMatch(/WHERE a\.entity_id = \$1 GROUP BY a\.id, a\.code, p\.code, a\.normal_balance, a\.codigo_agrupador_sat$/);
    expect(s).not.toContain('entry_type');
    expect(s).not.toContain(E1_2_COUNTED_SUM);
  });
});

describe('queryInvoiceEntryNetOnAccount — what a receivable was born with (MNE-001-616)', () => {
  it('the net the invoice\'s own entry left on the account, on the caller\'s transaction client', async () => {
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [{ born: '17500.0001' }] });
    const born = await queryInvoiceEntryNetOnAccount(ENTITY, 'inv-1', 'acc-cxc', { query: clientQuery } as never);
    expect(born).toBe('17500.0001');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(String(text).replace(/\s+/g, ' ')).toBe(
      'SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS born FROM invoices i ' +
        'JOIN journal_entry_lines l ON l.journal_entry_id = i.journal_entry_id ' +
        'WHERE i.id = $1 AND i.entity_id = $2 AND l.account_id = $3'
    );
    expect(values).toEqual(['inv-1', ENTITY, 'acc-cxc']);
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('reads through the pool without a client, and a document with no line reads as null', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ born: null }] });
    expect(await queryInvoiceEntryNetOnAccount(ENTITY, 'inv-1', 'acc-cxc')).toBeNull();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryInvoiceEntryNetOnAccount(ENTITY, 'inv-1', 'acc-cxc')).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(params(0)).toEqual(['inv-1', ENTITY, 'acc-cxc']);
  });
});

describe('queryHeldNoteIvaByCashedReceipt — the held IVA a reversed note gives back (MNE-001-616)', () => {
  it('one statement on the caller\'s client: per cashed receipt, the note\'s held lines summed, entity-scoped', async () => {
    const rows = [{ payment_id: 'pay-A', payment_number: 'PMT-A', invoice_id: 'inv-S', iva: '40.0000', day: '2026-07-10' }];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const out = await queryHeldNoteIvaByCashedReceipt(
      ENTITY,
      { noteEntryId: 'note-je', mirrorEntryId: 'mirror-je' },
      { query: clientQuery } as never
    );
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    const s = String(text).replace(/\s+/g, ' ');
    expect(values).toEqual([ENTITY, 'note-je', 'mirror-je']);
    expect(s).toContain("SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS iva");
    expect(s).toContain('GREATEST(m.entry_date, cp.check_cashed_date)::text AS day');
    expect(s).toContain('JOIN journal_entries je ON je.id = l.journal_entry_id AND je.id = $2 AND je.entity_id = $1');
    expect(s).toContain('JOIN journal_entries m ON m.id = $3 AND m.entity_id = $1');
    expect(s).toContain(
      "JOIN customer_payments cp ON cp.id::text = l.tags -> 'held_restitution' ->> 'payment_id' AND cp.entity_id = $1 " +
        "AND cp.status = 'completed' AND cp.check_cashed_tx_id IS NOT NULL"
    );
    expect(s).toContain("WHERE l.tags ? 'held_restitution'");
    // The cashing is asked for, not joined: a join would sum the note's lines once per cashing entry.
    expect(s).toContain(
      "AND EXISTS (SELECT 1 FROM journal_entries c WHERE c.entity_id = $1 AND c.source_type = 'customer_cheque_cashing' " +
        "AND c.source_id = cp.id AND c.status = 'posted' AND c.reversed_by_entry_id IS NULL AND c.is_reversal = false)"
    );
    expect(s).toMatch(
      /GROUP BY cp\.id, cp\.payment_number, l\.tags -> 'held_restitution' ->> 'invoice_id', m\.entry_date, cp\.check_cashed_date ORDER BY cp\.payment_number$/
    );
    expect(s).not.toContain(E1_2_COUNTED_SUM);
  });

  it('reads through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryHeldNoteIvaByCashedReceipt(ENTITY, { noteEntryId: 'note-je', mirrorEntryId: 'mirror-je' })).toEqual([]);
    expect(params(0)).toEqual([ENTITY, 'note-je', 'mirror-je']);
  });
});

describe('queryOpenInvoicedAdvance — what an anticipo note may still apply (MNE-001-624)', () => {
  // Moved whole from credit-note-service.ts (`openInvoicedAdvance`, MNE-001-515): the customer's invoices and credit
  // notes, each through its own posted, unreversed entry, summed credit-first on the anticipo_clientes role.
  const OPEN_ADVANCE =
    'SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::text AS open ' +
    'FROM ( ' +
    "SELECT journal_entry_id, 'invoice' AS source FROM invoices WHERE entity_id = $1 AND customer_id = $2 " +
    'UNION ALL ' +
    "SELECT journal_entry_id, 'credit_note' FROM credit_notes WHERE entity_id = $1 AND customer_id = $2 " +
    ') doc ' +
    'JOIN journal_entries je ON je.id = doc.journal_entry_id AND je.entity_id = $1 ' +
    'AND je.source_type = doc.source ' +
    "AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL " +
    'JOIN journal_entry_lines l ON l.journal_entry_id = je.id ' +
    'JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = $1 ' +
    "AND ar.qualifier IS NULL AND ar.role = 'anticipo_clientes'";

  it('one statement on the caller\'s transaction client, entity-scoped on both documents, the entry and the role', async () => {
    // By hand: ADV credited 2150 by 1,000.00 and an earlier anticipo note debited it by 400.00 → 600.0000 open.
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [{ open: '600.0000' }] });
    expect(await queryOpenInvoicedAdvance(ENTITY, 'cust-1', { query: clientQuery } as never)).toBe('600.0000');
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(String(text).replace(/\s+/g, ' ').trim()).toBe(OPEN_ADVANCE);
    expect(values).toEqual([ENTITY, 'cust-1']);
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('reads through the pool without a client, and no row reads as zero', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryOpenInvoicedAdvance(ENTITY, 'cust-1')).toBe('0');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(sql(0).trim()).toBe(OPEN_ADVANCE);
    expect(params(0)).toEqual([ENTITY, 'cust-1']);
  });
});

// MNE-001-619 · the two ledger sums of the IVA cash basis and of the
// over-credit census, moved here verbatim with their statements from
// iva-cash-basis.ts and vat-overcredit.ts. Each test pins the whole statement,
// the parameter order and the connection it runs on.
describe('the IVA cash-basis and over-credit reads (MNE-001-619)', () => {
  const folded = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();
  const OVERCREDIT_KEYS = {
    noteSource: 'vendor_credit_note',
    correctionSource: 'vat_overcredit_correction',
    pendingRole: 'iva_pendiente_acreditar',
    creditableRole: 'iva_acreditable',
  };

  it('an issued invoice\'s VAT taken: releases, unstored cash and its notes\' share of 2125, on the caller\'s client', async () => {
    // By hand: 1 000.00 + 160.00 IVA; a collection released 80.0000 and a
    // credit note took 20.0000 back from 2125.
    const row = { released: '80.0000', unknown: '0', notes: '20.0000', tax: '160.0000', total: '1160.0000' };
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [row] });
    const out = await queryIssuedInvoiceVatTaken(ENTITY, 'inv-1', 'iva_trasladado_no_cobrado', { query: clientQuery } as never);
    expect(out).toEqual(row);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([ENTITY, 'inv-1', 'iva_trasladado_no_cobrado']);
    expect(folded(text)).toBe(
      'SELECT COALESCE((SELECT SUM(pa.iva_reclass_amount) FROM payment_allocations pa ' +
        'JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1 ' +
        'WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL), 0)::text AS released, ' +
        'COALESCE((SELECT SUM(pa.amount_applied + pa.withholding_isr_amount + pa.withholding_iva_amount) ' +
        'FROM payment_allocations pa JOIN customer_payments cp ON cp.id = pa.payment_id AND cp.entity_id = $1 ' +
        'WHERE pa.invoice_id = i.id AND pa.unapplied_at IS NULL AND pa.iva_reclass_amount IS NULL), 0)::text AS unknown, ' +
        'COALESCE((SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) FROM credit_notes cn ' +
        "JOIN journal_entries je ON je.entity_id = $1 AND je.source_type = 'credit_note' AND je.source_id = cn.id " +
        "AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL " +
        'JOIN journal_entry_lines l ON l.journal_entry_id = je.id ' +
        'JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = $1 AND ar.role = $3 AND ar.qualifier IS NULL ' +
        'WHERE cn.entity_id = $1 AND cn.invoice_id = i.id), 0)::text AS notes, ' +
        'i.tax_amount::text AS tax, i.total_amount::text AS total FROM invoices i WHERE i.id = $2 AND i.entity_id = $1'
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('an issued invoice\'s VAT taken reads through the pool without a client, and an unknown invoice is undefined', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryIssuedInvoiceVatTaken(ENTITY, 'inv-x', 'iva_trasladado_no_cobrado')).toBeUndefined();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, 'inv-x', 'iva_trasladado_no_cobrado']);
  });

  it('the over-credit census\'s bills: per CFDI bill with IEPS, what corrections put back in 1135, on the caller\'s client', async () => {
    // By hand: two corrections of 20.0000 and 10.0000 put back 30.0000.
    const rows = [{ bill_id: 'bill-1', corrected: '30.0000', correction_entries: 'JE-1, JE-2', roles: 2 }];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const out = await queryVatOvercreditBills('ten-1', { entityId: ENTITY, billId: 'bill-1' }, OVERCREDIT_KEYS, {
      query: clientQuery,
    } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([
      'ten-1', ENTITY, 'vendor_credit_note', 'vat_overcredit_correction', 'iva_pendiente_acreditar', 'iva_acreditable', 'bill-1',
    ]);
    expect(folded(text)).toBe(
      folded(
        'SELECT le.tenant_id, b.id AS bill_id, b.entity_id, le.name AS entity_name, b.bill_number, b.cfdi_uuid, ' +
          'b.tax_amount::text AS header, b.total_amount::text AS total, b.amount_due::text AS amount_due, ' +
          'b.currency_code, le.functional_currency, c.xml_taxes::text AS xml_taxes, c.tax_breakdown, ' +
          'EXISTS (SELECT 1 FROM journal_entries n WHERE n.entity_id = b.entity_id AND n.source_type = $3 AND n.source_id = b.id ' +
          "AND n.status = 'posted' AND n.reversed_by_entry_id IS NULL) AS has_note, " +
          'COALESCE((SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) FROM journal_entries k ' +
          'JOIN journal_entry_lines l ON l.journal_entry_id = k.id ' +
          'JOIN account_roles ar ON ar.account_id = l.account_id AND ar.entity_id = b.entity_id AND ar.role = $5 AND ar.qualifier IS NULL ' +
          "WHERE k.entity_id = b.entity_id AND k.source_type = $4 AND k.source_id = b.id AND k.status = 'posted' " +
          'AND k.reversed_by_entry_id IS NULL), 0)::text AS corrected, ' +
          "(SELECT string_agg(k.entry_number, ', ' ORDER BY k.entry_date, k.entry_number) FROM journal_entries k " +
          "WHERE k.entity_id = b.entity_id AND k.source_type = $4 AND k.source_id = b.id AND k.status = 'posted' " +
          'AND k.reversed_by_entry_id IS NULL) AS correction_entries, ' +
          '(SELECT count(DISTINCT ar.role)::int FROM account_roles ar WHERE ar.entity_id = b.entity_id AND ar.qualifier IS NULL ' +
          'AND ar.role IN ($5, $6)) AS roles ' +
          'FROM (SELECT DISTINCT ON (p.bill_id) p.bill_id, p.entity_id, p.tax_amount AS xml_taxes, p.tax_breakdown ' +
          "FROM pre_registrations p WHERE p.source_type = 'xml_cfdi' AND p.bill_id IS NOT NULL " +
          'ORDER BY p.bill_id, p.created_at, p.id) c ' +
          'JOIN bills b ON b.id = c.bill_id AND b.entity_id = c.entity_id JOIN legal_entities le ON le.id = b.entity_id ' +
          'WHERE le.tenant_id = $1 AND ($2::uuid IS NULL OR le.id = $2::uuid) AND ($7::uuid IS NULL OR b.id = $7::uuid) ' +
          `AND ${sqlKeepsMexicanBooks('le')} AND b.status NOT IN ('void', 'cancelled') ` +
          "AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.tax_breakdown->'traslados') = 'array' " +
          "THEN c.tax_breakdown->'traslados' ELSE '[]'::jsonb END) x " +
          "WHERE lpad(COALESCE(x->>'impuesto', ''), 3, '0') <> '002') " +
          'ORDER BY le.name, b.bill_number, b.id'
      )
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('the over-credit census\'s bills read through the pool without a client, the whole tenant when no entity or bill is named', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryVatOvercreditBills('ten-1', { entityId: null, billId: null }, OVERCREDIT_KEYS)).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([
      'ten-1', null, 'vendor_credit_note', 'vat_overcredit_correction', 'iva_pendiente_acreditar', 'iva_acreditable', null,
    ]);
  });
});

// MNE-001-620 · the two ledger sums of a bank account, moved here verbatim
// from bank-account-service.ts: the book balance its projection reads per row
// (a correlated subquery the projection composes, as bookAmountDueSql) and the
// posted lines the remap guard counts. Each test pins the whole SQL, the
// parameter order and the connection it runs on.
describe('the bank account book balance reads (MNE-001-620)', () => {
  it('the book balance of an account: the lateral\'s subquery, byte for byte, with the account and entity placed', () => {
    const text = postedBalanceOnAccountSql('b.gl_account_id', 'b.entity_id');
    expect(text).toBe(
      'SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0) AS saldo\n' +
        '        FROM journal_entry_lines l\n' +
        '        JOIN journal_entries j ON j.id = l.journal_entry_id\n' +
        '       WHERE l.account_id = b.gl_account_id\n' +
        '         AND j.entity_id = b.entity_id\n' +
        "         AND j.status = 'posted'"
    );
    expect(text).not.toContain(E1_2_COUNTED_SUM);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('with the bank account\'s alias, the book balance is read in that account\'s currency (#1501)', () => {
    const functional = '(SELECT functional_currency FROM legal_entities WHERE id = b.entity_id)';
    expect(postedBalanceOnAccountSql('b.gl_account_id', 'b.entity_id', 'b')).toBe(
      `SELECT COALESCE(SUM(CASE WHEN b.currency_code = ${functional} ` +
        'THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0) ' +
        'ELSE COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0) END), 0) AS saldo\n' +
        '        FROM journal_entry_lines l\n' +
        '        JOIN journal_entries j ON j.id = l.journal_entry_id\n' +
        '       WHERE l.account_id = b.gl_account_id\n' +
        '         AND j.entity_id = b.entity_id\n' +
        "         AND j.status = 'posted'\n" +
        `         AND (b.currency_code = ${functional} OR l.currency_code = b.currency_code)`
    );
  });

  it('the posted lines on an account: count and debit-positive net of posted entries, on the caller\'s client', async () => {
    // By hand: Dr 1 000.00 and Cr 250.00 posted on the account, 2 lines, 750.0000.
    const row = { lines: '2', balance: '750.0000' };
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows: [row] });
    expect(await queryPostedLinesOnAccount(ENTITY, 'acc-1111', { query: clientQuery } as never)).toEqual(row);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual(['acc-1111', ENTITY]);
    expect(String(text).replace(/\s+/g, ' ').trim()).toBe(
      'SELECT COUNT(*)::text AS lines, ' +
        'COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::text AS balance ' +
        'FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id ' +
        "WHERE l.account_id = $1 AND j.entity_id = $2 AND j.status = 'posted'"
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('the posted lines read through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ lines: '0', balance: '0' }] });
    expect(await queryPostedLinesOnAccount(ENTITY, 'acc-1112')).toEqual({ lines: '0', balance: '0' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual(['acc-1112', ENTITY]);
  });
});

// MNE-001-622 · the three ledger sums of the monthly papers, moved here
// verbatim: the entries that move a line's accounts and the entries a builder
// chose, each with its net (filing-workpaper.ts), and the ISR withheld per
// entry and account (provisional-income-tax.ts). Each test pins the whole SQL,
// the parameter order and the connection it runs on.
describe('the filing workpaper and provisional ISR reads (MNE-001-622)', () => {
  const fold = (sql: unknown) => String(sql).replace(/\s+/g, ' ').trim();
  const closing = fold(predicadoSinCierre());

  it('the entries moving some accounts: posted, in the range, closing aside, on the caller\'s client', async () => {
    // By hand: invoice JE-0007 credits 2130 by 160.00, payment JE-0009 debits it by 40.00.
    const rows = [
      { id: 'je-7', entry_number: 'JE-0007', entry_date: '2026-06-05', source_type: 'invoice', description: null, net: '-160.0000' },
      { id: 'je-9', entry_number: 'JE-0009', entry_date: '2026-06-20', source_type: 'payment', description: null, net: '40.0000' },
    ];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const accounts = ['acc-2130'];
    const out = await queryEntriesMovingAccounts(ENTITY, accounts, '2026-06-01', '2026-06-30', { query: clientQuery } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([ENTITY, '2026-06-01', '2026-06-30', ['acc-2130']]);
    expect(values[3]).not.toBe(accounts);
    expect(fold(text)).toBe(
      "SELECT je.id, je.entry_number, to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date, je.source_type, je.description, " +
        'SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net ' +
        'FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id ' +
        "WHERE je.entity_id = $1 AND je.status = 'posted' " +
        'AND je.entry_date >= $2::date AND je.entry_date <= $3::date ' +
        'AND l.account_id = ANY($4::uuid[]) ' +
        `${closing} ` +
        'GROUP BY je.id, je.entry_number, je.entry_date, je.source_type, je.description ' +
        'ORDER BY je.entry_date, je.entry_number'
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('the entries moving some accounts read through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryEntriesMovingAccounts(ENTITY, ['acc-2130'], '2026-01-01', '2026-06-30')).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-06-30', ['acc-2130']]);
  });

  it('entries by id: each once, with what it nets on the accounts, zero without a line there', async () => {
    const rows = [
      { id: 'je-7', entry_number: 'JE-0007', entry_date: '2026-06-05', source_type: 'invoice', description: null, net: '-160.0000' },
      { id: 'je-8', entry_number: 'JE-0008', entry_date: '2026-06-06', source_type: null, description: 'otra', net: '0' },
    ];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const accounts = ['acc-2130'];
    const out = await queryEntriesNetOnAccounts(ENTITY, ['je-7', 'je-8', 'je-7'], accounts, { query: clientQuery } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([ENTITY, ['je-7', 'je-8'], ['acc-2130']]);
    expect(values[2]).not.toBe(accounts);
    expect(fold(text)).toBe(
      "SELECT je.id, je.entry_number, to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date, je.source_type, je.description, " +
        'COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) ' +
        'FILTER (WHERE l.account_id = ANY($3::uuid[])), 0)::text AS net ' +
        'FROM journal_entries je LEFT JOIN journal_entry_lines l ON l.journal_entry_id = je.id ' +
        'WHERE je.entity_id = $1 AND je.id = ANY($2::uuid[]) ' +
        'GROUP BY je.id, je.entry_number, je.entry_date, je.source_type, je.description ' +
        'ORDER BY je.entry_date, je.entry_number'
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('entries by id read through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryEntriesNetOnAccounts(ENTITY, ['je-1'], [])).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, ['je-1'], []]);
  });

  it('the ISR withheld per entry and account: posted, in the range, closing aside, on the caller\'s client', async () => {
    // By hand: an August withholding of 123.45 on 1145.
    const rows = [{ entry_id: 'je-aug', source_type: null, reverses_entry_id: null, code: '1145', net: '123.4500' }];
    const clientQuery = vi.fn().mockResolvedValueOnce({ rows });
    const out = await queryWithholdingNetByEntry(ENTITY, ['acc-1145'], '2026-01-01', '2026-08-31', { query: clientQuery } as never);
    expect(out).toEqual(rows);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(clientQuery).toHaveBeenCalledTimes(1);
    const [text, values] = clientQuery.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([ENTITY, '2026-01-01', '2026-08-31', ['acc-1145']]);
    expect(fold(text)).toBe(
      'SELECT je.id AS entry_id, je.source_type, je.reverses_entry_id, a.code, ' +
        'SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net ' +
        'FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id ' +
        'JOIN accounts a ON a.id = l.account_id ' +
        "WHERE je.entity_id = $1 AND je.status = 'posted' " +
        'AND je.entry_date >= $2::date AND je.entry_date <= $3::date ' +
        'AND l.account_id = ANY($4::uuid[]) ' +
        `${closing} ` +
        'GROUP BY je.id, je.source_type, je.reverses_entry_id, a.code ' +
        'ORDER BY a.code'
    );
    expect(String(text)).not.toContain(E1_2_COUNTED_SUM);
  });

  it('the ISR withheld per entry reads through the pool without a client', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await queryWithholdingNetByEntry(ENTITY, ['acc-1145'], '2026-01-01', '2026-03-31')).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-03-31', ['acc-1145']]);
  });
});
