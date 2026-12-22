import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, sealYearWithoutAttestations, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { softClosePeriod, hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { runLedgerChecks } from '../../src/services/accounting/ledger-checks.js';
import {
  createFiscalYear, reopenClosedPeriod, restorePeriodStatus,
} from '../../src/services/accounting/fiscal-calendar-service.js';
import { AccountingError } from '../../src/utils/errors.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-781 (#602) · SEALING PERIOD 13 AGAIN THROUGH restorePeriodStatus
//
// `restorePeriodStatus` is the other half of `reopenClosedPeriod`: the VAT
// corrections (iva-ppd-reclass.ts, vat-overcredit.ts) reopen the period their
// entry belongs to, post, and put it back. Put back to 'hard_close', the last
// period of a year seals that year again, but the restore never swept: what
// was posted to the year's months after the first sweep stayed out of equity,
// and neither the result nor the audit row said so.
//
// Now a restore that would seal a year with such an entry is refused by key,
// naming the entries, and the period stays open: the seal is redone by the
// hard close, which re-reads the checklist and sweeps as the firm answered in
// cierre_recierre_de_periodo_reabierto. Every restore to 'hard_close' of a
// year's last period says in its audit row that it swept nothing.
//
// Hand figures, the same as MNE-001-662. March sale 10,000.00 (bank Dr / 4100
// Cr); December cost 6,000.00 (5100 Dr / bank Cr). Result 4,000.00, swept to
// 3300 as a credit: 3300 = −4,000.00. Late December cost of 800.00 (5100 Dr /
// bank Cr) after the seal: 5100 carries 800.00 in the sealed year. Sealing
// period 13 again by the hard close sweeps it: 5100 = 0 and
// 3300 = −(4,000 − 800) = −3,200.00.
// ============================================================

const YEAR = 2025;
const PERIOD_13 = `Year-end adjustments ${YEAR}`;

interface Books {
  f: Fixture;
  periods: Map<number, string>;
  yearId: string;
}

async function entry(f: Fixture, date: string, description: string, debit: string, credit: string, amount: string) {
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true }
  );
}

/** 2025 booked, every month hard-closed, and period 13 sealed: the default policy. */
async function sealedYear(name: string): Promise<Books> {
  const f = await crearInquilino(name);
  await sealYearWithoutAttestations(f);
  enterTenant(f.tenantId);
  await createFiscalYear(f.entityId, YEAR, new Date('2026-09-28T12:00:00Z'));
  const r = await query<{ period_number: number; id: string; fiscal_year_id: string }>(
    `SELECT fp.period_number, fp.id, fp.fiscal_year_id FROM fiscal_periods fp
       JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.year_number = $2`,
    [f.entityId, YEAR]
  );
  const periods = new Map(r.rows.map((p) => [p.period_number, p.id]));
  await entry(f, `${YEAR}-03-10`, 'March sale', f.roles.banco, f.cuentas['4100'], '10000.0000');
  await entry(f, `${YEAR}-12-10`, 'December cost', f.cuentas['5100'], f.roles.banco, '6000.0000');
  for (let month = 1; month <= 13; month++) {
    await softClosePeriod(periods.get(month)!, f.entityId, f.userId);
    await hardClosePeriod(periods.get(month)!, f.entityId, f.userId, month === 13 ? 'annual close' : undefined);
  }
  return { f, periods, yearId: r.rows[0].fiscal_year_id };
}

/** Debit minus credit of one account over the whole fiscal year. */
async function yearBalance(b: Books, accountId: string): Promise<number> {
  const { rows } = await query<{ s: string }>(
    `SELECT COALESCE(SUM(ab.debit_total - ab.credit_total), 0)::text AS s
       FROM account_balances ab
       JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
      WHERE ab.account_id = $1 AND ab.entity_id = $2 AND fp.fiscal_year_id = $3`,
    [accountId, b.f.entityId, b.yearId]
  );
  return Number(rows[0].s);
}

async function statusOf(periodId: string): Promise<string> {
  const { rows } = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [periodId]);
  return rows[0].status;
}

async function yearStatus(b: Books): Promise<string> {
  const { rows } = await query<{ status: string }>('SELECT status FROM fiscal_years WHERE id = $1', [b.yearId]);
  return rows[0].status;
}

async function closingEntries(b: Books): Promise<number> {
  const { rows } = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries
      WHERE entity_id = $1 AND fiscal_period_id = $2 AND entry_type = 'closing'`,
    [b.f.entityId, b.periods.get(13)]
  );
  return Number(rows[0].n);
}

/** The newest audit row of a period. */
async function lastAudit(periodId: string): Promise<{ action: string; new_values: Record<string, unknown> }> {
  const { rows } = await query<{ action: string; new_values: Record<string, unknown> }>(
    `SELECT action, new_values FROM audit_log
      WHERE entity_type = 'fiscal_period' AND entity_id = $1
      ORDER BY timestamp DESC, id DESC LIMIT 1`,
    [periodId]
  );
  return rows[0];
}

async function refusalOf(p: Promise<unknown>): Promise<AccountingError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(AccountingError);
    return err as AccountingError;
  }
  throw new Error('expected a refusal');
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a year with a cost posted after its sweep', () => {
  let b: Books;
  let lateNumber: string;
  beforeAll(async () => {
    b = await sealedYear('MNE-001-781 late');
  }, 240_000);

  it('a month that is not the seal restores to hard_close as before, late cost and all', async () => {
    enterTenant(b.f.tenantId);
    const december = b.periods.get(12)!;
    const r = await reopenClosedPeriod(b.f.entityId, december, b.f.userId, 'a late supplier bill');
    const late = await entry(b.f, `${YEAR}-12-22`, 'Late December cost', b.f.cuentas['5100'], b.f.roles.banco, '800.0000');
    lateNumber = late.entry_number;
    const back = await restorePeriodStatus(b.f.entityId, december, r.previousStatus, b.f.userId, 'bill posted');
    expect(back.status).toBe('hard_close');
    expect(await yearBalance(b, b.f.cuentas['5100'])).toBe(800);
    expect(await yearBalance(b, b.f.cuentas['3300'])).toBe(-4000);
    // A month seals no year: its audit row says nothing about a sweep.
    const audit = await lastAudit(december);
    expect(audit.action).toBe('close');
    expect(audit.new_values).not.toHaveProperty('swept');
    expect((await runLedgerChecks(b.f.entityId, ['year-sweep'])).map((h) => h.referencia)).toEqual([lateNumber]);
  });

  it('putting period 13 back to hard_close is refused by key, naming the late entry', async () => {
    enterTenant(b.f.tenantId);
    const p13 = b.periods.get(13)!;
    const closingsBefore = await closingEntries(b);
    const r = await reopenClosedPeriod(b.f.entityId, p13, b.f.userId, 'VAT reclassification of a period-13 entry');
    expect(r.previousStatus).toBe('hard_close');

    const refusal = await refusalOf(restorePeriodStatus(b.f.entityId, p13, 'hard_close', b.f.userId, 'restored'));
    expect(refusal.code).toBe('YEAR_RESEAL_NOT_SWEPT');
    expect(refusal.messageKey).toMatchObject({
      key: 'error.YEAR_RESEAL_NOT_SWEPT',
      params: { period: PERIOD_13, count: 1, entries: lateNumber },
    });
    expect(refusal.message).toContain(lateNumber);
    expect(refusal.message).toContain('cierre_recierre_de_periodo_reabierto');
    expect(refusal.localized('es')).toContain('sellaría el ejercicio otra vez sin barrerla');
    expect(refusal.details).toMatchObject({ late_postings: [expect.objectContaining({ entry_number: lateNumber })] });

    // Nothing was written: period 13 and its year stay open, no closing entry
    // was posted, and the year's figures are the ones before the restore.
    expect(await statusOf(p13)).toBe('open');
    expect(await yearStatus(b)).toBe('open');
    expect(await closingEntries(b)).toBe(closingsBefore);
    expect(await yearBalance(b, b.f.cuentas['5100'])).toBe(800);
    expect(await yearBalance(b, b.f.cuentas['3300'])).toBe(-4000);
    expect((await lastAudit(p13)).action).toBe('reopen');
  });

  it('putting it back to soft_close goes through: a soft close seals nothing', async () => {
    enterTenant(b.f.tenantId);
    const p13 = b.periods.get(13)!;
    const back = await restorePeriodStatus(b.f.entityId, p13, 'soft_close', b.f.userId, 'back to soft close');
    expect(back.status).toBe('soft_close');
    expect((await lastAudit(p13)).new_values).not.toHaveProperty('swept');
  });

  it('the hard close named in the refusal sweeps the late cost: 3300 = −3,200.00', async () => {
    enterTenant(b.f.tenantId);
    await hardClosePeriod(b.periods.get(13)!, b.f.entityId, b.f.userId, 'annual close again');
    expect(await yearBalance(b, b.f.cuentas['5100'])).toBe(0);
    expect(await yearBalance(b, b.f.cuentas['3300'])).toBe(-3200);
    expect(await runLedgerChecks(b.f.entityId, ['year-sweep'])).toEqual([]);
    expect(await yearStatus(b)).toBe('closed');
  });
});

describe('a sealed year with nothing posted after its sweep', () => {
  let b: Books;
  beforeAll(async () => {
    b = await sealedYear('MNE-001-781 clean');
  }, 240_000);

  it('period 13 restores to hard_close as before, and its audit row says it swept nothing', async () => {
    enterTenant(b.f.tenantId);
    const p13 = b.periods.get(13)!;
    const closingsBefore = await closingEntries(b);
    const r = await reopenClosedPeriod(b.f.entityId, p13, b.f.userId, 'VAT reclassification of a period-13 entry');
    const back = await restorePeriodStatus(b.f.entityId, p13, r.previousStatus, b.f.userId, 'restored');
    expect(back.status).toBe('hard_close');
    expect(await yearStatus(b)).toBe('closed');
    expect(await closingEntries(b)).toBe(closingsBefore);
    expect(await yearBalance(b, b.f.cuentas['3300'])).toBe(-4000);
    const audit = await lastAudit(p13);
    expect(audit.action).toBe('close');
    expect(audit.new_values).toMatchObject({ status: 'hard_close', swept: false, fiscal_year_closed: YEAR });
  });
});
