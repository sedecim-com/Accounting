import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { inReadOnlySnapshot } from '../../database/read-only-snapshot.js';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { currentIncomeTax } from '../accruals/income-tax-provision.js';
import { ptuBase } from '../accruals/ptu.js';
import { annualExemptPay } from '../payroll/mx/annual-exempt-pay.js';
import { LegalParameterUnavailableError, notInForce } from '../jurisdiction/legal-parameters.js';
import { queryTrialBalanceRows } from '../reporting/report-service.js';
import { annualIncomeThresholdAt, readDeductionControlExclusion } from './deduction-control.js';
import { inFull, LOSS_LIFE_YEARS, pendingLossesFor, takeOldestFirst } from './pending-tax-losses.js';
import { lossesUpdateTarget } from './provisional-income-tax.js';
import {
  CORPORATE_INCOME_TAX_RATE_KEY,
  corporateIncomeTaxRateAt,
} from './provisional-income-tax-inputs.js';

// ============================================================
// THE ANNUAL ISR WORKPAPER OF A LEGAL ENTITY — MNE-001-850 (#1422), part 1
//
// LISR art. 9, from the books to the tax:
//
//   book income and book expenses of the year (report-service's trial
//     balance, revenue and expense accounts, closing entries excluded
//     whatever the panel says: a tax figure, not a presentation)
//   ± the captured items, each on its side and in its direction (KINDS)
//   = accumulable income and authorized deductions
//   − PTU paid in the year (art. 9 fr. I)            = fiscal profit
//   − pending losses, updated to June (art. 57)      = fiscal result
//   × the corporate rate in force on 31 December     = the tax of the year
//
// A loss of the year is art. 57's: deductions above income, increased by the
// PTU paid. The PTU base is art. 9's last two paragraphs (`ptuBase`, the
// arithmetic of `ptu close`): no PTU paid, no losses, less the non-deductible
// exempt pay of art. 28 fr. XXX. Art. 78-A leaves it out of its limits.
//
// The items are the accountant's, with their source, in the append-only table
// of migration 433, until this paper reads their engines. Two already exist
// (`asset book diff`, MNE-001-885, and the updated deduction of investments of
// `asset tax-schedule export`, MNE-001-917), and reading them is part 2; the
// inflation adjustment is MNE-001-920. The non-deductible exempt pay has its
// engine (annual-exempt-pay.ts, MNE-001-944): while a person's capture stands it
// rules and the paper names the difference; with none, the calculated one enters.
// The pending losses are the capture `annual figure record` keeps of the
// previous year's return, by year of origin when it was captured so
// (pending-tax-losses.ts, MNE-001-921). A kind with no capture counts as
// zero and the paper names it: capture 0 to say it is zero.
//
// WHAT IT DOES NOT COMPUTE, AND SAYS. From 2027, art. 78-A limits the
// deductions and losses of an entity whose accumulable income passes the
// threshold: the paper does not apply those limits yet, so above it the tax
// figures are withheld (blocking finding) unless the panel's
// `isr_deduction_control_exclusion` takes the entity out (art. 78-E).
//
// It writes nothing: `ptu close` and `annual income-tax close` still take
// their figures by flag, and reading them from here is part 2.
// ============================================================

/** Which figure an item moves, and in which direction. */
export type ItemEffect = 'adds_income' | 'less_income' | 'adds_deduction' | 'less_deduction' | 'ptu_paid';

/** The persisted kinds of migration 433, each with its effect and the article it reconciles under. Never respell one. */
export const KINDS = {
  inflation_adjustment_accumulable: { effect: 'adds_income', article: 'LISR 44-46' },
  advances_collected: { effect: 'adds_income', article: 'LISR 17 fr. I' },
  advances_accumulated_before: { effect: 'less_income', article: 'LISR 17 fr. I' },
  non_accumulable_income: { effect: 'less_income', article: 'LISR 16' },
  non_deductible_expenses: { effect: 'less_deduction', article: 'LISR 28' },
  non_deductible_exempt_pay: { effect: 'less_deduction', article: 'LISR 28 fr. XXX' },
  book_depreciation: { effect: 'less_deduction', article: 'LISR 31-35' },
  tax_depreciation: { effect: 'adds_deduction', article: 'LISR 31-35' },
  inflation_adjustment_deductible: { effect: 'adds_deduction', article: 'LISR 44-46' },
  book_cost_of_sales: { effect: 'less_deduction', article: 'LISR 39' },
  tax_cost_of_sales: { effect: 'adds_deduction', article: 'LISR 39' },
  credit_loss_allowance: { effect: 'less_deduction', article: 'LISR 28 fr. VIII' },
  bad_debt_deduction: { effect: 'adds_deduction', article: 'LISR 25 fr. V, 27 fr. XV' },
  ptu_paid: { effect: 'ptu_paid', article: 'LISR 9 fr. I' },
} as const satisfies Record<string, { effect: ItemEffect; article: string }>;
export type WorkpaperItemKind = keyof typeof KINDS;
export const WORKPAPER_ITEM_KINDS = Object.keys(KINDS) as WorkpaperItemKind[];

/** The source of the exempt pay when nobody captured it: the command that shows where it comes from. */
export const EXEMPT_PAY_SOURCE = 'mnemosine annual exempt-pay calculate';

/** c_RegimenFiscal 601, the general regime of legal entities, whose art. 9 this is. */
const GENERAL_REGIME = '601';

/** The year's figures, from the book totals, the items in force and the updated pending losses. */
export interface AnnualIncomeTaxFigures {
  accumulableIncome: Decimal;
  authorizedDeductions: Decimal;
  ptuPaid: Decimal;
  /** Art. 9 fr. I; zero when the year ends in a loss. */
  fiscalProfit: Decimal;
  /** Art. 57: deductions above income, plus the PTU paid; zero otherwise. */
  fiscalLoss: Decimal;
  /** Never more than the fiscal profit (art. 57, third paragraph: what could be applied, is). */
  lossesApplied: Decimal;
  taxResult: Decimal;
  ptuBase: Decimal;
}

export function annualIncomeTaxFigures(input: {
  bookIncome: Decimal.Value;
  bookExpenses: Decimal.Value;
  items: ReadonlyArray<{ kind: WorkpaperItemKind; amount: Decimal.Value }>;
  pendingLosses: Decimal.Value;
}): AnnualIncomeTaxFigures {
  const total = (effect: ItemEffect): Decimal =>
    input.items.filter((i) => KINDS[i.kind].effect === effect).reduce((s, i) => s.plus(i.amount), new Decimal(0));
  const accumulableIncome = new Decimal(input.bookIncome).plus(total('adds_income')).minus(total('less_income'));
  const authorizedDeductions = new Decimal(input.bookExpenses).plus(total('adds_deduction')).minus(total('less_deduction'));
  const ptuPaid = total('ptu_paid');
  const margin = accumulableIncome.minus(authorizedDeductions);
  const fiscalProfit = Decimal.max(margin.minus(ptuPaid), 0);
  const fiscalLoss = margin.isNegative() ? margin.negated().plus(ptuPaid) : new Decimal(0);
  const lossesApplied = Decimal.min(input.pendingLosses, fiscalProfit);
  const exemptPay = input.items.find((i) => i.kind === 'non_deductible_exempt_pay')?.amount ?? 0;
  return {
    accumulableIncome, authorizedDeductions, ptuPaid, fiscalProfit, fiscalLoss, lossesApplied,
    taxResult: fiscalProfit.minus(lossesApplied),
    ptuBase: ptuBase({
      accumulableIncome: accumulableIncome.toFixed(4), authorizedDeductions: authorizedDeductions.toFixed(4),
      nonDeductibleExemptPay: new Decimal(exemptPay).toFixed(4), source: '',
    }),
  };
}

export interface WorkpaperItem {
  kind: WorkpaperItemKind;
  effect: ItemEffect;
  article: string;
  amount: string;
  source: string;
  /** Null for a figure this paper calculated: nobody captured it. */
  recorded_at: string | null;
}

export interface WorkpaperFinding {
  code: string;
  /** A blocking finding withholds the tax figures it makes wrong. */
  blocking: boolean;
  text: KeyedText;
}

export interface AnnualIncomeTaxWorkpaper {
  year: number;
  book: { income: string; expenses: string; result: string };
  items: WorkpaperItem[];
  not_captured: WorkpaperItemKind[];
  /** What the paychecks of the year give for `non_deductible_exempt_pay`. Null with no pay of the year, and without Mexican books. */
  exempt_pay: { non_deductible: string; factor: string; quotient: string | null; previous_quotient: string | null } | null;
  losses: {
    source_fiscal_year: number; source_document: string; captured: string;
    /** Null when the losses by year do not share one. */
    updated_through: string | null; updated_to: string;
    /** The INPC quotient as it comes out, and what multiplied the loss: never below 1 (CFF art. 17-A). */
    factor: string | null; factor_applied: string | null;
    updated: string;
    /** MNE-001-921 · only when the return was captured by year of origin: each loss alive, the oldest first. */
    by_origin?: Array<{
      loss_year: number; last_year: boolean; source_document: string; captured: string;
      updated_through: string; factor: string; factor_applied: string; updated: string;
      /** What the profit takes of it, and what is left. Null while the tax result is withheld. */
      applied: string | null; left: string | null;
    }>;
  } | null;
  accumulable_income: string;
  authorized_deductions: string;
  ptu_paid: string;
  /** Null while a blocking finding stands. */
  fiscal_profit: string | null;
  fiscal_loss: string | null;
  losses_applied: string | null;
  tax_result: string | null;
  rate: { key: string; value: string; effective_from: string; source_url: string };
  current_tax: string | null;
  ptu_base: string;
  findings: WorkpaperFinding[];
}

const refuse = (key: TranslationKey, params?: Record<string, string | number>): ValidationError =>
  new ValidationError({ key, params });

/**
 * Records one item of the year's paper. Never overwrites: an earlier capture
 * of the same kind stays as history and this one is in force. The entity and
 * the user are bound inside the statement, so a foreign one answers 404.
 */
export async function recordWorkpaperItem(
  scope: EntityScope,
  item: { year: number; kind: WorkpaperItemKind; amount: string; source: string; recordedBy: string }
): Promise<{ id: string; recorded_at: string }> {
  return withTransaction(async (client) => {
    const { rows: [row] } = await client.query<{ found: boolean; id: string | null; recorded_at: string | null }>(
      `WITH le AS (SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2),
            who AS (SELECT id FROM users WHERE id = $7::uuid AND tenant_id = $2),
            ins AS (
              INSERT INTO income_tax_annual_workpaper_items (entity_id, fiscal_year, kind, amount, source_document, recorded_by)
              SELECT le.id, $3, $4, $5::numeric, $6, who.id FROM le, who
              RETURNING id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at)
       SELECT EXISTS (SELECT 1 FROM le) AS found, ins.id, ins.recorded_at FROM (SELECT 1) one LEFT JOIN ins ON true`,
      [scope.entityId, scope.tenantId, item.year, item.kind, item.amount, item.source.trim(), item.recordedBy]
    );
    if (!row?.found) throw new NotFoundError('Legal entity', scope.entityId);
    if (!row.id || !row.recorded_at) throw new NotFoundError('User', item.recordedBy);
    return { id: row.id, recorded_at: row.recorded_at };
  });
}

/**
 * The annual paper of one fiscal year. Reads, all bounded by the entity: the
 * entity, the year's trial balance through report-service, the items in
 * force, the pending losses of the previous year's return and their INPC
 * factor, the rate, and from 2027 the art. 78-A threshold (with the panel's
 * exclusion only above it). None per row, and all in one snapshot. Writes nothing.
 */
export async function buildAnnualIncomeTaxWorkpaper(scope: EntityScope, year: number): Promise<AnnualIncomeTaxWorkpaper> {
  const { tenantId, entityId } = scope;
  const yearEnd = `${year}-12-31`;
  return inReadOnlySnapshot(tenantId, async (client: pg.PoolClient) => {
    const { rows: [entity] } = await client.query<{ tax_regime: string | null }>(
      'SELECT tax_regime FROM legal_entities WHERE id = $1 AND tenant_id = $2', [entityId, tenantId]);
    if (!entity) throw new NotFoundError('Legal entity', entityId);
    if (entity.tax_regime !== null && entity.tax_regime !== GENERAL_REGIME) {
      throw refuse('error.VALIDATION_ERROR.income_tax_workpaper.regime', { regime: entity.tax_regime });
    }
    const findings: WorkpaperFinding[] = [];
    const note = (code: string, key: TranslationKey, params?: Record<string, string | number>, blocking = false): void => {
      findings.push({ code, blocking, text: { key, params } });
    };
    if (entity.tax_regime === null) note('ISR-ANNUAL-REGIME-UNDECLARED', 'annual.income_tax.finding.regime_undeclared');

    const balance = await queryTrialBalanceRows(
      entityId, { sinceDate: `${year}-01-01`, untilDate: yearEnd, excludeClosingEntries: true }, client);
    const net = (type: string): Decimal => balance
      .filter((b) => b.account_type === type)
      .reduce((s, b) => s.plus(b.debit_total).minus(b.credit_total), new Decimal(0));
    const bookIncome = net('revenue').negated();
    const bookExpenses = net('expense');

    const { rows: captured } = await client.query<{ kind: WorkpaperItemKind; amount: string; source: string; recorded_at: string }>(
      `SELECT DISTINCT ON (i.kind) i.kind, i.amount::text AS amount, i.source_document AS source,
              to_char(i.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at
         FROM income_tax_annual_workpaper_items i
         JOIN legal_entities le ON le.id = i.entity_id AND le.tenant_id = $2
        WHERE i.entity_id = $1 AND i.fiscal_year = $3
        ORDER BY i.kind, i.seq DESC`,
      [entityId, tenantId, year]
    );
    const items: WorkpaperItem[] = WORKPAPER_ITEM_KINDS.flatMap((kind) => {
      const row = captured.find((c) => c.kind === kind);
      return row ? [{ ...row, effect: KINDS[kind].effect, article: KINDS[kind].article }] : [];
    });
    // LISR art. 28 fr. XXX: a person's capture rules over the figure of the paychecks.
    // Null for an entity without Mexican books: its sheet does not exist.
    const pay = await annualExemptPay(client, scope, year);
    const exemptPay = pay?.has_pay ? pay : null;
    if (exemptPay) {
      const { non_deductible: amount, factor } = exemptPay;
      const own = items.find((i) => i.kind === 'non_deductible_exempt_pay');
      if (!own) {
        items.push({
          kind: 'non_deductible_exempt_pay', ...KINDS.non_deductible_exempt_pay, amount: new Decimal(amount).toFixed(4),
          source: EXEMPT_PAY_SOURCE, recorded_at: null,
        });
        items.sort((a, b) => WORKPAPER_ITEM_KINDS.indexOf(a.kind) - WORKPAPER_ITEM_KINDS.indexOf(b.kind));
        note('ISR-ANNUAL-EXEMPT-PAY-CALCULATED', 'annual.income_tax.workpaper.finding.exempt_pay_calculated', { year, amount, factor });
      } else if (!new Decimal(own.amount).equals(amount)) {
        // The tax takes the capture whole, so it is compared and told whole: half a cent can move the tax by one.
        const [typed, calculated] = inFull(own.amount, amount);
        note('ISR-ANNUAL-EXEMPT-PAY-DIFFERS', 'annual.income_tax.workpaper.finding.exempt_pay_differs',
          { year, captured: typed, amount: calculated, factor });
      }
      if (exemptPay.findings.length > 0) {
        note('ISR-ANNUAL-EXEMPT-PAY-REVIEW', 'annual.income_tax.workpaper.finding.exempt_pay_review',
          { year, count: exemptPay.findings.length, codes: exemptPay.findings.map((f) => f.code).join(', ') });
      }
    }
    const notCaptured = WORKPAPER_ITEM_KINDS.filter((k) => !items.some((i) => i.kind === k));
    if (notCaptured.length > 0) {
      note('ISR-ANNUAL-ITEMS-NOT-CAPTURED', 'annual.income_tax.workpaper.finding.items_not_captured', { kinds: notCaptured.join(', '), year });
    }

    // The losses the provisional paper of December reads: the previous year's
    // return, updated through June of this year (LISR art. 57).
    let losses: AnnualIncomeTaxWorkpaper['losses'] = null;
    let lossesBlocked = false;
    const target = lossesUpdateTarget(year, 12);
    const reading = await pendingLossesFor(scope, year, target, 'annual', client);
    if (reading.kind === 'none') {
      note('ISR-ANNUAL-LOSSES-NOT-CAPTURED', 'annual.income_tax.workpaper.finding.losses_not_captured', { year: year - 1 });
    } else if (reading.kind === 'stale') {
      lossesBlocked = true;
      note('ISR-ANNUAL-LOSSES-STALE', 'annual.income_tax.workpaper.finding.losses_stale',
        { source: reading.sourceFiscalYear, year: year - 1 }, true);
    } else if (reading.kind === 'not_updated') {
      lossesBlocked = true;
      const { updatedThrough: through, updatedTo, reason, lossYear } = reading;
      if (lossYear === null) {
        note('ISR-ANNUAL-LOSSES-NOT-UPDATED', 'annual.income_tax.workpaper.finding.losses_not_updated', { through, target: updatedTo, reason }, true);
      } else {
        note('ISR-ANNUAL-LOSSES-NOT-UPDATED', 'income_tax.losses.finding.not_updated',
          { loss_year: String(lossYear), through, target: updatedTo, reason }, true);
      }
    } else {
      const l = reading.losses;
      const byOrigin = l.byOrigin?.map((o) => ({
        loss_year: o.lossYear, last_year: o.lossYear + LOSS_LIFE_YEARS === year, source_document: o.sourceDocument, captured: o.value,
        updated_through: o.updatedThrough, factor: o.factor, factor_applied: o.factorApplied, updated: o.updated, applied: null, left: null,
      }));
      losses = {
        source_fiscal_year: l.sourceFiscalYear, source_document: l.sourceDocument, captured: l.value,
        updated_through: l.updatedThrough, updated_to: l.updatedTo, factor: l.factor, factor_applied: l.factorApplied, updated: l.updated,
        ...(byOrigin ? { by_origin: byOrigin } : {}),
      };
    }
    if (reading.kind === 'losses' || reading.kind === 'not_updated') {
      // ISR-ANNUAL-LOSSES-LAST-YEAR, -LAPSED and -DIFFER: warnings, also beside the block of a missing INPC.
      for (const f of reading.findings) findings.push({ code: `ISR-ANNUAL-LOSSES-${f.code}`, blocking: false, text: f.text });
    }

    let rate;
    try {
      rate = await corporateIncomeTaxRateAt(yearEnd, client);
    } catch (e) {
      throw e instanceof LegalParameterUnavailableError ? notInForce(e) : e;
    }

    const figures = annualIncomeTaxFigures({ bookIncome, bookExpenses, items, pendingLosses: losses?.updated ?? 0 });

    // Art. 78-A (DOF 13-11-2026), from fiscal year 2027.
    let controlBlocked = false;
    const threshold = await annualIncomeThresholdAt(yearEnd, client);
    if (threshold !== null && figures.accumulableIncome.greaterThan(threshold)) {
      const exclusion = await readDeductionControlExclusion({ tenantId, entityId }, client);
      controlBlocked = exclusion === 'none';
      if (controlBlocked) {
        note('ISR-ANNUAL-DEDUCTION-CONTROL-NOT-APPLIED', 'annual.income_tax.workpaper.finding.deduction_control_not_applied', { threshold }, true);
      } else {
        note('ISR-ANNUAL-DEDUCTION-CONTROL-EXCLUDED', 'annual.income_tax.workpaper.finding.deduction_control_excluded', { exclusion });
      }
    }

    const money = (d: Decimal): string => d.toFixed(2);
    const profitKnown = !controlBlocked;
    const resultKnown = profitKnown && !lossesBlocked;
    if (resultKnown && losses?.by_origin) losses.by_origin = takeOldestFirst(losses.by_origin, figures.lossesApplied);
    return {
      year,
      book: { income: money(bookIncome), expenses: money(bookExpenses), result: money(bookIncome.minus(bookExpenses)) },
      items,
      not_captured: notCaptured,
      exempt_pay: exemptPay && {
        non_deductible: exemptPay.non_deductible, factor: exemptPay.factor,
        quotient: exemptPay.quotient, previous_quotient: exemptPay.previous_quotient,
      },
      losses,
      accumulable_income: money(figures.accumulableIncome),
      authorized_deductions: money(figures.authorizedDeductions),
      ptu_paid: money(figures.ptuPaid),
      fiscal_profit: profitKnown ? money(figures.fiscalProfit) : null,
      fiscal_loss: profitKnown ? money(figures.fiscalLoss) : null,
      losses_applied: resultKnown ? money(figures.lossesApplied) : null,
      tax_result: resultKnown ? money(figures.taxResult) : null,
      rate: { key: CORPORATE_INCOME_TAX_RATE_KEY, value: rate.value, effective_from: rate.effectiveFrom, source_url: rate.sourceUrl },
      current_tax: resultKnown ? money(currentIncomeTax(figures.taxResult, rate.value)) : null,
      ptu_base: money(figures.ptuBase),
      findings,
    };
  });
}
