import Decimal from 'decimal.js';
import type pg from 'pg';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { YEAR_END_PERIOD_NUMBER } from '../accounting/fiscal-calendar-service.js';
import { CORPORATE_INCOME_TAX_RATE_KEY, corporateIncomeTaxRateAt } from '../fiscal/provisional-income-tax-inputs.js';
import { LegalParameterUnavailableError, notInForce } from '../jurisdiction/legal-parameters.js';
import { queryAccumulatedBalances, queryTrialBalanceRows } from '../reporting/report-service.js';
import { INCOME_TAX_DRAFT_PRODUCER, incomeTaxProvisionReference } from './income-tax-provision-link.js';

// ============================================================
// THE INCOME TAX OF THE YEAR, PROPOSED AT CLOSE — MNE-001-300 (#111, option
// (b)), part 1: the current tax
//
// LISR art. 9: a legal entity computes its income tax by applying the rate
// of 30 % to the fiscal result of the year. The fiscal result is the
// accountant's, with its source, until the annual ISR working paper exists
// (MNE-001-850) and it is read from it with the same arithmetic; the rate is
// the `legal_parameters` row the provisional paper already reads, in force
// at 31 December. A tax loss of the year is a fiscal result of zero.
//
// NIF D-4, as the agent's register carries it: the current tax is a charge
// to results against the tax payable. The close books the caused tax LESS
// what the year already charged to the expense role (a firm that booked its
// provisional payments as expense month by month), and takes an excess back.
// The provisional payments made are captured too: caused less paid is what
// the annual return will ask for, and when the payable account would not end
// at that figure this says so, because the payments sit in another account
// and a person nets them.
//
// The result is ONE DRAFT for `mnemosine review`, never an entry: a person
// approves it there, and the approval books it in period 13 as an adjusting
// entry (income-tax-provision-link.ts). The figures, their source and the
// rate row travel in the draft's payload as `calculation_metadata`. Never
// twice, by what the books hold: while a draft awaits review the same figures
// find it and other figures are refused; once posted, the year's charge
// holds it, and a new request proposes only the difference.
//
// NOT HERE YET: the deferred tax of the declared temporary differences
// (1310 / 2300), which is part 2, and the effective-rate reconciliation.
// Every proposal says so in a finding.
// ============================================================

const ROLE_EXPENSE = 'isr_causado_gasto';
const ROLE_PAYABLE = 'isr_por_pagar';
/** c_RegimenFiscal 601, the general regime of legal entities, whose art. 9 this is. */
const GENERAL_REGIME = '601';

/** What the accountant captures, as four-decimal strings, and where it was read. */
export interface IncomeTaxFigures {
  taxableResult: string;
  provisionalPayments: string;
  source: string;
}

/** LISR art. 9: the fiscal result at the rate, to the cent half up. */
export function currentIncomeTax(taxableResult: Decimal.Value, rate: Decimal.Value): Decimal {
  return new Decimal(taxableResult).times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** What the close books: the caused tax less what the year already charged to results. */
export function incomeTaxAdjustment(currentTax: Decimal.Value, recognized: Decimal.Value): Decimal {
  return new Decimal(currentTax).minus(recognized).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export interface IncomeTaxCalculation {
  year: number;
  figures: { taxable_result: string; provisional_payments: string; source: string };
  rate: { key: string; value: string; effective_from: string; source_url: string };
  current_tax: string;
  /** The year's net debit on the expense role before this proposal. */
  recognized: string;
  adjustment: string;
  /** Caused less provisional payments: what the annual return asks for (negative: in favor). */
  net_payable: string;
  /** The payable account's credit balance at year end once the draft is posted. */
  payable_after: string;
  deferred_tax: 'not_included';
}

export interface IncomeTaxProposal {
  outcome: 'proposed' | 'exists' | 'nothing_to_propose' | 'dry_run';
  calculation: IncomeTaxCalculation;
  draft: { id: string; status: string } | null;
  findings: Array<{ code: string; text: KeyedText }>;
}

const refuse = (key: TranslationKey, params?: Record<string, string | number>): ValidationError =>
  new ValidationError({ key, params });

/**
 * Proposes the year's current income tax as a draft for review. Reads, all
 * bounded by the entity: a lock per entity and year, the entity with its
 * period 13, the two roles with their codes, the draft awaiting review, then
 * (only when none awaits) the rate, the year's trial balance and the payable
 * account's balance through report-service. None per row.
 */
export async function proposeIncomeTaxAtClose(
  scope: EntityScope,
  input: { year: number; figures: IncomeTaxFigures; dryRun?: boolean }
): Promise<IncomeTaxProposal> {
  const { tenantId, entityId } = scope;
  const { year, figures } = input;
  const yearEnd = `${year}-12-31`;
  const reference = incomeTaxProvisionReference(year);
  const captured: IncomeTaxCalculation['figures'] = {
    taxable_result: figures.taxableResult, provisional_payments: figures.provisionalPayments, source: figures.source,
  };

  return withTransaction(async (client: pg.PoolClient) => {
    // Two requests of the same year wait for each other instead of both drafting.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${reference}:${entityId}`]);
    const { rows: [entity] } = await client.query<{ tax_regime: string | null; period_id: string | null }>(
      `SELECT le.tax_regime,
              (SELECT fp.id FROM fiscal_periods fp
                WHERE fp.entity_id = le.id AND fp.period_number = $3 AND fp.end_date = $4::date
                  AND fp.status NOT IN ('hard_close', 'locked')) AS period_id
         FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2`,
      [entityId, tenantId, YEAR_END_PERIOD_NUMBER, yearEnd]
    );
    if (!entity) throw new NotFoundError('Legal entity', entityId);
    if (entity.tax_regime !== null && entity.tax_regime !== GENERAL_REGIME) {
      throw refuse('error.VALIDATION_ERROR.income_tax_provision.regime', { regime: entity.tax_regime });
    }
    if (!entity.period_id) throw refuse('error.VALIDATION_ERROR.income_tax_provision.no_adjustment_period', { year });
    const findings: IncomeTaxProposal['findings'] = [];
    if (entity.tax_regime === null) {
      findings.push({ code: 'ISR-PROVISION-REGIME-UNDECLARED', text: { key: 'annual.income_tax.finding.regime_undeclared' } });
    }

    const { rows: roleRows } = await client.query<{ role: string; account_id: string; code: string }>(
      `SELECT r.role, r.account_id, a.code
         FROM account_roles r JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
        WHERE r.entity_id = $1 AND r.tenant_id = $2 AND r.role = ANY($3) AND r.qualifier IS NULL`,
      [entityId, tenantId, [ROLE_EXPENSE, ROLE_PAYABLE]]
    );
    const roles = new Map(roleRows.map((r) => [r.role, r]));
    const expense = roles.get(ROLE_EXPENSE);
    const payable = roles.get(ROLE_PAYABLE);
    if (!expense || !payable) {
      const missing = [ROLE_EXPENSE, ROLE_PAYABLE].filter((r) => !roles.has(r));
      throw refuse('error.VALIDATION_ERROR.income_tax_provision.roles_missing', { roles: missing.join(', ') });
    }

    // The engine's own draft, by producer and reference: never by a line's text.
    const { rows: [pending] } = await client.query<{ id: string; metadata: IncomeTaxCalculation | null }>(
      `SELECT id, payload->'calculation_metadata' AS metadata FROM ai_drafts
        WHERE tenant_id = $1 AND entity_id = $2 AND ai_model = $3 AND payload->>'reference' = $4
          AND status = 'pending_review'
        ORDER BY created_at DESC LIMIT 1`,
      [tenantId, entityId, INCOME_TAX_DRAFT_PRODUCER, reference]
    );
    if (pending) {
      const held = pending.metadata?.figures;
      if (!pending.metadata || held?.taxable_result !== captured.taxable_result || held.provisional_payments !== captured.provisional_payments) {
        throw refuse('error.VALIDATION_ERROR.income_tax_provision.other_figures_pending', { draft: pending.id, year });
      }
      return { outcome: 'exists', calculation: pending.metadata, draft: { id: pending.id, status: 'pending_review' }, findings };
    }

    let rate;
    try {
      rate = await corporateIncomeTaxRateAt(yearEnd, client);
    } catch (e) {
      // MNE-001-1036: the shared refusal of a figure of the law with no row in
      // force (MNE-001-326), which names the loader; the same exit code.
      throw e instanceof LegalParameterUnavailableError ? notInForce(e) : e;
    }

    const balance = await queryTrialBalanceRows(
      entityId, { sinceDate: `${year}-01-01`, untilDate: yearEnd, excludeClosingEntries: true }, client);
    const charged = balance.find((b) => b.account_id === expense.account_id);
    const recognized = new Decimal(charged?.debit_total ?? 0).minus(charged?.credit_total ?? 0);
    const [held] = await queryAccumulatedBalances(
      entityId, { date: yearEnd, inclusive: true }, { accountId: payable.account_id, ignoreClosingPolicy: true, client });
    const currentTax = currentIncomeTax(figures.taxableResult, rate.value);
    const adjustment = incomeTaxAdjustment(currentTax, recognized);
    const netPayable = currentTax.minus(figures.provisionalPayments);
    // Debit-positive in the ledger; a liability is said by its credit balance.
    const payableAfter = new Decimal(held?.balance ?? 0).negated().plus(adjustment);
    const calculation: IncomeTaxCalculation = {
      year, figures: captured,
      rate: { key: CORPORATE_INCOME_TAX_RATE_KEY, value: rate.value, effective_from: rate.effectiveFrom, source_url: rate.sourceUrl },
      current_tax: currentTax.toFixed(2), recognized: recognized.toFixed(4), adjustment: adjustment.toFixed(2),
      net_payable: netPayable.toFixed(2), payable_after: payableAfter.toFixed(2), deferred_tax: 'not_included',
    };
    if (!payableAfter.toDecimalPlaces(2).equals(netPayable.toDecimalPlaces(2))) {
      findings.push({
        code: 'ISR-PROVISION-PAYABLE-DIFFERS',
        text: {
          key: 'annual.income_tax.finding.payable_differs',
          params: { account: payable.code, held: calculation.payable_after, expected: calculation.net_payable },
        },
      });
    }
    findings.push({ code: 'ISR-PROVISION-DEFERRED-NOT-INCLUDED', text: { key: 'annual.income_tax.finding.deferred_not_included' } });
    if (adjustment.isZero()) return { outcome: 'nothing_to_propose', calculation, draft: null, findings };
    if (input.dryRun) return { outcome: 'dry_run', calculation, draft: null, findings };

    const amount = adjustment.abs().toNumber();
    const [debit, credit] = adjustment.isPositive() ? [expense, payable] : [payable, expense];
    const payload: DraftPayload & { calculation_metadata: IncomeTaxCalculation } = {
      entry_date: yearEnd,
      description: `Income tax of ${year} (LISR art. 9, NIF D-4)`,
      reference,
      lines: [
        { account_code: debit.code, debit: amount, description: `Current income tax ${year}` },
        { account_code: credit.code, credit: amount, description: `Current income tax ${year}` },
      ],
      calculation_metadata: calculation,
    };
    const draft = await createDraft(
      scope,
      {
        payload,
        // The figures are the accountant's and the rate the law's: nothing here is a guess.
        confidence: 1,
        reasoning:
          `Current income tax of ${year}: fiscal result ${captured.taxable_result} x ${rate.value} (LISR art. 9) = ${calculation.current_tax}; ` +
          `already charged to results in the year ${calculation.recognized}; this draft books ${calculation.adjustment}. ` +
          `Provisional payments ${captured.provisional_payments}: the annual return asks for ${calculation.net_payable}. ` +
          `Figures read from: ${captured.source}. The deferred tax (NIF D-4) is not in this draft.`,
        model: INCOME_TAX_DRAFT_PRODUCER,
        userRequest: captured.source,
      },
      client
    );
    return { outcome: 'proposed', calculation, draft: { id: draft.id, status: 'pending_review' }, findings };
  });
}
