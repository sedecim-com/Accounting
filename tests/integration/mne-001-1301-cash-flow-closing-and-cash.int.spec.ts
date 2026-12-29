import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, sealYearWithoutAttestations, type Fixture,
} from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Respuesta } from './helpers/servidor.js';
import reportsRouter from '../../src/api/rest/routes/reports.js';
import { closeDatabase, enterTenant } from '../../src/database/connection.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getIncomeStatement } from '../../src/services/reporting/report-service.js';
import { getStatementTies } from '../../src/services/reporting/statement-ties.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1301 (#1521) · the statement of cash flows never counts the closing
// entries, and GET /v1/reports/cash-flow ties itself to the cash of the ledger.
//
// By hand. Closed year: capital 20,000.00 and sales 50,000.00, both to the
// bank: the first line is 50,000.00 and cash 70,000.00 whatever the panel
// answers. Untied month: 300.00 paid to an account with no section: the ledger
// moved −300.00, the statement declares 0.00 and the difference is 300.00.
// ============================================================

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

const YEAR = { startDate: '2026-01-01', endDate: '2026-12-31' };

async function post(f: Fixture, date: string, debit: string, credit: string, amount: string) {
  const description = `MNE-001-1301 ${date}`;
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

/** The entity's answer to `key`, whether or not it already had one. */
async function answer(f: Fixture, key: string, value: string): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await reopenPolicy(ctx, key, f.userId).catch(() => undefined);
  await resolvePolicy(ctx, key, value, f.userId);
}

async function getCashFlow(f: Fixture, range: string): Promise<Respuesta> {
  const s = await levantar([['/v1/reports', reportsRouter]], sesionDe(f));
  try {
    return await pedir(s, 'GET', `/v1/reports/cash-flow?entity_id=${f.entityId}&${range}`);
  } finally {
    await s.cerrar();
  }
}

type Cash = Record<'opening_balance' | 'movement' | 'closing_balance' | 'statement_movement' | 'difference', string> & {
  ties: boolean;
  policy: { key: string; value: string; defined: boolean };
};
interface Statement {
  net_income: string;
  operating_activities: { total: string };
  investing_activities: { total: string };
  financing_activities: { total: string };
  non_cash_transactions: unknown[];
  closing?: { entries: number; included: boolean; note: string };
  cash: Cash;
}
const dataOf = (r: Respuesta) => r.body.data as Statement & { comparative?: { available: boolean; statement: Statement | null } };

describe('a closed year of 50,000.00, under the three answers of informes_asientos_de_cierre', () => {
  let f: Fixture;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1301 closed year');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await post(f, '2026-01-10', f.cuentas['1111'], f.cuentas['3100'], '20000.0000');
    await post(f, '2026-12-10', f.cuentas['1111'], f.cuentas['4100'], '50000.0000');
    await acceptSealOverUnsealedMonths(f);
    await closeOverEarlierOpenPeriods(f);
    await sealYearWithoutAttestations(f);
    await softClosePeriod(f.periodos[12], f.entityId, f.userId);
    await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
  });

  it.each([
    ['estado_sin_cierre_balanza_con_cierre', '50000.0000', 'ties'],
    ['excluir_siempre', '50000.0000', 'ties'],
    ['incluir_siempre_y_advertir', '0.0000', 'not_applicable'],
  ])('%s: the cash flow is the same; the income statement says %s', async (value, incomeStatementNet, tie) => {
    enterTenant(f.tenantId);
    await answer(f, 'informes_asientos_de_cierre', value);
    const r = await getCashFlow(f, 'start_date=2026-01-01&end_date=2026-12-31');
    expect(r.status).toBe(200);
    const cf = dataOf(r);
    expect(cf.non_cash_transactions).toEqual([]);
    expect([cf.net_income, cf.operating_activities.total, cf.investing_activities.total, cf.financing_activities.total])
      .toEqual(['50000.0000', '50000.0000', '0.0000', '20000.0000']);
    expect(cf.cash).toMatchObject({ opening_balance: '0.0000', movement: '70000.0000', closing_balance: '70000.0000', difference: '0.0000', ties: true });
    // The close is in the range, and the note says it is left out.
    expect(cf.closing).toMatchObject({ included: false });
    expect(cf.closing!.entries).toBeGreaterThan(0);
    expect(cf.closing!.note).toContain('left out of this statement');

    enterTenant(f.tenantId);
    expect((await getIncomeStatement(f.entityId, YEAR)).net_income).toBe(incomeStatementNet);
    const ties = Object.fromEntries((await getStatementTies(f.entityId, YEAR)).map((x) => [x.tie, x]));
    expect(ties.profit_cash_flow.status).toBe(tie);
    if (tie === 'not_applicable') expect(ties.profit_cash_flow.inapplicable).toEqual({ reason: 'closing_counted_in_income_statement' });
    expect(ties.cash_change).toMatchObject({ status: 'ties', amount: '70000.0000', against_amount: '70000.0000' });
  });
});

describe('300.00 paid to an account with no section', () => {
  let f: Fixture;
  const JULY = 'start_date=2026-07-01&end_date=2026-07-31';

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1301 untied month');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    const unplaced = await createAccount({
      code: '1998', name: 'Imported with no section', account_type: 'asset', account_subtype: null, fs_category: null,
      entity_id: f.entityId, normal_balance: 'debit', created_by: f.userId,
    } as unknown as Parameters<typeof createAccount>[0]);
    await post(f, '2026-06-10', f.cuentas['1111'], f.cuentas['3100'], '1000.0000');
    await post(f, '2026-07-10', unplaced.id, f.cuentas['1111'], '300.0000');
  });

  const UNTIED = {
    opening_balance: '1000.0000', movement: '-300.0000', closing_balance: '700.0000',
    statement_movement: '0.0000', difference: '300.0000', ties: false,
  };

  it('nobody answered: 200, with the three figures and the default', async () => {
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    expect(dataOf(r).cash).toEqual({ ...UNTIED, policy: { key: 'flujo_efectivo_descuadre', value: 'avisar', defined: false } });
  });

  it.each(['avisar', 'silencio'])('%s: 200, and the difference is said', async (value) => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', value);
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    expect(dataOf(r).cash).toEqual({ ...UNTIED, policy: { key: 'flujo_efectivo_descuadre', value, defined: true } });
  });

  it('bloquear: 422 with the figures; a month that ties is issued, and so is one compared with the untied one', async () => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    const refused = await getCashFlow(f, JULY);
    expect(refused.status).toBe(422);
    const [error] = refused.body.errors as Array<{ code: string; message: string }>;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toContain(
      'declara un neto de 0.0000 y caja y bancos se movió -300.0000 en el mayor, una diferencia de 300.0000, y la política `flujo_efectivo_descuadre` dice «bloquear»'
    );

    const june = await getCashFlow(f, 'start_date=2026-06-01&end_date=2026-06-30');
    expect([june.status, dataOf(june).cash.ties]).toEqual([200, true]);

    const august = await getCashFlow(f, 'start_date=2026-08-01&end_date=2026-08-31&compare=prior-period');
    expect(august.status).toBe(200);
    expect(dataOf(august).cash).toMatchObject({ movement: '0.0000', closing_balance: '700.0000', ties: true });
    expect(dataOf(august).comparative!.statement!.cash).toMatchObject(UNTIED);
  });

  it('a range that ends before it starts is a 422; a day written without zeros is not taken for one', async () => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'avisar');
    const reversed = await getCashFlow(f, 'start_date=2026-07-31&end_date=2026-07-01');
    expect(reversed.status).toBe(422);
    expect((reversed.body.errors as Array<{ message: string }>)[0].message).toBe('El periodo termina (2026-07-01) antes de empezar (2026-07-31).');
    const unpadded = await getCashFlow(f, 'start_date=2026-7-1&end_date=2026-10-31');
    expect(unpadded.status).toBe(200);
    expect(dataOf(unpadded).cash).toMatchObject(UNTIED);
  });
});
