import { describe, it, expect, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus, hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { reopenClosedPeriod, restorePeriodStatus } from '../../src/services/accounting/fiscal-calendar-service.js';
import { conductClose } from '../../src/services/accounting/closing-conductor.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import type { ClosablePeriod } from '../../src/ai/close-service.js';

// ============================================================
// MNE-001-950 (#1068) · TWO CLOSE BOXES WEIGH AS THE PANEL SAYS.
//
// The two cases of the acceptance. A month sealed with `close --hard` with no
// reconciliation session that covers its bank account; and March closed with
// January reopened. Under the default of both keys (`block`), `close`,
// `close --hard` and `closing run` refuse, naming the account or the period;
// under `warn` they go through with a warning, as before the keys. An entity
// with no bank account is not blocked: the box says it could not verify.
// ============================================================

async function refusal(act: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await act;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  throw new Error('expected the close to be refused');
}

const box = async (f: Fixture, month: number, code: string) =>
  (await getPeriodCloseStatus(f.periodos[month], f.entityId)).checklist.find((c) => c.codigo === code);

const statusOf = async (f: Fixture, month: number): Promise<string> =>
  (await query<{ status: string }>(`SELECT status FROM fiscal_periods WHERE id = $1`, [f.periodos[month]])).rows[0].status;

async function bankAccount(f: Fixture, name: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1, $2, $3, 'Banco de pruebas', $4, 'MXN', true)`,
    [id, f.entityId, name, f.roles['banco']]
  );
  return id;
}

/** A session that covers the month, balanced with its arithmetic on record (054). */
async function reconciled(f: Fixture, account: string, start: string, end: string): Promise<void> {
  const id = uuidv4();
  await query(
    `INSERT INTO reconciliation_sessions
       (id, bank_account_id, entity_id, start_date, end_date, beginning_balance, ending_balance_per_bank)
     VALUES ($1, $2, $3, $4, $5, 0, 0)`,
    [id, account, f.entityId, start, end]
  );
  await query(
    `UPDATE reconciliation_sessions SET status = 'balanced', arithmetic_computed_at = NOW() WHERE id = $1`,
    [id]
  );
}

const contextOf = (x: Fixture): AgentContext => ({
  entityId: x.entityId,
  entityName: 'MNE-001-950',
  tenantId: x.tenantId,
  currency: 'MXN',
  country: 'MX',
  accountingStandard: 'mx_nif',
  taxId: 'XAXX010101000',
});

async function periodOf(x: Fixture, month: number): Promise<ClosablePeriod> {
  const r = await query<ClosablePeriod>(
    `SELECT fp.id, fp.period_name, fp.period_number, fp.start_date::text, fp.end_date::text, fp.status,
            fy.year_number, false AS overdue
       FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.id = $1`,
    [x.periodos[month]]
  );
  return r.rows[0];
}

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-950 · bank-reconciled: January with a bank account no session covers', () => {
  let f: Fixture;
  let bbva: string;

  it('the box is red and blocking by default, and close refuses January naming the account', async () => {
    f = await crearInquilino('MNE-001-950 a bank account not reconciled');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    bbva = await bankAccount(f, 'BBVA 0123');
    // December's session does not vouch for January: a session must COVER the month.
    await reconciled(f, bbva, '2025-12-01', '2025-12-31');
    expect(await box(f, 1, 'bank-reconciled')).toMatchObject({
      is_complete: false, severity: 'blocking', details: '1 accounts not reconciled: BBVA 0123',
    });
    const refused = await refusal(softClosePeriod(f.periodos[1], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(
      /1 bank account\(s\) with no balanced, approved or posted reconciliation session covering the period: BBVA 0123 \(bank_reconciliation_missing_at_close = block\)/
    );
    expect(await statusOf(f, 1)).toBe('open');
  });

  it('closing run stops at verify-checklist naming the same account', async () => {
    const out = await conductClose(contextOf(f), await periodOf(f, 1), { userId: f.userId, stopAt: 'soft-close' });
    const verify = out.steps.find((s) => s.step === 'verify-checklist');
    expect(verify?.status).toBe('blocked');
    expect(verify?.detail).toMatch(/BBVA 0123 \(bank_reconciliation_missing_at_close = block\)/);
    expect(await statusOf(f, 1)).toBe('open');
  });

  it('under warn January soft-closes and the box only warns; reopened to block, close --hard refuses to seal it', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'bank_reconciliation_missing_at_close', 'warn', f.userId);
    expect(await box(f, 1, 'bank-reconciled')).toMatchObject({ is_complete: false, severity: 'warning' });
    expect((await softClosePeriod(f.periodos[1], f.entityId, f.userId)).status).toBe('soft_close');
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'bank_reconciliation_missing_at_close', 'it@example.test');
    const refused = await refusal(hardClosePeriod(f.periodos[1], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(/BBVA 0123/);
    expect(await statusOf(f, 1)).toBe('soft_close');
  });

  it('once a balanced session covers January, close --hard seals it under the default', async () => {
    await reconciled(f, bbva, '2026-01-01', '2026-01-31');
    expect(await box(f, 1, 'bank-reconciled')).toMatchObject({ is_complete: true, details: undefined });
    expect((await hardClosePeriod(f.periodos[1], f.entityId, f.userId)).status).toBe('hard_close');
  });
});

describe('MNE-001-950 · an entity with no bank account', () => {
  it('is not blocked: the box stays unticked and says it could not verify', async () => {
    const g = await crearInquilino('MNE-001-950 no bank account');
    await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
    expect(await box(g, 1, 'bank-reconciled')).toMatchObject({
      is_complete: false, severity: 'warning', details: '0 cuentas bancarias registradas: no se pudo comprobar',
    });
    expect((await softClosePeriod(g.periodos[1], g.entityId, g.userId)).status).toBe('soft_close');
  });
});

describe('MNE-001-950 · previous-period-closed: March with January reopened', () => {
  let f: Fixture;

  it('January and February close, January is reopened, and close refuses March naming January', async () => {
    f = await crearInquilino('MNE-001-950 January reopened');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await softClosePeriod(f.periodos[1], f.entityId, f.userId);
    await softClosePeriod(f.periodos[2], f.entityId, f.userId);
    // The reopen and the restore below are acts of the period's entity's tenant
    // (MNE-001-1175): run them under it, not under whichever fixture came last.
    await withTenant(f.tenantId, () => reopenClosedPeriod(f.entityId, f.periodos[1], f.userId, 'a late supplier bill'));
    expect(await box(f, 3, 'previous-period-closed')).toMatchObject({
      is_complete: false, severity: 'blocking', details: "Periodo 1/2026 sigue 'open': cerrar fuera de orden deja huecos",
    });
    const refused = await refusal(softClosePeriod(f.periodos[3], f.entityId, f.userId));
    expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refused.message).toMatch(
      /Periodo 1\/2026 is still 'open' and comes before this period: close it first \(previous_period_open_at_close = block\)/
    );
    expect(await statusOf(f, 3)).toBe('open');
  });

  it('closing run stops at verify-checklist naming January', async () => {
    const out = await conductClose(contextOf(f), await periodOf(f, 3), { userId: f.userId, stopAt: 'soft-close' });
    const verify = out.steps.find((s) => s.step === 'verify-checklist');
    expect(verify?.status).toBe('blocked');
    expect(verify?.detail).toMatch(/Periodo 1\/2026 is still 'open'/);
  });

  it('under warn March closes out of order and the checklist warns, as before the key', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'previous_period_open_at_close', 'warn', f.userId);
    const status = await getPeriodCloseStatus(f.periodos[3], f.entityId);
    expect(status.warnings).toContain(
      "hay un periodo anterior sin cerrar (Periodo 1/2026, 'open'): cerrarlo primero evita huecos en el arrastre de saldos"
    );
    expect((await softClosePeriod(f.periodos[3], f.entityId, f.userId)).status).toBe('soft_close');
    // January goes back to its close: the suite shares one database, and a
    // period left reopened is what `doctor` (checkReopenedPeriods) reports
    // across every tenant.
    const back = await withTenant(f.tenantId, () =>
      restorePeriodStatus(f.entityId, f.periodos[1], 'soft_close', f.userId, 'restored after the test')
    );
    expect(back.status).toBe('soft_close');
  });

  it('a future period before this one also counts as not closed', async () => {
    const h = await crearInquilino('MNE-001-950 a future month behind');
    await seedPolicies({ tenantId: h.tenantId, entityId: h.entityId });
    await query(`UPDATE fiscal_periods SET status = 'future' WHERE id = $1`, [h.periodos[1]]);
    const refused = await refusal(softClosePeriod(h.periodos[2], h.entityId, h.userId));
    expect(refused.message).toMatch(/Periodo 1\/2026 is still 'future'/);
  });
});
