import Decimal from 'decimal.js';
import type pg from 'pg';
import { entityScope, type EntityScope } from '../../database/scope.js';
import { calendarDateIn } from '../../utils/calendar-date.js';
import { AppError, NotFoundError, ValidationError, type KeyedText } from '../../utils/errors.js';
import { keepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { rfcPersonType } from '../entity/fiscal-identity.js';
import { getPolicy } from '../policy/policy-service.js';
import { zoneFor } from '../policy/today.js';
import { trialBalancesOfMonth } from '../sat/anexo24/artefactos.js';
import { APPLIED_ON, UNDONE_ON } from '../sat/diot/hechos.js';
import { bloquean, construirDiot, rangoDelMes } from '../sat/diot/index.js';
import {
  filedChainOf,
  filedReturnInForce,
  INFORMATIVE_OBLIGATIONS,
  type FiledChain,
  type FiledReturn,
  type FiledReturnObligation,
} from './filed-returns.js';
import { filingDueDate, rmfOf, type FilingDueDate } from './filing-due-dates.js';
import { generateFilingWorkpaper, inReadOnlySnapshot, type FilingForm, type FormSection } from './filing-workpaper.js';
import { roundToWhole } from './iva-workpaper.js';
import { withheldInRange } from './provisional-income-tax.js';
import { readWithheldVatCreditMonth, type WithheldVatRemittance } from './withheld-vat-credit.js';
import { withheldVatToRemitOfMonth } from './withheld-vat-to-remit.js';

// ============================================================
// THE MONTHLY RETURNS OF A MONTH, AND WHETHER EACH WAS FILED WELL (#1321)
//
// The owner's condition on #1704, 22 December 2026: every obligation is
// reported, and what was sent wrong is detected. One row per monthly return to
// the SAT, for one Mexican entity and one month, with five answers:
//
//   · DOES IT APPLY, AND WHY. From the books and what the entity declares: its
//     tax regime, its accounts by role, the IEPS key of the panel, its payments
//     to vendors. CFF art. 31 asks for a monthly return when there is an amount
//     to pay, a balance in favour, or nothing to pay only because of credits,
//     offsets or incentives, so a month with nothing in the books asks for none. What the system cannot know
//     is `unknown`, with its reason, and never counts as a failure: a month with
//     no posted entry, for one, says nothing.
//   · WHEN IT IS DUE: filing-due-dates.ts, with the article.
//   · WHAT SATISFIES IT: the return in force of the record (filed-returns.ts).
//   · HOW IT WAS FILED: late, not paid, paid short or late. An amendment is filed
//     late by nature, so the month's first return says whether it was in time.
//   · WHETHER IT SAYS WHAT THE BOOKS SAY. No figure is computed here: the IVA and
//     the ISR are the filing workpaper's, the ISR withheld is the ledger's by
//     role through the ISR paper's own reader, the IVA withheld to vendors is
//     the IVA paper's reading of the payments, and the DIOT is checked by the
//     function of `diot check`. The trial balance is compared by the day its file
//     was generated or sealed; the day of the filing itself says nothing, because
//     the record holds a day and no hour. No paper computes the IEPS: said so.
//
// WHAT IS WITHHELD TO A VENDOR IS OWED FROM THE MONTH IT IS PAID (LIVA art.
// 1-A), AND THE LEDGER CREDITS IT WITH THE BILL. The IVA is read from the
// payments (`withheld-vat-to-remit.ts`, MNE-001-910), so it is always compared,
// and a month filed with the figure of its entries is named. The ISR still
// comes from the accounts: when a bill with ISR withheld was not paid in the
// month of its entry, they are not what the return declares, so its total is
// not compared, and a month whose only withholdings are of unpaid bills is not
// known, instead of missing.
//
// A RETURN IS FILED IN WHOLE UNITS (CFF art. 20). A difference under one,
// or under one for each withholding account added into one figure, is rounding.
//
// IT ONLY READS, in one snapshot that allows no write, and it asks the SAT
// nothing: what a person did not record is, for this list, not filed.
// ============================================================

/** Catalogue §2.8. `due`: its last day passed and no return is recorded. `waived`: it does not apply to this month. */
export const OBLIGATION_STATES = ['pending', 'due', 'filed', 'waived'] as const;
export type ObligationState = (typeof OBLIGATION_STATES)[number];
export type Applies = 'yes' | 'no' | 'unknown';

export type ObligationFindingCode =
  | 'not_filed' | 'filed_late' | 'not_paid' | 'paid_short' | 'paid_late' | 'amount_differs' | 'withheld_vat_differs'
  | 'diot_check_blocks' | 'file_changed_after_filing' | 'file_sealed_after_filing'
  | 'not_filed_applies_unknown' | 'due_day_unknown' | 'extension_used' | 'amount_not_compared' | 'amount_not_known' | 'no_file_generated';

export interface ObligationFinding {
  code: ObligationFindingCode;
  /** True when something is missing past its day or does not match: what `--check` fails on. */
  fails: boolean;
  message: KeyedText;
}

export interface MonthlyObligation {
  obligation: FiledReturnObligation;
  applies: Applies;
  why: KeyedText;
  due: FilingDueDate;
  status: ObligationState;
  /** The return in force; null when none is recorded. */
  filed: FiledReturn | null;
  /** The chain of the month: when it was first filed and what all its returns paid. */
  chain: FiledChain | null;
  /** Amount payable positive, balance in favour negative. Null when the return states no amount or none is recorded. */
  declared: string | null;
  /** The same figure by the books, in whole units; null when it cannot be told. */
  books: string | null;
  difference: string | null;
  findings: ObligationFinding[];
}

export interface MonthlyObligations {
  period: string;
  /** The entity's day the list was made on. */
  today: string;
  obligations: MonthlyObligation[];
}

export interface MonthlyObligationsOptions {
  /** YYYY-MM */
  period: string;
  /** YYYY-MM-DD in the entity's zone. */
  today: string;
  /** The PTU paid in the year, which the ISR paper asks for from May (LISR art. 14 fr. II). */
  ptuPaidInYear?: string;
}

/** What the books say of one obligation. */
interface BooksView {
  applies: Applies;
  why: KeyedText;
  /** Whole units, and the same in cents, with how many roundings they add up. */
  figure?: { whole: Decimal; cents: Decimal; parts: number };
  /** The IVA inside a remittance of withholdings: what the payments of the month withheld to vendors (MNE-001-910). */
  withheldVat?: { whole: Decimal; cents: Decimal };
  /** Why `figure` is missing. */
  notCompared?: KeyedText;
}

interface Entity { taxId: string | null; regime: string | null; isIndividual: boolean }

interface Reading {
  client: pg.PoolClient;
  scope: EntityScope;
  entity: Entity;
  period: string;
  year: number;
  month: number;
  /** First and last day of the month. */
  from: string;
  through: string;
  /** False when the month has no posted entry: then an account at zero proves nothing. */
  booked: boolean;
  options: MonthlyObligationsOptions;
}

const GENERAL_REGIME = '601';
const RESICO = '626';
/** Who stayed in the RIF keeps its own terms for the IVA and the DIOT (RMF 2026, rule 4.5.1). */
const RIF = '621';
/** Who sells through platforms may have in force the option of taking the platform's withholding as its final IVA (LIVA arts. 18-L and 18-M). */
const PLATFORMS = '625';
/**
 * Individuals relieved of the DIOT and of the electronic accounting up to an income of the year before (RMF 2026,
 * rule 2.8.1.17): LISR, Title IV, Chapter II, Sections I (612) and III (625), and Chapter III (606).
 */
const RELIEVED_BY_INCOME = ['612', PLATFORMS, '606'];
const says = (key: KeyedText['key'], params: KeyedText['params'] = {}): KeyedText => ({ key, params });

/** A sentence that ends in why a builder refused, in the reader's language when the refusal has a key. */
const refusal = (key: KeyedText['key'], params: NonNullable<KeyedText['params']>, error: AppError): KeyedText =>
  error.messageKey
    ? { key, params, lists: { reason: { join: '', items: [error.messageKey] } } }
    : { key, params: { ...params, reason: error.message } };

function monthBefore(period: string): string {
  const at = Number(period.slice(0, 4)) * 12 + Number(period.slice(5)) - 2;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, '0')}`;
}

async function accountsOfRoles(r: Reading, roles: readonly string[]): Promise<string[]> {
  const { rows } = await r.client.query<{ account_id: string }>(
    `SELECT DISTINCT account_id FROM account_roles WHERE tenant_id = $1 AND entity_id = $2 AND role = ANY($3::text[])`,
    [r.scope.tenantId, r.scope.entityId, [...roles]]
  );
  return rows.map((x) => x.account_id);
}

/** One form of the workpaper, or why there is none. A refusal of the paper is an answer here, not a failure. */
async function paperOf(
  r: Reading, form: FilingForm, extra: { withheldVatRemittances?: WithheldVatRemittance[] } = {}
): Promise<{ section: FormSection; refused?: undefined } | { section?: FormSection; refused: KeyedText }> {
  try {
    const paper = await generateFilingWorkpaper({
      tenantId: r.scope.tenantId, entityId: r.scope.entityId, year: r.year, month: r.month, forms: [form],
      ptuPaidInYear: r.options.ptuPaidInYear, client: r.client, ...extra,
    });
    const section = paper.sections[0];
    if (section.blockedBy.length === 0) return { section };
    return { section, refused: says('obligation.books.paper_blocked', { form, period: r.period, codes: section.blockedBy.join(', ') }) };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { refused: refusal('obligation.books.paper_refused', { form, period: r.period }, error) };
  }
}

const figureOf = (s: FormSection): NonNullable<BooksView['figure']> =>
  ({ whole: new Decimal(s.resultWhole!), cents: new Decimal(s.resultCents!), parts: 1 });

/**
 * The IVA withheld in the month before is credited in this return once it was
 * remitted (LIVA art. 5o. fr. IV). The record says so when that remittance is
 * there and paid in full; otherwise the paper leaves it out and names it.
 */
async function recordedRemittance(r: Reading): Promise<WithheldVatRemittance[] | undefined> {
  const answer = await readWithheldVatCreditMonth(r.scope, r.client);
  if (answer.value !== 'after_remittance') return undefined;
  const period = monthBefore(r.period);
  const filed = await filedReturnInForce(r.scope, 'withholdings', period, r.client);
  if (!filed || !new Decimal(filed.withheldVatPayable ?? 0).greaterThan(0)) return undefined;
  const chain = await filedChainOf(r.scope, 'withholdings', period, r.client);
  if (new Decimal(chain!.amountPaid).lessThan(filed.amountPayable)) return undefined;
  return [{ period, acknowledgement: filed.acknowledgementNumber }];
}

async function ivaByTheBooks(r: Reading): Promise<BooksView> {
  const paper = await paperOf(r, 'iva', { withheldVatRemittances: await recordedRemittance(r) });
  const otherTerm = r.entity.regime === '606' ? says('obligation.why.iva_quarterly_option')
    : r.entity.regime === PLATFORMS ? says('obligation.why.iva_platforms_option')
    : r.entity.regime === RIF ? says('obligation.why.rif_own_terms') : null;
  const moved = paper.section?.lines.some((l) => !new Decimal(l.cents).isZero()) ?? false;
  if (paper.refused) {
    const why = otherTerm ?? (moved ? says('obligation.why.iva') : r.booked ? paper.refused : says('obligation.why.month_not_booked'));
    return { applies: moved && !otherTerm ? 'yes' : 'unknown', why, notCompared: paper.refused };
  }
  if (!moved && !r.booked) return { applies: 'unknown', why: says('obligation.why.month_not_booked'), figure: figureOf(paper.section) };
  // CFF art. 31 asks for no return without tax or credit, but the compliance opinion checks that it was filed (RMF 2.1.36): never a plain «no».
  if (!moved) return { applies: 'unknown', why: says('obligation.why.iva_nothing'), figure: figureOf(paper.section) };
  return { applies: otherTerm ? 'unknown' : 'yes', why: otherTerm ?? says('obligation.why.iva'), figure: figureOf(paper.section) };
}

/** The article of the monthly payment of each regime this list knows; the others are said to be unknown. */
function incomeTaxArticle(e: Entity): string | undefined {
  if (e.regime === GENERAL_REGIME) return 'LISR art. 14';
  if (e.regime === '612') return 'LISR art. 106';
  if (e.regime === RESICO) return e.isIndividual ? 'LISR art. 113-E' : 'LISR art. 211';
  return undefined;
}

async function isrByTheBooks(r: Reading): Promise<BooksView> {
  const { regime } = r.entity;
  const article = incomeTaxArticle(r.entity);
  if (regime === null) {
    return { applies: 'unknown', why: says('obligation.why.regime_missing'), notCompared: says('obligation.why.regime_missing') };
  }
  if (!article) {
    const why = regime === '606' ? says('obligation.why.isr_quarterly_option') : says('obligation.why.isr_regime_unknown', { regime });
    return { applies: 'unknown', why, notCompared: says('obligation.books.isr_only_general', { regime }) };
  }
  const why = says('obligation.why.isr', { regime, article });
  if (regime !== GENERAL_REGIME) return { applies: 'yes', why, notCompared: says('obligation.books.isr_only_general', { regime }) };
  const paper = await paperOf(r, 'isr');
  if (paper.refused) {
    const noCoefficient = String(paper.refused.params?.codes ?? '').includes('ISR-WP-NO-COEFFICIENT');
    return noCoefficient
      ? { applies: 'unknown', why: says('obligation.why.isr_no_coefficient'), notCompared: paper.refused }
      : { applies: 'yes', why, notCompared: paper.refused };
  }
  const figure = figureOf(paper.section);
  return figure.whole.isZero() ? { applies: 'unknown', why: says('obligation.why.isr_nothing'), figure } : { applies: 'yes', why, figure };
}

const WITHHELD_ISR_ROLES = ['isr_retenido_por_pagar', 'isr_nomina_por_pagar'];
const WITHHELD_VAT_ROLES = ['iva_retenido_por_pagar'];

/**
 * The bills whose withholding the ledger credited in one month and the entity
 * paid, whole or in part, in another: `unpaid`, booked in the month and not
 * paid whole by its end; `earlier`, booked before and paid in the month.
 */
async function withheldInAnotherMonth(r: Reading, accountIds: string[]): Promise<{ unpaid: number; earlier: number }> {
  const { rows } = await r.client.query<{ unpaid: number; earlier: number }>(
    `SELECT count(*) FILTER (WHERE je.entry_date >= $3::date AND paid.through < b.total_amount - 0.005)::int AS unpaid,
            count(*) FILTER (WHERE je.entry_date < $3::date AND paid.through > paid.before)::int AS earlier
       FROM bills b
       JOIN journal_entries je ON je.id = b.journal_entry_id AND je.entity_id = b.entity_id
                             AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(a.amount), 0) AS through, COALESCE(SUM(a.amount) FILTER (WHERE a.day < $3::date), 0) AS before
          FROM (SELECT pa.amount_applied + COALESCE(pa.discount_amount, 0) AS amount, ${APPLIED_ON} AS day
                  FROM payment_applications pa
                  JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = b.entity_id AND vp.status <> 'void'
                 WHERE pa.bill_id = b.id AND ${APPLIED_ON} <= $4::date
                   AND (${UNDONE_ON} IS NULL OR ${UNDONE_ON} > $4::date)) a
      ) paid
      WHERE b.entity_id = $1 AND je.entry_date <= $4::date
        AND EXISTS (SELECT 1 FROM journal_entry_lines l
                     WHERE l.journal_entry_id = je.id AND l.account_id = ANY($2::uuid[]) AND l.credit_amount > 0)`,
    [r.scope.entityId, accountIds, r.from, r.through]
  );
  return rows[0];
}

async function withholdingsByTheBooks(r: Reading): Promise<BooksView> {
  const isr = await accountsOfRoles(r, WITHHELD_ISR_ROLES);
  const vat = await accountsOfRoles(r, WITHHELD_VAT_ROLES);
  if (isr.length === 0 && vat.length === 0) {
    const why = says('obligation.why.withholdings_no_accounts', { roles: [...WITHHELD_ISR_ROLES, ...WITHHELD_VAT_ROLES].join(', ') });
    return { applies: 'unknown', why, notCompared: why };
  }
  const total = async (ids: string[]): Promise<{ whole: Decimal; cents: Decimal; parts: number }> => {
    const { accounts } = await withheldInRange(r.client, r.scope.entityId, ids, r.from, r.through, 'payable');
    return {
      whole: accounts.reduce((sum, a) => sum.plus(roundToWhole(a.amount)), new Decimal(0)),
      cents: accounts.reduce((sum, a) => sum.plus(a.amount), new Decimal(0)),
      parts: Math.max(accounts.length, 1),
    };
  };
  // MNE-001-910: the IVA is what the month's payments withheld. The ISR is still the accounts', and an account that
  // holds both (the `single` layout) is read whole: with every bill of the month paid in it, the two agree.
  const { toRemit } = await withheldVatToRemitOfMonth(r.client, r.scope, r.year, r.month);
  const withheldVat = { whole: roundToWhole(toRemit), cents: new Decimal(toRemit) };
  const apart = vat.every((id) => !isr.includes(id));
  const fromAccounts = await total(apart ? isr : [...new Set([...isr, ...vat])]);
  const figure = !apart || withheldVat.cents.isZero() ? fromAccounts : {
    whole: fromAccounts.whole.plus(withheldVat.whole), cents: fromAccounts.cents.plus(withheldVat.cents),
    parts: fromAccounts.cents.isZero() ? 1 : fromAccounts.parts + 1,
  };
  const other = await withheldInAnotherMonth(r, isr);
  if (other.unpaid + other.earlier > 0) {
    const notCompared = says('obligation.books.withheld_in_another_month', { unpaid: other.unpaid, earlier: other.earlier });
    return other.earlier > 0 || withheldVat.cents.greaterThan(0)
      ? { applies: 'yes', why: says('obligation.why.withholdings_paid_bills'), notCompared, withheldVat }
      : { applies: 'unknown', why: notCompared, notCompared, withheldVat };
  }
  if (figure.cents.greaterThan(0)) return { applies: 'yes', why: says('obligation.why.withholdings'), figure, withheldVat };
  return r.booked
    ? { applies: 'unknown', why: says('obligation.why.withholdings_nothing'), figure, withheldVat }
    : { applies: 'unknown', why: says('obligation.why.month_not_booked'), figure, withheldVat };
}

async function iepsByTheBooks(r: Reading): Promise<BooksView> {
  const policy = await getPolicy(r.scope, 'tratamiento_ieps', r.client);
  const charged = await withheldInRange(
    r.client, r.scope.entityId, await accountsOfRoles(r, ['ieps_por_pagar']), r.from, r.through, 'payable');
  const notCompared = says('obligation.books.ieps_no_paper');
  if (charged.accounts.length > 0) return { applies: 'yes', why: says('obligation.why.ieps'), notCompared };
  if (policy.value === 'acreditable') return { applies: 'unknown', why: says('obligation.why.ieps_taxpayer_no_movement'), notCompared };
  return { applies: 'no', why: says(policy.defined ? 'obligation.why.ieps_not_taxpayer' : 'obligation.why.ieps_not_answered'), notCompared };
}

/** RMF 3.13.17 and 2.8.1.17: who is relieved of the DIOT and of the electronic accounting. Null when nobody is. */
function relief(r: Reading, obligation: 'diot' | 'e_accounting', dueYear: number): Pick<BooksView, 'applies' | 'why'> | null {
  const { regime } = r.entity;
  if (regime === null || (regime !== RESICO && !RELIEVED_BY_INCOME.includes(regime))) return null;
  const rmf = rmfOf(dueYear);
  const byOption = regime === PLATFORMS && obligation === 'diot';
  if (rmf === null) {
    return { applies: 'unknown', why: byOption
      ? says('obligation.why.diot_platforms_rmf_not_read', { year: dueYear })
      : says('obligation.why.relief_rmf_not_read', { regime, year: dueYear }) };
  }
  if (regime === RESICO) return { applies: 'no', why: says('obligation.why.relief_resico', { rmf }) };
  if (byOption) return { applies: 'unknown', why: says('obligation.why.diot_platforms', { rmf }) };
  return { applies: 'unknown', why: says('obligation.why.relief_by_income', { rmf, regime }) };
}

async function diotByTheBooks(r: Reading, dueYear: number, filed: FiledReturn | null, add: (f: ObligationFinding) => void): Promise<BooksView> {
  let documents: number;
  try {
    const diot = await construirDiot({ tenantId: r.scope.tenantId, entityId: r.scope.entityId, anio: r.year, mes: r.month, client: r.client });
    const blocking = bloquean(diot.hallazgos);
    documents = diot.totales.documentos + blocking.length;
    if (filed && blocking.length > 0) {
      add({ code: 'diot_check_blocks', fails: true, message: says('obligation.finding.diot_check_blocks', {
        acknowledgement: filed.acknowledgementNumber, period: r.period, codes: [...new Set(blocking.map((h) => h.codigo))].join(', '),
      }) });
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { applies: 'unknown', why: refusal('obligation.why.diot_refused', { period: r.period }, error) };
  }
  const relieved = r.entity.regime === RIF ? { applies: 'unknown' as const, why: says('obligation.why.rif_own_terms') } : relief(r, 'diot', dueYear);
  if (relieved) return relieved;
  return documents > 0
    ? { applies: 'yes', why: says('obligation.why.diot') }
    : { applies: 'unknown', why: says(r.booked ? 'obligation.why.diot_no_payments' : 'obligation.why.month_not_booked') };
}

async function eAccountingByTheBooks(r: Reading, dueYear: number, filed: FiledReturn | null, add: (f: ObligationFinding) => void): Promise<BooksView> {
  if (filed) {
    const files = await trialBalancesOfMonth(r.scope, r.year, r.month, r.client);
    const zone = await zoneFor(r.scope, r.client);
    const params = { acknowledgement: filed.acknowledgementNumber, filed_on: filed.filedOn, period: r.period };
    const after = files.map((f) => ({ ...f, day: calendarDateIn(zone, f.generatedAt) })).filter((f) => f.day > filed.filedOn);
    const changed = after.filter((f) => !f.sealed).at(-1);
    const sealed = after.filter((f) => f.sealed).at(-1);
    if (files.length === 0) add({ code: 'no_file_generated', fails: false, message: says('obligation.finding.no_file_generated', params) });
    if (changed) {
      add({ code: 'file_changed_after_filing', fails: true, message: says('obligation.finding.file_changed_after_filing', { ...params, day: changed.day }) });
    }
    if (sealed) {
      add({ code: 'file_sealed_after_filing', fails: true, message: says('obligation.finding.file_sealed_after_filing', { ...params, day: sealed.day }) });
    }
  }
  const relieved = relief(r, 'e_accounting', dueYear);
  if (relieved) return relieved;
  if (r.entity.regime === GENERAL_REGIME) return { applies: 'yes', why: says('obligation.why.e_accounting') };
  return { applies: 'unknown', why: r.entity.regime === null
    ? says('obligation.why.regime_missing') : says('obligation.why.e_accounting_regime_unknown', { regime: r.entity.regime }) };
}

const money = (d: Decimal): string => d.toFixed(2);

/** How the return was filed and paid, against its due day. */
function filingFindings(x: {
  filed: FiledReturn; chain: FiledChain; due: FilingDueDate; today: string; informative: boolean; notAsked: boolean;
}): ObligationFinding[] {
  const { filed, chain, due, today, notAsked } = x;
  const out: ObligationFinding[] = [];
  if (due.on === null) return out;
  const filing = { acknowledgement: chain.firstAcknowledgement, filed_on: chain.firstFiledOn, due_on: due.on };
  if (chain.firstFiledOn > due.on) {
    out.push({ code: 'filed_late', fails: !notAsked, message: says(notAsked ? 'obligation.finding.filed_late_not_asked' : 'obligation.finding.filed_late', filing) });
  } else if (chain.firstFiledOn > due.baseOn!) {
    out.push({ code: 'extension_used', fails: false, message: says('obligation.finding.extension_used', { ...filing, base: due.baseOn! }) });
  }
  if (x.informative) return out;
  const [payable, paid] = [new Decimal(filed.amountPayable), new Decimal(chain.amountPaid)];
  const amounts = { acknowledgement: filed.acknowledgementNumber, payable: money(payable), paid: money(paid), missing: money(payable.minus(paid)) };
  if (today > due.on && paid.lessThan(payable)) {
    const code = paid.isZero() ? 'not_paid' : 'paid_short';
    out.push({ code, fails: true, message: says(`obligation.finding.${code}`, amounts) });
  }
  // What the first return left to pay was due that day; what an amendment adds is paid with it.
  const late = chain.payments.filter((p) => p.on > due.on!);
  const inTime = chain.payments.filter((p) => p.on <= due.on!).reduce((sum, p) => sum.plus(p.amount), new Decimal(0));
  if (late.length > 0 && inTime.lessThan(chain.firstAmountPayable)) {
    out.push({ code: 'paid_late', fails: true, message: says('obligation.finding.paid_late',
      { acknowledgement: chain.firstAcknowledgement, paid_on: late[0].on, due_on: due.on }) });
  }
  return out;
}

/** Under one unit, or under one for each figure rounded on its own, is the rounding of CFF art. 20. */
function sameAmount(declared: Decimal, books: { whole: Decimal; cents: Decimal; parts?: number }): boolean {
  return declared.minus(books.whole).abs().lessThan(1) || declared.minus(books.cents).abs().lessThan(books.parts ?? 1);
}

async function obligationOf(r: Reading, obligation: FiledReturnObligation): Promise<MonthlyObligation> {
  const { today } = r.options;
  const filed = await filedReturnInForce(r.scope, obligation, r.period, r.client);
  const chain = await filedChainOf(r.scope, obligation, r.period, r.client);
  const informative = INFORMATIVE_OBLIGATIONS.includes(obligation);
  const due = filingDueDate({
    obligation, period: r.period, taxId: r.entity.taxId, isIndividual: r.entity.isIndividual,
    withoutPayment: chain !== null && new Decimal(chain.firstAmountPayable).isZero(),
    incomeTaxArticle: incomeTaxArticle(r.entity),
  });
  const dueYear = r.year + (r.month > (obligation === 'e_accounting' ? 10 : 11) ? 1 : 0);
  const findings: ObligationFinding[] = [];
  const add = (f: ObligationFinding): void => { findings.push(f); };

  const books = await {
    iva_monthly: () => ivaByTheBooks(r),
    isr_provisional: () => isrByTheBooks(r),
    withholdings: () => withholdingsByTheBooks(r),
    ieps_monthly: () => iepsByTheBooks(r),
    diot: () => diotByTheBooks(r, dueYear, filed, add),
    e_accounting: () => eAccountingByTheBooks(r, dueYear, filed, add),
  }[obligation]();

  const overdue = due.on !== null && today > due.on;
  const status: ObligationState = filed ? 'filed' : books.applies === 'no' ? 'waived' : overdue ? 'due' : 'pending';
  const declared = filed && !informative ? new Decimal(filed.amountPayable).minus(filed.balanceInFavor) : null;
  const difference = declared && books.figure ? declared.minus(books.figure.whole) : null;

  // A return the entity is not asked for has a date to tell, not a day to miss. The default of an
  // unanswered panel does not say that much: filing the return is a sign that the taxpayer held it as theirs.
  const notAsked = books.applies === 'no' && books.why.key !== 'obligation.why.ieps_not_answered';
  if (filed && chain) findings.unshift(...filingFindings({ filed, chain, due, today, informative, notAsked }));
  if (status === 'due') {
    findings.unshift(books.applies === 'yes'
      ? { code: 'not_filed', fails: true, message: says('obligation.finding.not_filed', { due_on: due.on! }) }
      : { code: 'not_filed_applies_unknown', fails: false, message: says('obligation.finding.not_filed_applies_unknown', { due_on: due.on! }) });
  }
  if (due.on === null && books.applies !== 'no') add({ code: 'due_day_unknown', fails: false, message: due.rule });
  // While the option of regime 625 is in force its return is not the one of the books: a difference is told, never failed.
  const byOption = books.why.key === 'obligation.why.iva_platforms_option';
  if (filed && declared && books.figure && !sameAmount(declared, books.figure)) {
    add({ code: 'amount_differs', fails: !byOption, message: says(byOption ? 'obligation.finding.amount_differs_platforms_option' : 'obligation.finding.amount_differs', {
      acknowledgement: filed.acknowledgementNumber, declared: money(declared), books: money(books.figure.whole), difference: money(difference!),
    }) });
  }
  if (filed?.withheldVatPayable && books.withheldVat && !sameAmount(new Decimal(filed.withheldVatPayable), books.withheldVat)) {
    add({ code: 'withheld_vat_differs', fails: true, message: says('obligation.finding.withheld_vat_differs', {
      acknowledgement: filed.acknowledgementNumber, declared: filed.withheldVatPayable, books: money(books.withheldVat.whole),
      difference: money(new Decimal(filed.withheldVatPayable).minus(books.withheldVat.whole)),
    }) });
  }
  if (filed && !informative && !books.figure && books.notCompared) {
    add({ code: 'amount_not_compared', fails: false, message: { key: 'obligation.finding.amount_not_compared',
      params: { acknowledgement: filed.acknowledgementNumber }, lists: { reason: { join: '', items: [books.notCompared] } } } });
  } else if (!filed && (books.applies === 'yes' || byOption) && books.notCompared) {
    add({ code: 'amount_not_known', fails: false, message: books.notCompared });
  }
  return {
    obligation, applies: books.applies, why: books.why, due, status, filed, chain,
    declared: declared && money(declared), books: books.figure ? money(books.figure.whole) : null,
    difference: difference && money(difference), findings,
  };
}

/** In the order a month is filed: the payments of the 17th, then what only informs. */
const ORDER: readonly FiledReturnObligation[] =
  ['iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'diot', 'e_accounting'];

/** Every monthly return to the SAT of one Mexican entity for one month. A foreign entity answers 404. */
export async function monthlyObligations(
  scope: { tenantId: string; entityId: string }, options: MonthlyObligationsOptions
): Promise<MonthlyObligations> {
  const { period, today } = options;
  return inReadOnlySnapshot(scope.tenantId, async (client) => {
    const [year, month] = period.split('-').map(Number);
    const range = rangoDelMes(year, month);
    const { rows } = await client.query<{
      tax_id: string | null; tax_regime: string | null; incorporation_country: string; accounting_standard: string; booked: boolean;
    }>(
      `SELECT le.tax_id, le.tax_regime, le.incorporation_country, le.accounting_standard,
              EXISTS (SELECT 1 FROM journal_entries je WHERE je.entity_id = le.id AND je.status = 'posted'
                        AND je.entry_date BETWEEN $3::date AND $4::date) AS booked
         FROM legal_entities le WHERE le.id = $1 AND le.tenant_id = $2`,
      [scope.entityId, scope.tenantId, range.desde, range.hasta]
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Entity', scope.entityId);
    if (!keepsMexicanBooks(row.incorporation_country, row.accounting_standard)) {
      throw new ValidationError(says('obligation.list.entity_not_mexican'), 'entity_id');
    }
    const reading: Reading = {
      client, scope: entityScope(scope.tenantId, scope.entityId), period, year, month, from: range.desde, through: range.hasta, booked: row.booked, options,
      entity: { taxId: row.tax_id, regime: row.tax_regime, isIndividual: rfcPersonType(row.tax_id) === 'fisica' },
    };
    const obligations: MonthlyObligation[] = [];
    // One at a time: they share one connection.
    for (const obligation of ORDER) obligations.push(await obligationOf(reading, obligation));
    return { period, today, obligations };
  });
}
