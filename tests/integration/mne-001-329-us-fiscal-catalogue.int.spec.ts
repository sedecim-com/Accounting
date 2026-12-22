import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearInquilino, fechaEnPeriodo, type Fixture,
} from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { BASE_CHART_MX } from '../../src/services/accounting/chart-seed.js';
import { ROLE_MAP, cuentasRequeridasPara } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-329 (J0.5, #123), against Postgres.
//
// Through the real door (`ensureEntityAccounting`, which the fixture runs):
// a Mexican entity is seeded exactly as before; a US entity is born with no
// IVA, with its sales tax payable and its income-tax accounts, and its annual
// close sweeps the year into 3200 without anyone answering the panel.
//
// Hand figures, US entity: sales 10,000.00; office rent 4,000.00; federal
// income tax 1,000.00 and state income tax 300.00, both charged to 6420.
// Result: 10,000.00 − 4,000.00 − 1,000.00 − 300.00 = 4,700.00.
// ============================================================

let mx: Fixture;
let us: Fixture;

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-329 · Mexican entity');
  us = await crearInquilino('MNE-001-329 · Delaware entity', { pais: 'US' });
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

/** code → name of the entity's whole chart. */
async function chartOf(entityId: string): Promise<Map<string, { name: string; fs: string }>> {
  const { rows } = await query<{ code: string; name: string; fs_category: string }>(
    'SELECT code, name, fs_category FROM accounts WHERE entity_id = $1',
    [entityId]
  );
  return new Map(rows.map((r) => [r.code, { name: r.name, fs: r.fs_category }]));
}

/** role → account code of the entity's default mappings. */
async function rolesOf(entityId: string): Promise<Record<string, string>> {
  const { rows } = await query<{ role: string; code: string }>(
    `SELECT r.role, a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id
      WHERE r.entity_id = $1 AND r.qualifier IS NULL`,
    [entityId]
  );
  return Object.fromEntries(rows.map((r) => [r.role, r.code]));
}

/** Debit minus credit over the whole fiscal year. */
async function yearBalance(f: Fixture, accountId: string): Promise<string> {
  const { rows } = await query<{ s: string }>(
    `SELECT COALESCE(SUM(ab.debit_total - ab.credit_total), 0)::numeric(19,2)::text AS s
       FROM account_balances ab JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
      WHERE ab.account_id = $1 AND ab.entity_id = $2 AND fp.fiscal_year_id = $3`,
    [accountId, f.entityId, f.fiscalYearId]
  );
  return rows[0].s;
}

async function entry(f: Fixture, description: string, debit: string, credit: string, amount: string) {
  return createJournalEntry(
    f.entityId, fechaEnPeriodo(12, 10), JournalEntryType.STANDARD, description,
    [
      { account_id: f.cuentas[debit], debit_amount: amount, credit_amount: null, description },
      { account_id: f.cuentas[credit], debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

describe('a Mexican entity is seeded exactly as before', () => {
  it('its base chart is the Mexican chart, name for name, and no US account', async () => {
    const chart = await chartOf(mx.entityId);
    for (const spec of BASE_CHART_MX) expect(chart.get(spec.code)?.name, spec.code).toBe(spec.name);
    for (const spec of cuentasRequeridasPara(true)) expect(chart.has(spec.code), spec.code).toBe(true);
    for (const code of ['1115', '1136', '2131', '2132', '2135', '6420']) expect(chart.has(code), code).toBe(false);
  });

  it('its roles are the Mexican map, role for role, but the one that waits for creditable IEPS', async () => {
    // MNE-001-496: 1166 is seeded only for an entity that answered that its IEPS is creditable.
    const { ieps_pendiente_acreditar: pending, ...always } = ROLE_MAP;
    expect(pending).toBe('1166');
    expect(await rolesOf(mx.entityId)).toEqual(always);
  });
});

describe('a US entity is born with its own fiscal stratum', () => {
  it('has no IVA account and no Mexican tax account', async () => {
    const chart = await chartOf(us.entityId);
    expect([...chart.values()].filter((a) => /\bIVA\b|\bISR\b|MXN/.test(a.name))).toEqual([]);
    for (const code of ['1130', '1135', '2120', '2125', '2130', '6410', '1111']) expect(chart.has(code), code).toBe(false);
  });

  it('has its sales tax payable, where the tax of its invoices goes', async () => {
    expect((await chartOf(us.entityId)).get('2135')?.name).toBe('Impuesto sobre Ventas por Pagar');
    expect((await rolesOf(us.entityId)).iva_trasladado).toBe('2135');
  });

  it('has the federal and state income tax payable and the income-tax expense, in the tax category', async () => {
    const chart = await chartOf(us.entityId);
    expect(chart.get('2131')).toEqual({ name: 'Federal Income Tax Payable', fs: 'current_liabilities' });
    expect(chart.get('2132')).toEqual({ name: 'State Income Tax Payable', fs: 'current_liabilities' });
    expect(chart.get('6420')).toEqual({ name: 'Income Tax Expense', fs: 'tax' });
  });

  it('gets none of the Mexican income-tax roles, so the LISR provision cannot reach it', async () => {
    const roles = await rolesOf(us.entityId);
    expect(roles.isr_por_pagar).toBeUndefined();
    expect(roles.isr_causado_gasto).toBeUndefined();
  });
});

describe('the annual close of the US entity sweeps to 3200 with no answer in the panel', () => {
  it('leaves 4,700.00 in retained earnings, nothing in 3300, and the tax payable standing', async () => {
    enterTenant(us.tenantId);
    await entry(us, 'Sales', '1115', '4100', '10000.00');
    await entry(us, 'Office rent', '6120', '1115', '4000.00');
    await entry(us, 'Federal income tax', '6420', '2131', '1000.00');
    await entry(us, 'State income tax', '6420', '2132', '300.00');

    await acceptSealOverUnsealedMonths(us);
    // The seal closes period 13 over months never closed: not the order
    // under test (MNE-001-950).
    await closeOverEarlierOpenPeriods(us);
    await softClosePeriod(us.periodos[12], us.entityId, us.userId);
    await hardClosePeriod(us.periodos[12], us.entityId, us.userId);

    expect(await yearBalance(us, us.cuentas['3200'])).toBe('-4700.00');
    for (const code of ['3300', '3900', '4100', '6120', '6420']) {
      expect(await yearBalance(us, us.cuentas[code]), code).toBe('0.00');
    }
    expect(await yearBalance(us, us.cuentas['2131'])).toBe('-1000.00');
    expect(await yearBalance(us, us.cuentas['2132'])).toBe('-300.00');

    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM policy_decisions
        WHERE tenant_id = $1 AND key = 'destino_del_resultado_del_ejercicio' AND status = 'resolved'`,
      [us.tenantId]
    );
    expect(rows[0].n).toBe('0');
  });
});
