import type pg from 'pg';

// MNE-001-1433 · Apart from instalment-return.ts because the runs load it, and those of assets/ build
// constants while they load: this file imports nothing that runs.

export interface RowsOfARun {
  table: string;
  subject: string;
  /** SQL over the row `s`. */
  amount: string;
  /** Where the month of one subject is kept: locked, so a run of the month waits for this and this for it. */
  lock: string;
}

const SCHEDULE: RowsOfARun = {
  table: 'prepaid_amortization_schedules',
  subject: 'prepaid_expense_id',
  amount: 's.amortization_amount',
  lock: 'SELECT id FROM prepaid_expenses WHERE id = $1 AND entity_id = $2 FOR UPDATE',
};
/** What each run of a month writes besides its entry, by the `source_type` of that entry. */
export const ROWS_OF_A_RUN: Readonly<Record<string, RowsOfARun>> = {
  prepaid_amortization: SCHEDULE,
  deferred_revenue_recognition: SCHEDULE,
  depreciation: {
    table: 'depreciation_schedules',
    subject: 'asset_id',
    amount: 's.depreciation_expense',
    lock: 'SELECT id FROM fixed_assets WHERE id = $1 AND entity_id = $2 FOR UPDATE',
  },
  benefit_provision: {
    table: 'benefit_provision_schedules',
    subject: 'employee_id',
    amount: ['aguinaldo_amount', 'vacaciones_amount', 'prima_vacacional_amount'].map((column) => `s.${column}`).join(' + '),
    // One entry for the whole roll: its source is the period, and its rows are what a second run takes.
    lock: 'SELECT id FROM benefit_provision_schedules WHERE fiscal_period_id = $1 AND entity_id = $2 ORDER BY id FOR UPDATE',
  },
};

/** The lock a run of the month takes on what it is about to post, before its entry: the same one the reversal takes. */
export async function lockMonthOf(
  client: pg.PoolClient,
  sourceType: string,
  sourceId: string,
  entityId: string
): Promise<void> {
  await client.query(ROWS_OF_A_RUN[sourceType].lock, [sourceId, entityId]);
}
