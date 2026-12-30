import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import type { TranslationKey } from '../../i18n/index.js';
import { JournalEntryType } from '../../types/index.js';
import { AccountingError, NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { YEAR_END_PERIOD_NUMBER } from '../accounting/fiscal-calendar-service.js';
import { createJournalEntry } from '../accounting/posting.js';
import { keepsMexicanBooks, type EntityWithJurisdiction } from '../jurisdiction/jurisdiction.js';
import { LegalParameterUnavailableError, legalParameterAt, notInForce } from '../jurisdiction/legal-parameters.js';
import { getPolicy } from '../policy/policy-service.js';
import { queryTrialBalanceRows } from '../reporting/report-service.js';

// ============================================================
// THE PTU OF THE YEAR, PROPOSED AT CLOSE — MNE-001-298 (#111, option (b))
//
// LFT art. 120 takes as the workers' profit the taxable income under the ISR
// law, and LISR art. 9's last two paragraphs say how it differs from the ISR
// base: neither the PTU paid in the year nor the pending tax losses are
// subtracted, and the non-deductible part of exempt pay (art. 28 fr. XXX) is
// taken off. The share is the National Commission's percentage (LFT art. 117),
// read from `legal_parameters` at 31 December (the rows of migrations 353 and
// 413, MNE-001-854 and MNE-001-1050); without a row in force this refuses with
// LEGAL_PARAMETER_NOT_IN_FORCE. That art. 9 is in force from 2014: an earlier
// year is computed the same and carries the finding PTU-BASE-LAW-BEFORE-2014,
// because LISR 2002 art. 16 set another base (its text is in the corpus).
//
// The three figures are the accountant's, each with its source, until the
// annual ISR working paper exists (MNE-001-850) and they are read from it
// with the same arithmetic. `ptuBase` takes no PTU paid and no losses, so the
// wrong bases cannot be computed here.
//
// The result is a DRAFT in period 13 against the PTU's expense and provision
// roles (below): the PTU less what the year already credited to the
// provision; a negative one reverses the excess. Nothing posts.
// What the year credited is read net of reversals (MNE-001-849): the posted
// credits to the provision role, leaving out every reversed entry and every
// reversal, so a monthly accrual undone by reversal does not count. A monthly
// accrual still unposted is not in the ledger either, so the close refuses
// while one of the year is open: posting it after the true-up would charge
// its twelfth twice. The figures,
// their source, the rate row and the provisioned amount travel as
// `calculation_metadata` in the `tags` of the draft's lines, because
// `journal_entries` has no metadata column and option (b) adds no migration.
// One live entry per entity and year: the same figures again find it, other
// figures are refused until it is voided or reversed.
//
// THE CAP OF LFT ART. 127 FR. VIII (MNE-001-889, #1419). Each worker's share
// is capped at three months of salary or the average received in the last
// three years, whichever favours the worker: a cap per worker, so only the
// distribution computes it, and this file never does. The close takes the
// capped total as a CAPTURED figure with its source (`cap`): the distributed
// total of `ptu allocate` (MNE-001-943) or of the firm's own sheet. It can
// only lower the PTU, so one above the gross is refused. The draft then books
// the capped figure less what the year provisioned, keeps the gross `ptu`
// beside `cap` in `calculation_metadata`, and says it in its description.
// Without `cap` the draft is the gross one, as it was, with the finding
// PTU-CAP-NOT-APPLIED; under the panel key `ptu_provision_cap` =
// `capped_amount_required` it is refused instead. NIF D-3 provisions the PTU
// caused in the year, as the corpus's manual of D-3 summarises it; that
// manual also quotes art. 127, with its source.
// ============================================================

export const PTU_SOURCE_TYPE = 'ptu_provision';
export const PTU_MONTHLY_SOURCE_TYPE = 'ptu_monthly_accrual';
export const PTU_RATE_KEY = 'ptu.rate';
const ROLE_EXPENSE = 'ptu_gasto';
const ROLE_PROVISION = 'provision_ptu';
/** c_RegimenFiscal 601, the general regime of legal entities, whose art. 9 this is. */
const GENERAL_REGIME = '601';
/** The first year of the LISR whose art. 9 gives this base (DOF 11-12-2013). */
const BASE_LAW_FIRST_YEAR = 2014;

/** The panel key that decides whether the close may draft the gross PTU. Its values are persisted: never rename them. */
export const PTU_PROVISION_CAP_POLICY = 'ptu_provision_cap';
export const PTU_PROVISION_CAPS = ['gross', 'capped_amount_required'] as const;
export type PtuProvisionCap = (typeof PTU_PROVISION_CAPS)[number];

/** The PTU of the year after the per-worker caps of LFT art. 127 fr. VIII, to the cent, and where it was read. */
export interface PtuCap {
  amount: string;
  source: string;
}

/** The three figures of LISR art. 9, as four-decimal strings, and where they were read. */
export interface PtuFigures {
  accumulableIncome: string;
  authorizedDeductions: string;
  nonDeductibleExemptPay: string;
  source: string;
}

/** Taxable income for PTU: never less the PTU paid or the losses (LISR art. 9). */
export function ptuBase(f: PtuFigures): Decimal {
  return new Decimal(f.accumulableIncome).minus(f.authorizedDeductions).minus(f.nonDeductibleExemptPay);
}

/** The share at `rate`, to the cent half up; a loss of the year owes none. */
export function ptuForYear(base: Decimal.Value, rate: Decimal.Value): Decimal {
  const b = new Decimal(base);
  return b.isNegative() ? new Decimal(0) : b.times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** What the close books: the PTU less what the year already provisioned. */
export function ptuAdjustment(ptu: Decimal.Value, provisioned: Decimal.Value): Decimal {
  return new Decimal(ptu).minus(provisioned).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * What the close provisions: the capped figure when one was captured, else the
 * gross PTU. The caps only lower it, so a capped figure above the gross is
 * refused by key.
 */
export function ptuToProvision(gross: Decimal.Value, cap?: PtuCap): Decimal {
  const g = new Decimal(gross);
  if (!cap) return g;
  const capped = new Decimal(cap.amount);
  if (capped.gt(g)) throw refuse('error.VALIDATION_ERROR.ptu.cap_above_gross', { capped: capped.toFixed(2), gross: g.toFixed(2) });
  return capped;
}

/** Reads `ptu_provision_cap` for the entity. Closed on any value it does not know. */
export async function readPtuProvisionCap(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<PtuProvisionCap> {
  const { value } = await getPolicy(ctx, PTU_PROVISION_CAP_POLICY, client);
  const known = PTU_PROVISION_CAPS.find((v) => v === value);
  if (!known) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN', params: { policy: PTU_PROVISION_CAP_POLICY, value, known: PTU_PROVISION_CAPS.join(' | ') },
    });
  }
  return known;
}

export interface PtuCalculation {
  year: number;
  figures: { accumulable_income: string; authorized_deductions: string; non_deductible_exempt_pay: string; source: string };
  base: string;
  rate: { key: string; value: string; effective_from: string; source_url: string };
  /** The gross PTU, before the caps. */
  ptu: string;
  provisioned: string;
  /** What the draft books: the provisioned figure (gross or capped) less `provisioned`. */
  adjustment: string;
  provision_cap: 'gross' | 'capped';
  /** Only when capped: the figure after LFT art. 127 fr. VIII and its source. Drafts before MNE-001-889 lack it. */
  cap?: PtuCap;
}

export interface PtuProposal {
  outcome: 'proposed' | 'exists' | 'nothing_to_propose' | 'dry_run';
  calculation: PtuCalculation;
  entry: { id: string; number: string; status: string } | null;
  findings: Array<{ code: string; text: KeyedText }>;
}

function refuse(key: TranslationKey, params?: Record<string, string | number>): ValidationError {
  return new ValidationError({ key, params });
}

/**
 * CONTRACT (MNE-001-995): both PTU proposals refuse an entity that keeps no
 * Mexican books, before its period and its roles. The PTU is a duty of the
 * Mexican Federal Labour Law (LFT arts. 1 and 117), and a missing role would
 * send such an entity to map Mexican accounts.
 */
function assertMexicanBooks(entity: EntityWithJurisdiction): void {
  if (keepsMexicanBooks(entity.incorporation_country, entity.accounting_standard)) return;
  throw refuse('error.VALIDATION_ERROR.ptu.not_mexican_books', { country: String(entity.incorporation_country).trim().toUpperCase() });
}

/** The accounts of the two roles both PTU entries book against, or the refusal that names the one missing. */
async function ptuRoles(client: pg.PoolClient, { tenantId, entityId }: EntityScope): Promise<{ expenseId: string; provisionId: string }> {
  const { rows } = await client.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles
      WHERE entity_id = $1 AND tenant_id = $2 AND role = ANY($3) AND qualifier IS NULL`,
    [entityId, tenantId, [ROLE_EXPENSE, ROLE_PROVISION]]
  );
  const roles = new Map(rows.map((r) => [r.role, r.account_id]));
  const missing = [ROLE_EXPENSE, ROLE_PROVISION].filter((r) => !roles.has(r));
  if (missing.length > 0) throw refuse('error.VALIDATION_ERROR.ptu.roles_missing', { roles: missing.join(', ') });
  return { expenseId: roles.get(ROLE_EXPENSE) as string, provisionId: roles.get(ROLE_PROVISION) as string };
}

const sameFigures = (a: PtuCalculation, b: PtuCalculation['figures'], cap: PtuCap | undefined): boolean =>
  a.figures.accumulable_income === b.accumulable_income &&
  a.figures.authorized_deductions === b.authorized_deductions &&
  a.figures.non_deductible_exempt_pay === b.non_deductible_exempt_pay &&
  a.cap?.amount === cap?.amount;

/**
 * Proposes the year's PTU as a draft. Reads, all bounded by the entity: a
 * lock per entity and year, the entity with its period 13, the two roles, the
 * live entry of the year, then (only when none exists) the open monthly
 * accruals, the rate and the year's trial balance through report-service.
 * None per row.
 */
export async function proposePtuAtClose(
  scope: EntityScope,
  input: { year: number; figures: PtuFigures; userId: string; dryRun?: boolean; cap?: PtuCap }
): Promise<PtuProposal> {
  const { tenantId, entityId } = scope;
  const { year, figures } = input;
  // To the cent, as the PTU is: the same figure always compares the same.
  const cap = input.cap && { amount: new Decimal(input.cap.amount).toFixed(2), source: input.cap.source };
  const yearEnd = `${year}-12-31`;
  const captured: PtuCalculation['figures'] = {
    accumulable_income: figures.accumulableIncome,
    authorized_deductions: figures.authorizedDeductions,
    non_deductible_exempt_pay: figures.nonDeductibleExemptPay,
    source: figures.source,
  };

  return withTransaction(async (client: pg.PoolClient) => {
    // Two runs of the same year wait for each other instead of both drafting.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${PTU_SOURCE_TYPE}:${entityId}:${year}`]);
    const { rows: [entity] } = await client.query<EntityWithJurisdiction & { tax_regime: string | null; period_id: string | null; earlier: boolean }>(
      `SELECT le.tax_regime, le.incorporation_country, le.accounting_standard,
              (SELECT fp.id FROM fiscal_periods fp
                WHERE fp.entity_id = le.id AND fp.period_number = $3 AND fp.end_date = $4::date
                  AND fp.status NOT IN ('hard_close', 'locked')) AS period_id,
              EXISTS (SELECT 1 FROM fiscal_periods fp WHERE fp.entity_id = le.id AND fp.end_date < $5::date) AS earlier
         FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2`,
      [entityId, tenantId, YEAR_END_PERIOD_NUMBER, yearEnd, `${year}-01-01`]
    );
    if (!entity) throw new NotFoundError('Legal entity', entityId);
    assertMexicanBooks(entity);
    if (entity.tax_regime !== null && entity.tax_regime !== GENERAL_REGIME) throw refuse('error.VALIDATION_ERROR.ptu.regime', { regime: entity.tax_regime });
    if (!entity.period_id) throw refuse('error.VALIDATION_ERROR.ptu.no_adjustment_period', { year });
    const periodId = entity.period_id;
    const findings: PtuProposal['findings'] = [];
    if (entity.tax_regime === null) findings.push({ code: 'PTU-REGIME-UNDECLARED', text: { key: 'ptu.finding.regime_undeclared' } });
    if (year < BASE_LAW_FIRST_YEAR) findings.push({ code: 'PTU-BASE-LAW-BEFORE-2014', text: { key: 'ptu.finding.base_law_before_2014', params: { year: String(year) } } });
    if (!entity.earlier) findings.push({ code: 'PTU-FIRST-YEAR', text: { key: 'ptu.finding.first_year', params: { year } } });

    const { expenseId, provisionId } = await ptuRoles(client, scope);

    // The panel is read only when the close comes without the capped figure.
    if (!cap) {
      if ((await readPtuProvisionCap({ tenantId, entityId }, client)) === 'capped_amount_required') {
        throw refuse('error.VALIDATION_ERROR.ptu.cap_required', { year });
      }
      findings.push({ code: 'PTU-CAP-NOT-APPLIED', text: { key: 'ptu.finding.cap_not_applied' } });
    }

    const { rows: [live] } = await client.query<{ id: string; entry_number: string; status: string; metadata: PtuCalculation | null }>(
      `SELECT je.id, je.entry_number, je.status,
              (SELECT jel.tags->'calculation_metadata' FROM journal_entry_lines jel
                WHERE jel.journal_entry_id = je.id ORDER BY jel.line_number LIMIT 1) AS metadata
         FROM journal_entries je
        WHERE je.entity_id = $1 AND je.source_type = $2 AND je.source_id = $3
          AND je.status <> 'void' AND je.reversed_by_entry_id IS NULL AND NOT je.is_reversal
        ORDER BY je.created_at DESC LIMIT 1`,
      [entityId, PTU_SOURCE_TYPE, periodId]
    );
    if (live) {
      if (!live.metadata || !sameFigures(live.metadata, captured, cap)) {
        throw refuse(live.status === 'posted' ? 'error.VALIDATION_ERROR.ptu.other_figures_posted' : 'error.VALIDATION_ERROR.ptu.other_figures_draft', { entry: live.entry_number, year });
      }
      return { outcome: 'exists', calculation: live.metadata, entry: { id: live.id, number: live.entry_number, status: live.status }, findings };
    }

    const { rows: open } = await client.query<{ entry_number: string }>(
      `SELECT entry_number FROM journal_entries
        WHERE entity_id = $1 AND source_type = $2 AND status IN ('draft', 'pending_approval', 'approved')
          AND entry_date BETWEEN $3::date AND $4::date
        ORDER BY entry_date, entry_number COLLATE "C"`,
      [entityId, PTU_MONTHLY_SOURCE_TYPE, `${year}-01-01`, yearEnd]
    );
    if (open.length > 0) {
      throw refuse('error.VALIDATION_ERROR.ptu.monthly_drafts_open', { year, entries: open.map((r) => r.entry_number).join(', ') });
    }

    let rate;
    try {
      rate = await legalParameterAt('MX', PTU_RATE_KEY, yearEnd, client);
    } catch (e) {
      if (e instanceof LegalParameterUnavailableError) throw notInForce(e);
      throw e;
    }

    const balance = await queryTrialBalanceRows(
      entityId, { sinceDate: `${year}-01-01`, untilDate: yearEnd, excludeClosingEntries: true, excludeReversedPairs: true }, client);
    const provisioned = new Decimal(balance.find((b) => b.account_id === provisionId)?.credit_total ?? 0);
    const base = ptuBase(figures);
    const ptu = ptuForYear(base, rate.value);
    const adjustment = ptuAdjustment(ptuToProvision(ptu, cap), provisioned);
    const calculation: PtuCalculation = {
      year, figures: captured, base: base.toFixed(4),
      rate: { key: PTU_RATE_KEY, value: rate.value, effective_from: rate.effectiveFrom, source_url: rate.sourceUrl },
      ptu: ptu.toFixed(2), provisioned: provisioned.toFixed(4), adjustment: adjustment.toFixed(2),
      ...(cap ? { provision_cap: 'capped' as const, cap } : { provision_cap: 'gross' as const }),
    };
    if (adjustment.isZero()) return { outcome: 'nothing_to_propose', calculation, entry: null, findings };
    if (input.dryRun) return { outcome: 'dry_run', calculation, entry: null, findings };

    const amount = adjustment.abs().toFixed(4);
    const [debitId, creditId] = adjustment.isPositive() ? [expenseId, provisionId] : [provisionId, expenseId];
    const tags = { calculation_metadata: calculation };
    const je = await createJournalEntry(
      entityId, yearEnd, JournalEntryType.ADJUSTING,
      `PTU of ${year}${cap ? ', capped by LFT art. 127 fr. VIII' : ''} (LFT art. 120, LISR art. 9)`,
      [
        { account_id: debitId, debit_amount: amount, credit_amount: null, description: `PTU ${year}`, tags },
        { account_id: creditId, debit_amount: null, credit_amount: amount, description: `PTU ${year}`, tags },
      ],
      input.userId,
      { sourceType: PTU_SOURCE_TYPE, sourceId: periodId, fiscalPeriodId: periodId, reference: `PTU ${year}`, client }
    );
    return { outcome: 'proposed', calculation, entry: { id: je.id, number: je.entry_number, status: je.status }, findings };
  });
}

// ============================================================
// THE MONTHLY PTU — MNE-001-849 (#111, point 5 of the plan)
//
// With the panel key of the monthly PTU (PTU_MONTHLY_POLICY) turned on, the
// firm provisions the PTU month by month over ITS estimate of the year's
// PTU: the key's own text says the firm owns the estimate, so this takes it
// as typed and never makes one. `ptu accrue` drafts 1/12 of it, to the cent
// half up, dated the last day of the month in the month's regular period,
// against the same roles as the close (DR the expense role, CR the provision
// role). One live entry per entity and month: the same estimate again finds
// it, another is refused until it is voided or reversed. Nothing posts. The close then books the year's PTU less
// what the posted months provisioned, net of reversals: the cents the twelfths
// round away and any change of estimate land there, and a negative true-up
// reverses the excess. With the key at `no` (its default) this refuses and
// names the key: the twelfth of an estimate the firm did not choose to make
// is the guess that looks like a measurement.
// ============================================================

export const PTU_MONTHLY_POLICY = 'provision_ptu_mensual';
export const PTU_MONTHLY_ANSWERS = ['no', 'si'] as const;
export type PtuMonthlyAnswer = (typeof PTU_MONTHLY_ANSWERS)[number];

/** The twelfth of the year's estimated PTU, to the cent half up. */
export function ptuMonthlyAccrual(estimate: Decimal.Value): Decimal {
  return new Decimal(estimate).dividedBy(12).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** Reads the monthly PTU key (PTU_MONTHLY_POLICY) for the entity. Closed on any value it does not know. */
export async function readPtuMonthly(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<PtuMonthlyAnswer> {
  const { value } = await getPolicy(ctx, PTU_MONTHLY_POLICY, client);
  const known = PTU_MONTHLY_ANSWERS.find((v) => v === value);
  if (!known) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN', params: { policy: PTU_MONTHLY_POLICY, value, known: PTU_MONTHLY_ANSWERS.join(' | ') },
    });
  }
  return known;
}

export interface PtuMonthlyCalculation {
  /** YYYY-MM. */
  period: string;
  estimated_ptu: string;
  fraction: '1/12';
  monthly: string;
  policy: { key: typeof PTU_MONTHLY_POLICY; value: 'si' };
}

export interface PtuMonthlyProposal {
  outcome: 'proposed' | 'exists' | 'nothing_to_propose' | 'dry_run';
  calculation: PtuMonthlyCalculation;
  entry: { id: string; number: string; status: string } | null;
  findings: Array<{ code: string; text: KeyedText }>;
}

/**
 * Drafts the month's twelfth of the estimated PTU. Reads, all bounded by the
 * entity: a lock per entity and month, the entity with the month's period, the
 * panel key (after the books: an entity that keeps none under Mexican law
 * cannot answer it), the two roles and the live entry of the month. None per row.
 */
export async function accruePtuMonth(
  scope: EntityScope,
  input: { year: number; month: number; estimatedPtu: string; userId: string; dryRun?: boolean }
): Promise<PtuMonthlyProposal> {
  const { tenantId, entityId } = scope;
  const mm = String(input.month).padStart(2, '0');
  const period = `${input.year}-${mm}`;
  // The month is found by its last day: a company's first period may start after the 1st (MNE-001-348).
  const last = `${period}-${String(new Date(Date.UTC(input.year, input.month, 0)).getUTCDate()).padStart(2, '0')}`;
  const estimate = new Decimal(input.estimatedPtu);

  return withTransaction(async (client: pg.PoolClient) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${PTU_MONTHLY_SOURCE_TYPE}:${entityId}:${period}`]);
    const { rows: [entity] } = await client.query<EntityWithJurisdiction & { tax_regime: string | null; period_id: string | null }>(
      `SELECT le.tax_regime, le.incorporation_country, le.accounting_standard,
              (SELECT fp.id FROM fiscal_periods fp
                WHERE fp.entity_id = le.id AND fp.period_type = 'regular'
                  AND $3::date BETWEEN fp.start_date AND fp.end_date
                  AND fp.status NOT IN ('hard_close', 'locked')
                ORDER BY fp.start_date LIMIT 1) AS period_id
         FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2`,
      [entityId, tenantId, last]
    );
    if (!entity) throw new NotFoundError('Legal entity', entityId);
    assertMexicanBooks(entity);
    if ((await readPtuMonthly({ tenantId, entityId }, client)) !== 'si') throw refuse('error.VALIDATION_ERROR.ptu.monthly_off', { period });
    if (entity.tax_regime !== null && entity.tax_regime !== GENERAL_REGIME) throw refuse('error.VALIDATION_ERROR.ptu.regime', { regime: entity.tax_regime });
    if (!entity.period_id) throw refuse('error.VALIDATION_ERROR.ptu.no_month_period', { period });
    const periodId = entity.period_id;
    const findings: PtuMonthlyProposal['findings'] = [];
    if (entity.tax_regime === null) findings.push({ code: 'PTU-REGIME-UNDECLARED', text: { key: 'ptu.finding.regime_undeclared' } });

    const { expenseId, provisionId } = await ptuRoles(client, scope);

    const { rows: [live] } = await client.query<{ id: string; entry_number: string; status: string; metadata: PtuMonthlyCalculation | null }>(
      `SELECT je.id, je.entry_number, je.status,
              (SELECT jel.tags->'calculation_metadata' FROM journal_entry_lines jel
                WHERE jel.journal_entry_id = je.id ORDER BY jel.line_number LIMIT 1) AS metadata
         FROM journal_entries je
        WHERE je.entity_id = $1 AND je.source_type = $2 AND je.source_id = $3
          AND je.status <> 'void' AND je.reversed_by_entry_id IS NULL AND NOT je.is_reversal
        ORDER BY je.created_at DESC LIMIT 1`,
      [entityId, PTU_MONTHLY_SOURCE_TYPE, periodId]
    );
    if (live) {
      if (!live.metadata || !estimate.equals(live.metadata.estimated_ptu)) {
        throw refuse(live.status === 'posted' ? 'error.VALIDATION_ERROR.ptu.other_estimate_posted' : 'error.VALIDATION_ERROR.ptu.other_estimate_draft', { entry: live.entry_number, period });
      }
      return { outcome: 'exists', calculation: live.metadata, entry: { id: live.id, number: live.entry_number, status: live.status }, findings };
    }

    const monthly = ptuMonthlyAccrual(estimate);
    const calculation: PtuMonthlyCalculation = {
      period, estimated_ptu: estimate.toFixed(2), fraction: '1/12', monthly: monthly.toFixed(2),
      policy: { key: PTU_MONTHLY_POLICY, value: 'si' },
    };
    if (monthly.isZero()) return { outcome: 'nothing_to_propose', calculation, entry: null, findings };
    if (input.dryRun) return { outcome: 'dry_run', calculation, entry: null, findings };

    const amount = monthly.toFixed(4);
    const tags = { calculation_metadata: calculation };
    const je = await createJournalEntry(
      entityId, last, JournalEntryType.ADJUSTING,
      `PTU accrual ${period}: 1/12 of the estimated PTU of ${input.year} (provision_ptu_mensual)`,
      [
        { account_id: expenseId, debit_amount: amount, credit_amount: null, description: `PTU ${period}`, tags },
        { account_id: provisionId, debit_amount: null, credit_amount: amount, description: `PTU ${period}`, tags },
      ],
      input.userId,
      { sourceType: PTU_MONTHLY_SOURCE_TYPE, sourceId: periodId, fiscalPeriodId: periodId, reference: `PTU ${period}`, client }
    );
    return { outcome: 'proposed', calculation, entry: { id: je.id, number: je.entry_number, status: je.status }, findings };
  });
}
