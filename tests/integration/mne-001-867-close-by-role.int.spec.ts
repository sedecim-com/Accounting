import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  acceptSealOverUnsealedMonths, sealYearWithoutAttestations, crearInquilino, fechaEnPeriodo, closeOverEarlierOpenPeriods, type Fixture,
} from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant, getClient } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-867 (#1068, P6) · THE ANNUAL CLOSE FINDS ITS EQUITY ACCOUNTS BY ROLE.
//
// The sweep looked for 3900, 3300 and 3200 by literal code. A migrated client
// that keeps its result of the year in 304.01 saw the 1,700.00 land on the
// seeded 3300, with no grouping code and outside its Anexo 24 catalogue.
//
// Hand figures: sales 4100 credit 5,000.00, rent 6120 debit 3,300.00 → profit
// 1,700.00. The sweep credits 3900 with 1,700.00 and then moves it to the
// account of the destination role: 304.01 ends at −1,700.00 (credit).
// ============================================================

const MIGRATION = path.resolve('src/database/migrations/368_the_annual_close_finds_its_equity_accounts_by_role.sql');
const CLOSE_ROLES = ['resumen_de_resultados', 'resultado_del_ejercicio', 'resultados_acumulados'];

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

async function entry(f: Fixture, description: string, debit: string, credit: string, amount: string) {
  return createJournalEntry(
    f.entityId, fechaEnPeriodo(12, 10), JournalEntryType.STANDARD, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

async function yearBalance(f: Fixture, accountId: string): Promise<string> {
  const { rows } = await query<{ s: string }>(
    `SELECT COALESCE(SUM(ab.debit_total - ab.credit_total), 0)::numeric(18,2)::text AS s
       FROM account_balances ab
       JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
      WHERE ab.account_id = $1 AND ab.entity_id = $2 AND fp.fiscal_year_id = $3`,
    [accountId, f.entityId, f.fiscalYearId]
  );
  return rows[0].s;
}

/** An equity account of the client's own chart, as a migrated catalogue brings it. */
async function clientAccount(f: Fixture, code: string, name: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, normal_balance, fs_category, entity_id,
                           allow_manual_entries, is_header, created_by)
     VALUES ($1, $2, 'equity', 'credit', 'earned_capital', $3, true, false, $4)
     RETURNING id`,
    [code, name, f.entityId, f.userId]
  );
  return rows[0].id;
}

async function postYear(f: Fixture): Promise<void> {
  await entry(f, 'Sales', f.roles.banco, f.cuentas['4100'], '5000.00');
  await entry(f, 'Office rent', f.cuentas['6120'], f.roles.banco, '3300.00');
}

async function seal(f: Fixture): Promise<void> {
  await acceptSealOverUnsealedMonths(f);
  await sealYearWithoutAttestations(f);
  await softClosePeriod(f.periodos[12], f.entityId, f.userId);
  await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
}

describe('a seeded entity', () => {
  it('is born with the three roles of the close on 3900, 3300 and 3200', async () => {
    const f = await crearInquilino('MNE-001-867 seeded');
    // It closes a later month with the ones before it open: the order of the
    // closes is not what this spec tests (MNE-001-950).
    await closeOverEarlierOpenPeriods(f);
    expect(f.roles.resumen_de_resultados).toBe(f.cuentas['3900']);
    expect(f.roles.resultado_del_ejercicio).toBe(f.cuentas['3300']);
    expect(f.roles.resultados_acumulados).toBe(f.cuentas['3200']);
  });
});

describe('the sweep lands on the account the role points to', () => {
  it('a client whose result of the year lives in 304.01: the 1,700.00 lands there, 3300 stays at zero', async () => {
    const f = await crearInquilino('MNE-001-867 304.01');
    await closeOverEarlierOpenPeriods(f);
    enterTenant(f.tenantId);
    const own = await clientAccount(f, '304.01', 'Utilidad del ejercicio');
    await setAccountRole(f.entityId, f.tenantId, 'resultado_del_ejercicio', own, { userId: f.userId });
    await postYear(f);

    await seal(f);

    expect(await yearBalance(f, own)).toBe('-1700.00');
    for (const code of ['3300', '3200', '3900', '4100', '6120']) {
      expect(await yearBalance(f, f.cuentas[code]), code).toBe('0.00');
    }
  });

  it('straight to retained earnings: the panel picks resultados_acumulados and its account takes the year', async () => {
    const f = await crearInquilino('MNE-001-867 straight');
    await closeOverEarlierOpenPeriods(f);
    enterTenant(f.tenantId);
    const ctx = { tenantId: f.tenantId, entityId: f.entityId };
    await seedPolicies({ tenantId: f.tenantId });
    await resolvePolicy(ctx, 'destino_del_resultado_del_ejercicio', 'directo_a_acumulados', f.userId);
    const own = await clientAccount(f, '303.01', 'Resultados de ejercicios anteriores');
    await setAccountRole(f.entityId, f.tenantId, 'resultados_acumulados', own, { userId: f.userId });
    await postYear(f);

    await seal(f);

    expect(await yearBalance(f, own)).toBe('-1700.00');
    for (const code of ['3300', '3200', '3900']) expect(await yearBalance(f, f.cuentas[code]), code).toBe('0.00');
  });

  it('an entity seeded today closes to the same figures as before: 3300 under the default', async () => {
    const f = await crearInquilino('MNE-001-867 as before');
    await closeOverEarlierOpenPeriods(f);
    enterTenant(f.tenantId);
    await postYear(f);

    await seal(f);

    expect(await yearBalance(f, f.cuentas['3300'])).toBe('-1700.00');
    for (const code of ['3200', '3900', '4100', '6120']) expect(await yearBalance(f, f.cuentas[code]), code).toBe('0.00');
  });
});

describe('a missing role', () => {
  it('refuses the seal naming the role and its remedy; nothing is posted', async () => {
    const f = await crearInquilino('MNE-001-867 missing');
    await closeOverEarlierOpenPeriods(f);
    enterTenant(f.tenantId);
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'resultado_del_ejercicio'`, [f.entityId]);
    await postYear(f);
    await acceptSealOverUnsealedMonths(f);
    await sealYearWithoutAttestations(f);
    await softClosePeriod(f.periodos[12], f.entityId, f.userId);

    const refused = await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close').catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'MISSING_ROLE_ACCOUNT' });
    expect(String((refused as Error).message)).toMatch(/"resultado_del_ejercicio"/);
    expect(String((refused as Error).message)).toMatch(/mnemosine account role set resultado_del_ejercicio <code>/);

    const { rows } = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [f.periodos[12]]);
    expect(rows[0].status).toBe('soft_close');
    expect(await yearBalance(f, f.cuentas['4100'])).toBe('-5000.00');
    expect(await yearBalance(f, f.cuentas['3200'])).toBe('0.00');
  });

  it('a year with nothing to sweep still seals without the role', async () => {
    const f = await crearInquilino('MNE-001-867 nothing to sweep');
    await closeOverEarlierOpenPeriods(f);
    enterTenant(f.tenantId);
    await query(`DELETE FROM account_roles WHERE entity_id = $1 AND role = 'resumen_de_resultados'`, [f.entityId]);

    await seal(f);

    const { rows } = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [f.periodos[12]]);
    expect(rows[0].status).toBe('hard_close');
  });
});

describe('migration 368 seeds the three roles on the accounts the close already read', () => {
  it('3900 and 3200 only as system accounts, 3300 as it is; a second run inserts nothing', async () => {
    const a = await crearInquilino('MNE-001-867 migration A');
    await closeOverEarlierOpenPeriods(a);
    const b = await crearInquilino('MNE-001-867 migration B');
    await closeOverEarlierOpenPeriods(b);
    const client = await getClient();
    try {
      await client.query('BEGIN');
      // The rows the seed of today wrote are what 368 must write on an entity
      // seeded before: drop them inside this rolled-back transaction.
      await client.query('DELETE FROM account_roles WHERE entity_id = ANY($1::uuid[]) AND role = ANY($2::text[])', [
        [a.entityId, b.entityId],
        CLOSE_ROLES,
      ]);
      // B's 3900 lost its system flag, so the close of today did not sweep through it.
      await client.query(`UPDATE accounts SET is_system_account = false WHERE entity_id = $1 AND code = '3900'`, [b.entityId]);

      const read = async (entityId: string) =>
        (await client.query<{ role: string; code: string; ctid: string }>(
          `SELECT ar.role, a.code, ar.ctid::text AS ctid
             FROM account_roles ar JOIN accounts a ON a.id = ar.account_id
            WHERE ar.entity_id = $1 AND ar.role = ANY($2::text[]) AND ar.qualifier IS NULL
            ORDER BY ar.role COLLATE "C"`,
          [entityId, CLOSE_ROLES]
        )).rows;

      const sql = fs.readFileSync(MIGRATION, 'utf-8');
      await client.query(sql);
      const afterA = await read(a.entityId);
      const afterB = await read(b.entityId);
      expect(afterA.map((r) => [r.role, r.code])).toEqual([
        ['resultado_del_ejercicio', '3300'],
        ['resultados_acumulados', '3200'],
        ['resumen_de_resultados', '3900'],
      ]);
      expect(afterB.map((r) => [r.role, r.code])).toEqual([
        ['resultado_del_ejercicio', '3300'],
        ['resultados_acumulados', '3200'],
      ]);

      await client.query(sql);
      expect(await read(a.entityId)).toEqual(afterA);
      expect(await read(b.entityId)).toEqual(afterB);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
