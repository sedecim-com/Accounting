import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, postJournalEntry } from '../../src/services/accounting/posting.js';
import { softClosePeriod } from '../../src/services/accounting/period-close.js';
import { checkDraftDocument } from '../../src/services/accounting/journal-entry-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { runMonthlyProvisions } from '../../src/services/accruals/provisions-run.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-868 (#1068) · A SOFT-CLOSED MONTH TAKES WHAT THE PANEL SAYS.
//
// The case of the acceptance. March passes its checklist and is soft-closed.
// The next day a standard entry of 5,000.00 dated 31 March is posted, and the
// stored checklist no longer describes the month. Under the default
// (`soft_close_posting` = adjustments_and_engines) that entry is refused by
// key, naming the period, the key and the remedy; an adjusting entry posts,
// and so do the closing revaluation (USD 1,000.00 booked at 17.0000, closing
// rate 17.5000: a gain of 500.00) and the month's benefit accrual.
// ============================================================

const MARCH = 3;

async function refusal(act: Promise<unknown>): Promise<{ code?: string; message: string; messageKey?: { key: string } }> {
  try {
    await act;
  } catch (err) {
    return err as { code?: string; message: string; messageKey?: { key: string } };
  }
  throw new Error('expected the posting to be refused');
}

const fiveThousand = (f: Fixture, type: JournalEntryType, autoPost = true) =>
  createJournalEntry(
    f.entityId, '2026-03-31', type, 'Office supplies found after the cut',
    [
      { account_id: f.cuentas['6100'], debit_amount: '5000.0000', credit_amount: null, description: 'supplies' },
      { account_id: f.roles.banco, debit_amount: null, credit_amount: '5000.0000', description: 'paid' },
    ],
    f.userId, { autoPost }
  );

async function postedInMarch(f: Fixture): Promise<number> {
  const r = await query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM journal_entries WHERE entity_id = $1 AND fiscal_period_id = $2 AND status = 'posted'`,
    [f.entityId, f.periodos[MARCH]]
  );
  return Number(r.rows[0].n);
}

/** January, February and March soft-closed in order, as a firm closes them. */
async function softCloseThroughMarch(f: Fixture): Promise<void> {
  for (const m of [1, 2, MARCH]) await softClosePeriod(f.periodos[m], f.entityId, f.userId);
}

apartarCatalogos('exchange_rates');

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-868 · March in soft close, under the default', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await crearInquilino('MNE-001-868 March in soft close');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await softCloseThroughMarch(f);
  });

  it('entry create --type standard of 5,000.00 dated 31 March is refused by key, naming March, the key and the remedy', async () => {
    const before = await postedInMarch(f);
    const r = await refusal(fiveThousand(f, JournalEntryType.STANDARD));
    expect(r.code).toBe('PERIOD_CLOSED');
    expect(r.messageKey?.key).toBe('error.PERIOD_CLOSED.soft_close');
    expect(r.message).toBe(
      'Periodo 3/2026 is in soft close and soft_close_posting is "adjustments_and_engines": only adjusting and closing ' +
        'entries and the entries an engine computes post into it, and this one is a standard entry. Reopen the period ' +
        '(mnemosine period reopen "Periodo 3/2026" --reason ...) or post it as an adjusting entry (--type adjusting); nothing was posted.'
    );
    expect(await postedInMarch(f)).toBe(before);
  });

  it('a standard draft is still written, and entry post refuses it the same way', async () => {
    const draft = await fiveThousand(f, JournalEntryType.STANDARD, false);
    expect(draft.status).toBe('draft');
    const r = await refusal(postJournalEntry(draft.id, f.userId));
    expect(r.code).toBe('PERIOD_CLOSED');
    expect(r.messageKey?.key).toBe('error.PERIOD_CLOSED.soft_close');
    const status = await query<{ status: string }>(`SELECT status FROM journal_entries WHERE id = $1`, [draft.id]);
    expect(status.rows[0].status).toBe('draft');
    await query(`DELETE FROM journal_entry_lines WHERE journal_entry_id = $1`, [draft.id]);
    await query(`DELETE FROM journal_entries WHERE id = $1`, [draft.id]);
  });

  it('entry check says the same before anything is written', async () => {
    const bank = await query<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [f.roles.banco]);
    const check = await checkDraftDocument({
      entityId: f.entityId, createdBy: f.userId, date: '2026-03-31', type: 'standard',
      lines: [{ account: '6100', debit: '5000.00' }, { account: bank.rows[0].code, credit: '5000.00' }],
    });
    expect(check.period_status).toBe('soft_close');
    expect(check.errors).toEqual([expect.stringMatching(/^Periodo 3\/2026 is in soft close and soft_close_posting is "adjustments_and_engines"/)]);
  });

  it('the same 5,000.00 typed adjusting posts into March', async () => {
    const before = await postedInMarch(f);
    const e = await fiveThousand(f, JournalEntryType.ADJUSTING);
    expect(e.status).toBe('posted');
    expect(await postedInMarch(f)).toBe(before + 1);
  });

  it('anything_with_warning lets the standard entry through, as before the key', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'anything_with_warning', f.userId);
    expect((await fiveThousand(f, JournalEntryType.STANDARD)).status).toBe('posted');
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'it@example.test');
  });

  it('nothing refuses even the adjusting entry, and says to reopen or answer the key otherwise', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'nothing', f.userId);
    const r = await refusal(fiveThousand(f, JournalEntryType.ADJUSTING));
    expect(r.code).toBe('PERIOD_CLOSED');
    expect(r.message).toMatch(/is "nothing": no entry posts into it until it is reopened\. .* or answer soft_close_posting otherwise in the panel; nothing was posted\.$/);
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'it@example.test');
  });

  it('a hard-closed month still refuses as before, whatever the answer', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'anything_with_warning', f.userId);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [f.periodos[1]]);
    const r = await refusal(createJournalEntry(
      f.entityId, '2026-01-31', JournalEntryType.ADJUSTING, 'late',
      [
        { account_id: f.cuentas['6100'], debit_amount: '1.0000', credit_amount: null, description: 'x' },
        { account_id: f.roles.banco, debit_amount: null, credit_amount: '1.0000', description: 'x' },
      ],
      f.userId, { autoPost: true }
    ));
    expect(r.code).toBe('PERIOD_CLOSED');
    expect(r.messageKey?.key).toBe('error.PERIOD_CLOSED.no_open_period');
    await reopenPolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'soft_close_posting', 'it@example.test');
  });
});

describe('MNE-001-868 · the engines still post into a soft-closed March under the default', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await crearInquilino('MNE-001-868 engines after the cut');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    // The revaluation and the accrual are what this block posts after the cut,
    // so the close is told not to wait for them (MNE-001-957's two keys).
    for (const key of ['fx_revaluation_missing_at_close', 'benefit_accrual_missing_at_close']) {
      await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, 'warn', f.userId);
    }
    await createJournalEntry(
      f.entityId, '2026-03-10', JournalEntryType.STANDARD, 'USD 1,000.00 deposited',
      [
        { account_id: f.roles.banco, debit_amount: '17000.0000', credit_amount: null, description: 'USD 1,000.00',
          currency_code: 'USD', foreign_debit: '1000.0000', exchange_rate: '17.0000' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '17000.0000', description: 'export sale' },
      ],
      f.userId, { autoPost: true }
    );
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-03-31', tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });
    const scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto,
         tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
       VALUES ($1, $2, $3, 'E-868', 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX',
         'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901', '1049.3200', '365000.00', '01',
         '02', $4, 'salary', 'MXN')`,
      [uuidv4(), f.tenantId, f.entityId, scheduleId]
    );
    await softCloseThroughMarch(f);
  });

  it('closing fx revalue posts the 500.00 gain into March', async () => {
    const run = await revalueForeignBalances({ tenantId: f.tenantId, entityId: f.entityId }, f.periodos[MARCH], f.userId);
    expect(run.gain).toBe('500.0000');
    const e = await query<{ status: string; fiscal_period_id: string }>(
      `SELECT status, fiscal_period_id FROM journal_entries WHERE id = $1`, [run.entry?.id]
    );
    expect(e.rows[0]).toEqual({ status: 'posted', fiscal_period_id: f.periodos[MARCH] });
  });

  it('the month\'s benefit accrual posts into March', async () => {
    const r = await runMonthlyProvisions(f.entityId, f.periodos[MARCH], f.userId);
    expect(r.processed).toBe(1);
  });
});
