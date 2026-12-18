import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import {
  carryForwardIntoYear,
  ensureFiscalYear,
  lockPeriod,
  openPeriod,
  reopenClosedPeriod,
  restorePeriodStatus,
} from '../../src/services/accounting/fiscal-calendar-service.js';
import { AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1175 (#1068) · the tenant of a period's audit row is the entity's
//
// `inquilinoDeEntidad` returned `currentTenant()` whenever there was one and
// read `legal_entities` only without it; `openPeriod` did the same inline with
// COALESCE. A process that entered another tenant and kept it (the plan's
// behaviour harness, a test file, any long-lived process that serves more
// than one tenant on an owner connection, where RLS is inert) reopened,
// restored, locked or opened a period of entity A and wrote its audit row
// under tenant B. Now the tenant is read from the entity, with the entity in
// the SQL, before anything is written, and a context that names another
// tenant refuses the act by key: the period keeps its state and no row is
// written anywhere.
//
// Every case that writes runs on its own sibling entity of tenant A.
// ============================================================

let a: Fixture;
let b: Fixture;

const REFUSAL = 'error.RESOURCE_NOT_FOUND.period.other_tenant';

const statusOf = async (periodId: string): Promise<string> =>
  (await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [periodId])).rows[0].status;

const auditOf = async (periodId: string) =>
  (await query<{ tenant_id: string; legal_entity_id: string; action: string }>(
    `SELECT tenant_id, legal_entity_id, action FROM audit_log
      WHERE entity_type = 'fiscal_period' AND entity_id = $1 ORDER BY timestamp`,
    [periodId]
  )).rows;

/** Rows the act could have written for the entity under tenant B, of any kind. */
const rowsUnderB = async (fx: Fixture): Promise<number> =>
  Number((await query<{ n: string }>(
    'SELECT count(*)::text AS n FROM audit_log WHERE tenant_id = $1 AND legal_entity_id = $2',
    [b.tenantId, fx.entityId]
  )).rows[0].n);

const setStatus = (fx: Fixture, month: number, status: string) =>
  query('UPDATE fiscal_periods SET status = $3 WHERE id = $1 AND entity_id = $2', [fx.periodos[month], fx.entityId, status]);

/** The refusal: by key, 404 like every boundary crossing, naming the entity and the context's tenant. */
async function refused(act: Promise<unknown>, fx: Fixture): Promise<void> {
  const err = await act.then(
    () => { throw new Error('the act under another tenant was not refused'); },
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AppError);
  const e = err as AppError;
  expect(e.statusCode, e.message).toBe(404);
  expect(e.messageKey?.key, e.message).toBe(REFUSAL);
  expect(e.messageKey?.params).toMatchObject({ entity: fx.entityId, tenant: b.tenantId });
}

beforeAll(async () => {
  a = await crearInquilino('MNE-001-1175 · tenant A');
  b = await crearInquilino('MNE-001-1175 · tenant B');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe("a period's act under another tenant's context", () => {
  it('reopen: refused by key, October stays hard_close, no audit row under either tenant', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · reopen');
    await setStatus(x, 10, 'hard_close');

    await refused(withTenant(b.tenantId, () => reopenClosedPeriod(x.entityId, x.periodos[10], b.userId, 'stale context')), x);

    expect(await statusOf(x.periodos[10])).toBe('hard_close');
    expect(await auditOf(x.periodos[10])).toEqual([]);
    expect(await rowsUnderB(x)).toBe(0);
  });

  it('restore: refused by key, October stays open, no audit row', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · restore');

    await refused(
      withTenant(b.tenantId, () => restorePeriodStatus(x.entityId, x.periodos[10], 'soft_close', b.userId, 'stale context')),
      x
    );

    expect(await statusOf(x.periodos[10])).toBe('open');
    expect(await auditOf(x.periodos[10])).toEqual([]);
    expect(await rowsUnderB(x)).toBe(0);
  });

  it('lock: refused by key, October stays hard_close, no audit row', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · lock');
    await setStatus(x, 10, 'hard_close');

    await refused(withTenant(b.tenantId, () => lockPeriod(x.entityId, x.periodos[10], b.userId, 'stale context')), x);

    expect(await statusOf(x.periodos[10])).toBe('hard_close');
    expect(await auditOf(x.periodos[10])).toEqual([]);
    expect(await rowsUnderB(x)).toBe(0);
  });

  it('open: refused by key, December stays future, no audit row', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · open');
    await setStatus(x, 12, 'future');

    await refused(withTenant(b.tenantId, () => openPeriod(x.entityId, x.periodos[12], b.userId, 'stale context')), x);

    expect(await statusOf(x.periodos[12])).toBe('future');
    expect(await auditOf(x.periodos[12])).toEqual([]);
    expect(await rowsUnderB(x)).toBe(0);
  });

  it('year create: refused by key, no fiscal year 2027 is written', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · year create');

    await refused(withTenant(b.tenantId, () => ensureFiscalYear(x.entityId, 2027, new Date(Date.UTC(2026, 11, 15)))), x);

    const years = await query('SELECT 1 FROM fiscal_years WHERE entity_id = $1 AND year_number = 2027', [x.entityId]);
    expect(years.rows).toHaveLength(0);
    expect(await rowsUnderB(x)).toBe(0);
  });

  it('year carry-forward: refused by key before it reads the year', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · carry');
    await withTenant(a.tenantId, () => ensureFiscalYear(x.entityId, 2027, new Date(Date.UTC(2026, 11, 15))));

    await refused(withTenant(b.tenantId, () => carryForwardIntoYear(x.entityId, 2027, b.userId)), x);

    expect(await rowsUnderB(x)).toBe(0);
  });
});

describe("a period's act under the entity's own context", () => {
  it('reopen, restore, lock and open write their rows under tenant A', async () => {
    const x = await crearEntidadHermana(a, 'MNE-001-1175 · own context');
    await setStatus(x, 10, 'hard_close');
    await setStatus(x, 12, 'future');

    await withTenant(a.tenantId, async () => {
      await reopenClosedPeriod(x.entityId, x.periodos[10], x.userId, 'correction');
      await restorePeriodStatus(x.entityId, x.periodos[10], 'hard_close', x.userId, 'back to hard_close');
      await lockPeriod(x.entityId, x.periodos[10], x.userId, 'filed');
      await openPeriod(x.entityId, x.periodos[12], x.userId, 'December starts');
    });

    expect(await statusOf(x.periodos[10])).toBe('locked');
    expect(await statusOf(x.periodos[12])).toBe('open');
    const october = await auditOf(x.periodos[10]);
    expect(october.map((r) => r.action)).toEqual(['reopen', 'close', 'close']);
    const december = await auditOf(x.periodos[12]);
    expect(december.map((r) => r.action)).toEqual(['update']);
    for (const row of [...october, ...december]) {
      expect(row).toMatchObject({ tenant_id: a.tenantId, legal_entity_id: x.entityId });
    }
  });
});
