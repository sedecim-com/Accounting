import type pg from 'pg';
import { ValidationError } from '../../utils/errors.js';
import { YEAR_END_PERIOD_NUMBER } from '../accounting/fiscal-calendar-service.js';

// ============================================================
// THE YEAR-END INCOME TAX DRAFT, AND THE PERIOD ITS ENTRY BELONGS TO
// (MNE-001-300, #111)
//
// The year's income tax is proposed as a draft for `mnemosine review`
// (income-tax-provision.ts). December 31 belongs to December and to the
// year-end adjustment period (13), and the date alone picks December, so the
// approval names period 13 for this draft and types the entry as adjusting.
// What the proposal and `draft-service` must agree on lives here, so the
// approval does not import the service that imports it.
// ============================================================

/** What `ai_drafts.ai_model` says produced the draft. The agent cannot set it. */
export const INCOME_TAX_DRAFT_PRODUCER = 'mnemosine/income-tax-provision';

/** The reference that ties the draft, and its entry, to the year. Persisted: never rename it. */
export const incomeTaxProvisionReference = (year: number): string => `income-tax-provision:${year}`;

const REFERENCE_RE = /^income-tax-provision:(\d{4})$/;

/**
 * The year a draft provisions, or null when it is not this engine's draft.
 * Both the producer and the reference must say so: a reference alone is free
 * text any AI-authored draft can carry.
 */
export function yearOfIncomeTaxDraft(draft: { ai_model: string; payload: { reference?: string } }): number | null {
  if (draft.ai_model !== INCOME_TAX_DRAFT_PRODUCER) return null;
  const m = REFERENCE_RE.exec(draft.payload.reference ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * Period 13 of the year a year-end draft provisions, read from the STORED
 * draft so a correction cannot redirect it; undefined, with no query, for any
 * other draft. `createJournalEntry` then refuses a closed period or a date
 * outside it.
 */
export async function yearEndPeriodOfDraft(
  client: pg.PoolClient,
  entityId: string,
  draft: { ai_model: string; payload: { reference?: string } }
): Promise<string | undefined> {
  const year = yearOfIncomeTaxDraft(draft);
  if (year === null) return undefined;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM fiscal_periods WHERE entity_id = $1 AND period_number = $2 AND end_date = $3::date`,
    [entityId, YEAR_END_PERIOD_NUMBER, `${year}-12-31`]
  );
  if (rows.length !== 1) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.income_tax_provision.no_adjustment_period', params: { year } });
  }
  return rows[0].id;
}
