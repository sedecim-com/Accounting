import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { closeOverEarlierOpenPeriods, crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { checkExistingEntry } from '../../src/services/accounting/journal-entry-service.js';
import { conductClose } from '../../src/services/accounting/closing-conductor.js';
import type { ClosablePeriod } from '../../src/ai/close-service.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import type { AccountingError } from '../../src/utils/errors.js';
import { JournalEntryType, type JournalEntry } from '../../src/types/index.js';

/**
 * MNE-001-796 (issue #1371). A close blocked by two unposted entries was
 * refused in two languages: «No se puede cerrar el periodo: 2 unposted journal
 * entries». The same for an entry that does not pass its validation. What the
 * status lists, and what the close stores, stays in English.
 */

let f: Fixture;
let march: ClosablePeriod;

const draft = (month: number, credit: string): Promise<JournalEntry> =>
  createJournalEntry(
    f.entityId, fechaEnPeriodo(month, 5), JournalEntryType.STANDARD, 'Pending draft',
    [
      { account_id: f.roles.banco, debit_amount: '10.00', credit_amount: null, description: 'x' },
      { account_id: credit, debit_amount: null, credit_amount: '10.00', description: 'y' },
    ],
    f.userId
  );
const refusalOf = async (act: Promise<unknown>): Promise<AccountingError> => {
  const err = await act.then(() => null, (e: unknown) => e as AccountingError);
  if (err === null) throw new Error('it was not refused');
  return err;
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-796');
  await closeOverEarlierOpenPeriods(f);
  await draft(3, f.roles.ingreso);
  await draft(3, f.roles.ingreso);
  march = (await query<ClosablePeriod>(
    `SELECT fp.id, fp.period_name, fp.period_number, fp.start_date::text, fp.end_date::text, fp.status,
            fy.year_number, false AS overdue
       FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.id = $1 AND fp.entity_id = $2`,
    [f.periodos[3], f.entityId]
  )).rows[0];
});

afterEach(() => resetLanguage());
afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a refusal of the books reads in one language', () => {
  it('two unposted entries: the close is refused whole in Spanish, and in English as before', async () => {
    const refusal = await refusalOf(softClosePeriod(march.id, f.entityId, f.userId));
    expect(refusal.code).toBe('CANNOT_CLOSE_PERIOD');
    expect(refusal.message).toBe('Cannot close period: 2 unposted journal entries');
    expect(refusal.localized('es')).toBe('No se puede cerrar el periodo: 2 pólizas sin contabilizar');
  });

  it('the status keeps its shape and its English under a Spanish session', async () => {
    setLanguage('es');
    const status = await getPeriodCloseStatus(march.id, f.entityId);
    expect(status.blocking_issues).toEqual(['2 unposted journal entries']);
    expect(Object.keys(status).sort()).toEqual(['blocking_issues', 'can_close', 'checklist', 'warnings']);
  });

  it('what the close run stores is in English under a Spanish session', async () => {
    setLanguage('es');
    const run = await conductClose(
      {
        entityId: f.entityId, entityName: 'MNE-001-796', tenantId: f.tenantId, currency: 'MXN',
        country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
      },
      march, { userId: f.userId }
    );
    expect(run).toMatchObject({ status: 'blocked', haltedAtStep: 'verify-checklist' });
    const stored = await query<{ detail: string }>(
      `SELECT detail FROM closing_run_steps WHERE run_id = $1 AND step_key = 'verify-checklist'`, [run.runId]
    );
    expect(stored.rows[0].detail).toBe('blocking: 2 unposted journal entries');
  });

  it('an entry on an archived account: refused whole in Spanish, and `entry check` publishes no new field', async () => {
    const entry = await draft(4, f.roles.cxp);
    const account = (await query<{ code: string }>(
      `UPDATE accounts SET is_active = false WHERE id = $1 AND entity_id = $2 RETURNING code`, [f.roles.cxp, f.entityId]
    )).rows[0];

    const refusal = await refusalOf(postJournalEntry(entry.id, f.userId));
    expect(refusal.code).toBe('VALIDATION_FAILED');
    expect(refusal.message).toContain(`Validation failed: Line 2: Account "${account.code}" is inactive`);
    expect(refusal.localized('es')).toContain(`La póliza no pasó la validación: Renglón 2: la cuenta "${account.code}" está inactiva`);
    expect(refusal.localized('es')).not.toMatch(/\bLine\b|Account/);

    const check = await checkExistingEntry(f.entityId, entry.id);
    expect(check.errors).toContain(`Line 2: Account "${account.code}" is inactive`);
    expect(Object.keys(check)).not.toContain('reasons');
  });
});
