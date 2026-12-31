import Decimal from 'decimal.js';
import type pg from 'pg';
import { addCalendarDays, daysBetween, isRealCalendarDate } from '../../../utils/calendar-date.js';
import { AccountingError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { getPolicy } from '../../policy/policy-service.js';

// ============================================================
// MX: A DISABILITY LEAVE, AS THE LINES OF A PAY RUN STATE IT (#1340, MNE-001-1258)
//
// The payroll CFDI needs the leave's node with perception 014 (the employer
// pays the leave) and with deduction 006 (the employer discounts it): the
// standard of the complement and the SAT's error matrix, rev. C (NOM86,
// NOM94). The line that carries either key states the leave, as an overtime
// line states its hours and days: whole days, the type of c_TipoIncapacidad,
// the first day, and whether the IMSS certified it. The amount is the line's.
//
// WHAT IT CHANGES IN THE QUOTAS. LSS art. 31 fr. IV (last reform DOF
// 15-01-2026, read 2026-12-23): on the days of a leave the Institute issued
// neither side has to pay, except the retirement branch. So only the
// employer's 2 % of art. 168 fr. I is due. INFONAVIT keeps every day: art. 29
// of its law, as reformed on DOF 21-02-2025, keeps the contribution and the
// credit discount. Both are quoted whole in src/ai/docs/payroll.md.
//
// NOTE: type 04 (the licence of LSS art. 140 Bis, for the care of a child
// with cancer) is a licence the Institute issues, and neither article says
// whether art. 31 fr. IV reaches it. The panel key
// `child_cancer_licence_quotas` answers it for each entity (MNE-001-1273,
// #1769): by default its certified days leave the quotas like those of the
// other types, whose catalogue it shares, and the run says which was applied.
//
// WHAT IT CHANGES IN THE ISR (MNE-001-1273). A discounted leave (006) is wage
// the worker did not earn: LFT art. 42 fr. II suspends the wage, and LISR art.
// 96 withholds on the income obtained. So its amount lowers the income the ISR
// is computed on, here and not in isr-base-deductions.ts, which holds the
// worker's own deductions.
//
// A table of leaves, absences and permits is MNE-001-936; the IMSS's own
// benefit to the worker is not the employer's and is not here.
// ============================================================

/** c_TipoIncapacidad as the vendored catNomina.xsd enumerates it; a spec holds it equal to the file. */
export const DISABILITY_TYPE_KEYS = ['01', '02', '03', '04'] as const;
/** The licence for the care of a child with cancer (LSS art. 140 Bis). */
const CHILD_CARE_LICENCE = '04';

/** The leave the employer pays (a perception) and the one it discounts (a deduction), by catNomina.xls. */
export const LEAVE_PERCEPTION_KEY = '014';
export const LEAVE_DEDUCTION_KEY = '006';

/** The leave data a line of the run may state. The REST body is not parsed, so every value is checked here. */
export interface DisabilityLeaveData {
  /** Whole calendar days of the leave inside the pay period. */
  days?: number;
  /** c_TipoIncapacidad: 01 work risk, 02 illness, 03 maternity, 04 the licence of LSS art. 140 Bis. */
  disability_type?: string;
  /** 'YYYY-MM-DD': its first day inside the pay period. */
  disability_from?: string;
  /** Whether the IMSS issued the certificate: only then do its days leave the quotas. */
  disability_imss_certified?: boolean;
  /**
   * Only on a 014 line of type 01 or 02: the payment is an indemnity for the
   * work risk or the illness, and what makes it due. LISR art. 93 fr. III
   * exempts it whole and outside the yearly limit of social welfare
   * (MNE-001-1273). Without it the line is a subsidy (fr. VIII).
   */
  disability_indemnity_due_by?: string;
}

/**
 * What an indemnity may be due by, the three LISR art. 93 fr. III names: the
 * laws, collective contracts and law-contracts (contratos ley). Persisted
 * (migration 421): never rename them.
 */
export const INDEMNITY_DUE_BY = ['law', 'collective_contract', 'law_contract'] as const;
/** The types that are a work risk or an illness, the two fr. III names. */
const INDEMNITY_TYPES: readonly unknown[] = ['01', '02'];

export interface DisabilityLeave {
  key: typeof LEAVE_PERCEPTION_KEY | typeof LEAVE_DEDUCTION_KEY;
  type: string;
  from: string;
  to: string;
  days: number;
  certified: boolean;
  /** What the line pays or discounts for it. */
  amount: string;
}

type LeaveLine = DisabilityLeaveData & { amount: number; cfdi_clave_sat?: string };

/** Whether a line states a leave: `days` alone does not, since an overtime line has them too. */
const statesALeave = (line: DisabilityLeaveData): boolean =>
  [line.disability_type, line.disability_from, line.disability_imss_certified, line.disability_indemnity_due_by]
    .some((v) => v !== undefined && v !== null);

const isCalendarDate = (value: unknown): value is string => typeof value === 'string' && isRealCalendarDate(value);

/**
 * The leaves the lines of ONE paycheck state, or one refusal that names every
 * datum that is missing or wrong, before anything is written.
 *
 * Refused too: two leaves that share a day (the SUA does not take them
 * either), leave data on a line with another key, and 014 with 006 in one
 * paycheck, which needs two receipts or two complements (the SAT's filling
 * guide, question 16): the second goes in a run of its own.
 */
export function disabilityLeavesOf(
  employee: string,
  earnings: readonly (LeaveLine & { earning_type: string })[],
  deductions: readonly (LeaveLine & { deduction_type: string; is_employer_contribution?: boolean })[],
  period: { start: string; end: string }
): DisabilityLeave[] {
  const refused: KeyedText[] = [];
  const leaves: DisabilityLeave[] = [];

  const read = (kind: 'perception' | 'deduction', type: string, key: DisabilityLeave['key'], line: LeaveLine): void => {
    const at = { kind, type, key };
    const said = (value: unknown) => ({ sent: value === undefined || value === null ? 'no' : 'yes', value: String(value) });
    const { days, disability_type: leaveType, disability_from: from, disability_imss_certified: certified, amount } = line;
    const before = refused.length;
    if (!Number.isInteger(days) || (days as number) < 1) refused.push({ key: 'payroll.leave.days', params: { ...at, ...said(days) } });
    if (!(DISABILITY_TYPE_KEYS as readonly unknown[]).includes(leaveType)) {
      refused.push({ key: 'payroll.leave.type', params: { ...at, ...said(leaveType) } });
    }
    if (!isCalendarDate(from)) refused.push({ key: 'payroll.leave.from', params: { ...at, ...said(from) } });
    if (typeof certified !== 'boolean') refused.push({ key: 'payroll.leave.certified', params: at });
    const dueBy = line.disability_indemnity_due_by;
    if (
      dueBy !== undefined && dueBy !== null &&
      !(kind === 'perception' && INDEMNITY_TYPES.includes(leaveType) && (INDEMNITY_DUE_BY as readonly unknown[]).includes(dueBy))
    ) {
      refused.push({ key: 'payroll.leave.indemnity', params: { ...at, value: String(dueBy) } });
    }
    if (!(amount > 0)) refused.push({ key: 'payroll.leave.amount', params: { ...at, value: String(amount) } });
    if (refused.length > before) return;
    const first = from as string;
    const to = addCalendarDays(first, (days as number) - 1);
    if (first < period.start || to > period.end) {
      refused.push({ key: 'payroll.leave.outside_period', params: { ...at, from: first, to, start: period.start, end: period.end } });
      return;
    }
    const clash = leaves.find((l) => l.from <= to && first <= l.to);
    if (clash) {
      refused.push({ key: 'payroll.leave.overlap', params: { ...at, from: first, to, other_from: clash.from, other_to: clash.to } });
      return;
    }
    leaves.push({
      key, type: leaveType as string, from: first, to, days: days as number, certified: certified as boolean,
      amount: new Decimal(amount).toFixed(2),
    });
  };

  for (const e of earnings) {
    if (e.cfdi_clave_sat === LEAVE_PERCEPTION_KEY) read('perception', e.earning_type, LEAVE_PERCEPTION_KEY, e);
    else if (statesALeave(e)) refused.push({ key: 'payroll.leave.wrong_line', params: { kind: 'perception', type: e.earning_type } });
  }
  for (const d of deductions) {
    if (d.cfdi_clave_sat === LEAVE_DEDUCTION_KEY && !d.is_employer_contribution) read('deduction', d.deduction_type, LEAVE_DEDUCTION_KEY, d);
    else if (statesALeave(d) || (d.days !== undefined && d.days !== null)) {
      refused.push({ key: 'payroll.leave.wrong_line', params: { kind: 'deduction', type: d.deduction_type } });
    }
  }
  if (new Set(leaves.map((l) => l.key)).size > 1) refused.push({ key: 'payroll.leave.two_keys' });
  if (refused.length > 0) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.disability_leave_refused',
        params: { employee },
        lists: { refused: { join: '; ', items: refused } },
      },
      'employee_inputs',
      { refused: refused.map((r) => r.key) }
    );
  }
  return leaves;
}

const isCertifiedLicence = (l: DisabilityLeave): boolean => l.certified && l.type === CHILD_CARE_LICENCE;

/** The policy on the certified days of a type 04 licence. Its values are persisted: never rename them. */
export const CHILD_CANCER_LICENCE_QUOTAS_POLICY = 'child_cancer_licence_quotas';
export const CHILD_CANCER_LICENCE_QUOTAS = ['as_a_disability_leave', 'charge_every_day'] as const;
export type ChildCancerLicenceQuotas = (typeof CHILD_CANCER_LICENCE_QUOTAS)[number];

/**
 * The entity's answer on the quotas of a type 04 licence, or null when the
 * paycheck has none the IMSS certified: then the key decides nothing and is
 * not read. An answer this reader does not know is refused, never replaced.
 */
export async function readChildCancerLicenceQuotas(
  ctx: { tenantId: string; entityId?: string },
  leaves: readonly DisabilityLeave[],
  client?: pg.PoolClient
): Promise<ChildCancerLicenceQuotas | null> {
  if (!leaves.some(isCertifiedLicence)) return null;
  const policy = await getPolicy(ctx, CHILD_CANCER_LICENCE_QUOTAS_POLICY, client);
  const value = CHILD_CANCER_LICENCE_QUOTAS.find((v) => v === policy.value);
  if (!value) {
    throw new AccountingError('CHILD_CANCER_LICENCE_QUOTAS_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
      params: {
        policy: CHILD_CANCER_LICENCE_QUOTAS_POLICY, value: policy.value, known: CHILD_CANCER_LICENCE_QUOTAS.join(', '),
      },
    });
  }
  return value;
}

/** What the discounted leaves (006) of one paycheck take from its wages, or zero. */
export function leaveDiscount(leaves: readonly DisabilityLeave[]): Decimal {
  return Decimal.sum(0, ...leaves.filter((l) => l.key === LEAVE_DEDUCTION_KEY).map((l) => l.amount));
}

/**
 * The ISR base of a paycheck once its discounted leaves are out, never below
 * zero. Whatever reads the income of the period reads what this returns (the
 * tariff, the subsidy's limit, the minimum-wage rule, the other runs of the
 * period and the year to date, through `paychecks.taxable_wages_isr`).
 */
export function isrBaseLessLeave(base: number, leaves: readonly DisabilityLeave[]): number {
  const discount = leaveDiscount(leaves);
  return discount.isZero() ? base : Decimal.max(0, new Decimal(base).minus(discount)).toNumber();
}

/**
 * The days on which only the retirement branch is due (LSS art. 31 fr. IV).
 * `licence` is what `readChildCancerLicenceQuotas` answered for these leaves.
 */
export function quotaFreeDates(leaves: readonly DisabilityLeave[], licence: ChildCancerLicenceQuotas | null): string[] {
  const takesItsDaysOut = (l: DisabilityLeave): boolean =>
    l.certified && (l.type !== CHILD_CARE_LICENCE || licence === 'as_a_disability_leave');
  return leaves.filter(takesItsDaysOut).flatMap((l) => Array.from({ length: l.days }, (_, i) => addCalendarDays(l.from, i)));
}

/** How many of the `days` days from `from` are in `dates`. */
export function countDatesWithin(dates: readonly string[] | undefined, from: string | undefined, days: number): number {
  if (!dates || dates.length === 0) return 0;
  if (!from) throw new Error('The days of a certified leave need period_start and period_end: a stretch with no date cannot tell them apart.');
  return [...new Set(dates)].filter((d) => {
    const i = daysBetween(from, d);
    return i >= 0 && i < days;
  }).length;
}

/** What a run says of a leave whose treatment the reader has to look at. A notice changes no amount. */
export interface DisabilityLeaveNotice {
  reason: 'not_certified' | 'child_care_licence' | 'already_charged';
  employee: string;
  /** The first and last day the notice speaks of, and how many. */
  from: string;
  to: string;
  days: number;
  /** Of `child_care_licence`: the answer of `child_cancer_licence_quotas` the run applied. */
  quotas?: ChildCancerLicenceQuotas;
  charged_employee?: string;
  due_employee?: string;
  charged_employer?: string;
  due_employer?: string;
}

/** `licence` is what `readChildCancerLicenceQuotas` answered for these leaves. */
export function leaveNotices(
  employee: string,
  leaves: readonly DisabilityLeave[],
  licence: ChildCancerLicenceQuotas | null
): DisabilityLeaveNotice[] {
  return leaves.flatMap((l): DisabilityLeaveNotice[] => {
    const about = { employee, from: l.from, to: l.to, days: l.days };
    if (!l.certified) return [{ reason: 'not_certified', ...about }];
    return isCertifiedLicence(l) ? [{ reason: 'child_care_licence', ...about, quotas: licence ?? 'charge_every_day' }] : [];
  });
}

/**
 * The key of `paychecks.calculation_details` with the certified days of the
 * period. The period's other paychecks, the employer liability and the month's
 * quota sheet read it. It is persisted: never rename it or its fields.
 */
export const CERTIFIED_LEAVE_DETAIL = 'imss_certified_leave';

export interface CertifiedLeaveDetail {
  /** The days the lines of THIS paycheck state, not those another run of the period stated. */
  own_dates: string[];
  /**
   * Every day the period's quotas left out, whichever run stated it: the quota
   * sheet counts each once (MNE-001-1434). Absent in a paycheck stored before it.
   */
  dates?: string[];
  /** Per calendar month: the days quoted in every branch, and what each side owes, unrounded. */
  months: { month: string; days: number; employee: string; employer: string }[];
}

/**
 * The part of a paycheck's IMSS quota that is of `month` ('YYYY-MM') when its
 * period had certified days, or null when it had none: then the calendar days
 * split it (`splitByContributionMonth`). Days on leave cost only retirement,
 * so a period across two months is split by what each month owes. Every month
 * but the last goes half up to the cent and the last takes the rest, as there.
 */
export function imssShareInMonth(
  detail: CertifiedLeaveDetail | null | undefined,
  side: 'employee' | 'employer',
  amount: string | null,
  month: string
): Decimal | null {
  if (!detail) return null;
  const total = new Decimal(amount ?? 0);
  const weight = Decimal.sum(0, ...detail.months.map((m) => m[side]));
  let left = total;
  for (const [i, m] of detail.months.entries()) {
    const last = i === detail.months.length - 1;
    const share = last || weight.isZero() ? left : total.times(m[side]).div(weight).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (m.month === month) return share;
    left = left.minus(share);
  }
  return new Decimal(0);
}
