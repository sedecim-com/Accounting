import type pg from 'pg';
import Decimal from 'decimal.js';
import { query } from '../../../../database/connection.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../../../jurisdiction/legal-parameters.js';

// ============================================================
// USA Garnishment Engine (CCPA Title III compliance)
// Priority: federal tax levy > child support > bankruptcy > creditor.
// Caps on disposable earnings (CCPA §303, 15 U.S.C. 1673):
//   - Child support: 50% (supporting another family) / 55% (arrears >12wk)
//                   60% (not supporting) / 65% (arrears >12wk)
//   - Federal tax levy: exempt amount (IRS Pub 1494 table)
//   - Creditor: lesser of 25% disposable OR excess over 30×FMW/week, less
//     EVERYTHING already garnished on the paycheck, support included; student
//     loans (DCIA/HEA, 15 % each) take from the same counter (MNE-001-984).
//   - Every order stops at its balance: total_owed less what paycheck_deductions
//     already withheld for it (MNE-001-984).
// Every figure of the law is read from legal_parameters on the pay date
// (MNE-001-327, #123): «the Federal minimum hourly wage ... in effect at the
// time the earnings are payable» (§303(a)(2)). No row, no garnishment: it
// refuses by key (LEGAL_PARAMETER_NOT_IN_FORCE).
// ============================================================

export interface GarnishmentOrder {
  id: string;
  /** The BEHAVIOUR, not the persisted name: see `behaviourOf`. */
  type: 'child_support' | 'tax_levy' | 'creditor' | 'student_loan';
  /** What the order asks for before caps, already resolved from amount_type. */
  desired: number;
  priority: number;
  /** Statutory precedence; lower wins. Priority only breaks ties within it. */
  rank: number;
  supports_second_family?: boolean;
  arrears_over_12_weeks?: boolean;
  exempt_amount?: number; // IRS Pub 1494 for tax levy
  /** total_owed less what earlier paychecks withheld for it; null when the order states no total. */
  owed_remaining: number | null;
}

export interface GarnishmentInput {
  employee_id: string;
  disposable_earnings: number;     // gross - mandatory deductions
  gross_wages: number;
  pay_frequency: 'weekly' | 'biweekly' | 'semimonthly' | 'monthly';
  /** The pay date, 'YYYY-MM-DD': the law of this day caps the orders. */
  pay_date: string;
  /**
   * The run being calculated: its own paychecks are not payments toward a
   * balance. The engine reads on the pool, outside the run's transaction, so the
   * lines that transaction is replacing are still visible to it.
   */
  pay_run_id?: string;
  /** The law of `pay_date` when the run already holds it; read only if the worker has a live order. */
  law?: () => Promise<GarnishmentLaw>;
}

export interface GarnishmentResult {
  total_withheld: number;
  per_order: Array<{
    order_id: string;
    type: string;
    amount: number;
    cap_applied: string | null;
    /** What was left to pay before this paycheck; null when the order states no total owed. */
    owed_remaining: number | null;
  }>;
}

/** The legal_parameters keys of the engine (docs/jurisdicciones.md §3.4), read in this order. */
export const GARNISHMENT_LAW_KEYS = {
  federalMinimumHourly: 'minimum_wage.federal_hourly',
  weeklyMinimumWageMultiple: 'ccpa.weekly_minimum_wage_multiple',
  creditor: 'ccpa.creditor_share',
  supporting: 'ccpa.support_share.supporting_other_family',
  notSupporting: 'ccpa.support_share.not_supporting_other_family',
  supportingArrears: 'ccpa.support_share.supporting_other_family_arrears',
  notSupportingArrears: 'ccpa.support_share.not_supporting_other_family_arrears',
} as const;

/** The CCPA shares of disposable earnings: the ordinary creditor's and the four of a support order. */
export interface CcpaShares {
  creditor: number;
  support: { supporting: number; notSupporting: number; supportingArrears: number; notSupportingArrears: number };
}

/** The shares plus the floor of the ordinary creditor: multiple × federal minimum hourly wage a week. */
export interface GarnishmentLaw extends CcpaShares {
  federalMinimumHourly: number;
  weeklyMinimumWageMultiple: number;
}

/**
 * Administrative Wage Garnishment ceiling, per student-loan order: «up to 15% of
 * disposable earnings» under the DCIA and the HEA (Fact Sheet No. 30). Not CCPA,
 * so not a §3.4 key; the statute and 31/34 CFR do not open from here, so it stays
 * a constant (MNE-001-984). The CCPA ceiling the loans share is below.
 */
const STUDENT_LOAN_SHARE = 0.15;

async function figure(key: string, onDate: string, client?: pg.PoolClient): Promise<number> {
  try {
    return Number((await legalParameterAt('US', key, onDate, client)).value);
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

/** The five CCPA shares in force on `onDate`; refuses by key without a row. What the writer needs. */
export async function ccpaShares(onDate: string, client?: pg.PoolClient): Promise<CcpaShares> {
  const k = GARNISHMENT_LAW_KEYS;
  return {
    creditor: await figure(k.creditor, onDate, client),
    support: {
      supporting: await figure(k.supporting, onDate, client),
      notSupporting: await figure(k.notSupporting, onDate, client),
      supportingArrears: await figure(k.supportingArrears, onDate, client),
      notSupportingArrears: await figure(k.notSupportingArrears, onDate, client),
    },
  };
}

/**
 * Every figure the cascade needs on the pay date: seven indexed reads, once per
 * run (`RunReadings.garnishmentLaw`), and only when a worker has a live order.
 */
export async function garnishmentLaw(onDate: string, client?: pg.PoolClient): Promise<GarnishmentLaw> {
  const federalMinimumHourly = await figure(GARNISHMENT_LAW_KEYS.federalMinimumHourly, onDate, client);
  const weeklyMinimumWageMultiple = await figure(GARNISHMENT_LAW_KEYS.weeklyMinimumWageMultiple, onDate, client);
  return { federalMinimumHourly, weeklyMinimumWageMultiple, ...(await ccpaShares(onDate, client)) };
}

function weeklyEquivalent(disposable: number, freq: GarnishmentInput['pay_frequency']): number {
  switch (freq) {
    case 'weekly': return disposable;
    case 'biweekly': return disposable / 2;
    case 'semimonthly': return disposable * 24 / 52;
    case 'monthly': return disposable * 12 / 52;
  }
}

function ccpaChildSupportCap(shares: CcpaShares, supportsSecond: boolean, arrears12: boolean): number {
  if (supportsSecond) return arrears12 ? shares.support.supportingArrears : shares.support.supporting;
  return arrears12 ? shares.support.notSupportingArrears : shares.support.notSupporting;
}

/** A share as the percentage a cap label prints: 0.55 → 55, never 55.00000000000001. */
const percent = (share: number): number => new Decimal(share).times(100).toNumber();


/**
 * The vocabulary the COLUMN documents, which is the one that is persisted.
 *
 * THE DEFECT THIS CLOSES (T20 · #127): the engine used to branch on its own
 * names —`tax_levy`, and `percentage` for the amount— while the column
 * documented others. Measured on a 25 % order over 2,000 disposable earnings:
 * `child_support` withheld 500 and `pension_alimenticia` withheld **0**;
 * `tax_levy` withheld 1,800 and `tax_levy_federal` withheld **0**. Neither
 * column had a CHECK, so both spellings were storable — and since nothing in
 * `src/` writes this table, whoever files an order follows the column comment,
 * which is precisely the path that withholds nothing.
 */
export type GarnishmentType =
  | 'child_support'
  | 'pension_alimenticia'
  | 'tax_levy_federal'
  | 'tax_levy_state'
  | 'bankruptcy'
  | 'creditor'
  | 'student_loan';

export type AmountType = 'fixed' | 'percent_disposable' | 'percent_gross';

/**
 * How each order type behaves. `pension_alimenticia` is child support under
 * Mexican law, and the two levies share the Pub 1494 exemption path.
 */
function behaviourOf(type: GarnishmentType): 'child_support' | 'tax_levy' | 'creditor' | 'student_loan' {
  switch (type) {
    case 'child_support':
    case 'pension_alimenticia':
      return 'child_support';
    case 'tax_levy_federal':
    case 'tax_levy_state':
      return 'tax_levy';
    case 'creditor':
    case 'bankruptcy':
      return 'creditor';
    case 'student_loan':
      return 'student_loan';
  }
}

/**
 * THE MOST THE CASCADE BELOW CAN TAKE, for a SET of live orders, in percentage
 * points of disposable earnings (100 = the whole cheque). Read off the same
 * branches `calculateGarnishments` runs, so the writer can refuse a set before
 * it is filed instead of printing the cascade after it is (Witness WIT-02, #272):
 *
 * - a levy takes `disposable - exempt` against NO shared counter: up to 100
 *   each, whatever else is live;
 * - child support shares ONE counter, capped at the highest CCPA ceiling of
 *   the live support orders (:ccpaChildSupportCap);
 * - creditors (and bankruptcy) share ONE counter, capped at the creditor share
 *   MINUS everything already withheld — levies included;
 * - each student loan is capped at STUDENT_LOAN_SHARE on its own.
 *
 * The families are summed with no joint ceiling, which is what makes a sum
 * over 100 a net pay below zero. AN UPPER BOUND SINCE MNE-001-984: the engine's
 * ordinary counter now also subtracts support and holds the student loans, so
 * the cascade takes at most `max(levies + support, creditor share)`; this sum
 * still adds the old ceilings and refuses some sets the cascade would pay
 * lawfully (support 65 % + creditor + loan: 105 here, 65 in the engine). It
 * over-refuses, never under; relaxing it is a writer decision, not this one. This does not decide which order loses — it
 * only tells the writer that the engine would take more than there is. The
 * shares are the law's (`ccpaShares`), read by the caller on the order's date.
 */
export function worstCaseShareOfDisposable(
  orders: ReadonlyArray<{
    garnishment_type: GarnishmentType;
    supports_second_family: boolean | null | undefined;
    arrears_over_12_weeks: boolean | null | undefined;
  }>,
  shares: CcpaShares
): number {
  let levies = 0;
  let supportCap = 0;
  let creditor = 0;
  let studentLoans = 0;
  for (const o of orders) {
    switch (behaviourOf(o.garnishment_type)) {
      case 'tax_levy':
        levies += 100;
        break;
      case 'child_support':
        supportCap = Math.max(
          supportCap,
          Math.round(percent(ccpaChildSupportCap(shares, !!o.supports_second_family, !!o.arrears_over_12_weeks)))
        );
        break;
      case 'creditor':
        creditor = Math.round(percent(shares.creditor));
        break;
      case 'student_loan':
        studentLoans += Math.round(STUDENT_LOAN_SHARE * 100);
        break;
    }
  }
  return Math.max(levies, creditor) + supportCap + studentLoans;
}

/**
 * The order the header of this file promises, and that `ORDER BY priority`
 * alone did NOT deliver: federal tax levy > child support > bankruptcy >
 * creditor. Priority and start date break ties WITHIN a rank, which is what
 * they are for.
 *
 * Exported since F08 so the order LIST can sort by the same table instead of
 * copying it: a list sorted by `priority` alone shows a creditor with priority
 * 1 ahead of a support order with 100, which is the reverse of what payday
 * does. Two copies of a precedence table is the shape of defect 075 closed one
 * vocabulary over.
 */
export const RANK: Record<GarnishmentType, number> = {
  tax_levy_federal: 0,
  tax_levy_state: 1,
  child_support: 2,
  pension_alimenticia: 2,
  bankruptcy: 3,
  creditor: 4,
  student_loan: 5,
};

/**
 * What the order asks for, before any cap.
 *
 * An unknown `amount_type` THROWS. It used to fall through to zero, which on a
 * child-support order is a person not receiving what a court awarded them.
 */
export function desiredAmount(
  amountType: string,
  amountValue: number,
  disposable: number,
  gross: number
): number {
  switch (amountType) {
    case 'fixed': return amountValue;
    case 'percent_disposable': return disposable * (amountValue / 100);
    case 'percent_gross': return gross * (amountValue / 100);
    default:
      throw new Error(
        `Unknown garnishment amount_type «${amountType}»: expected fixed, percent_disposable or ` +
        'percent_gross. It used to withhold zero in silence.'
      );
  }
}

export async function calculateGarnishments(input: GarnishmentInput): Promise<GarnishmentResult> {
  const ordersResult = await query<{
    id: string;
    type: GarnishmentType;
    amount_type: string;
    amount_value: string;
    priority: number;
    supports_second_family: boolean | null;
    arrears_over_12_weeks: boolean | null;
    exempt_amount: string | null;
    total_owed: string | null;
    withheld_to_date: string | null;
  }>(
    // El esquema modela el importe como (amount_type, amount_value) y guarda
    // los detalles específicos del embargo estadounidense en `metadata`: los
    // topes de la CCPA (segunda familia, atrasos > 12 semanas, exención) no
    // son atributos universales de un embargo. Se les da alias para no
    // propagar el cambio al cálculo, que es lo delicado de este módulo.
    `SELECT id,
            garnishment_type AS type,
            amount_type,
            amount_value,
            priority,
            (metadata ->> 'supports_second_family')::boolean AS supports_second_family,
            (metadata ->> 'arrears_over_12_weeks')::boolean  AS arrears_over_12_weeks,
            (metadata ->> 'exempt_amount')                    AS exempt_amount,
            total_owed,
            -- WHAT IS ALREADY PAID (MNE-001-984): every line withheld for the
            -- order, from runs not voided and not the run being calculated.
            -- total_paid has no writer and stays derived (garnishment-service.ts).
            (SELECT COALESCE(SUM(pd.amount), 0)
               FROM paycheck_deductions pd
               JOIN paychecks pc ON pc.id = pd.paycheck_id
               JOIN pay_runs pr ON pr.id = pc.pay_run_id
              WHERE pd.garnishment_id = garnishments.id
                AND pr.status <> 'voided'
                AND pc.pay_run_id IS DISTINCT FROM $2::uuid)  AS withheld_to_date
     FROM garnishments
     WHERE employee_id = $1 AND is_active = true
     ORDER BY priority ASC, start_date ASC`,
    [input.employee_id, input.pay_run_id ?? null]
  );

  const orders: GarnishmentOrder[] = ordersResult.rows.map((r) => ({
    id: r.id,
    // The behaviour, derived from the persisted type: `pension_alimenticia` is
    // child support and both levies share the Pub 1494 path.
    type: behaviourOf(r.type),
    // What the order asks for, computed ONCE and from the persisted
    // vocabulary. An unknown `amount_type` throws instead of yielding zero.
    desired: desiredAmount(
      r.amount_type,
      parseFloat(r.amount_value),
      input.disposable_earnings,
      input.gross_wages
    ),
    priority: r.priority,
    supports_second_family: r.supports_second_family || false,
    arrears_over_12_weeks: r.arrears_over_12_weeks || false,
    exempt_amount: r.exempt_amount ? parseFloat(r.exempt_amount) : undefined,
    rank: RANK[r.type],
    owed_remaining:
      r.total_owed === null || r.total_owed === undefined
        ? null
        : Decimal.max(0, new Decimal(r.total_owed).minus(r.withheld_to_date ?? 0)).toNumber(),
  }));

  // LA PRELACIÓN QUE LA CABECERA PROMETE, y que `ORDER BY priority` no daba:
  // embargo fiscal federal > pensión alimenticia > quiebra > acreedor. La
  // prioridad y la fecha desempatan DENTRO de un rango, que es para lo que
  // sirven — antes decidían el orden entero, así que un acreedor con
  // `priority = 1` se cobraba antes que una pensión alimenticia con 100.
  orders.sort((a, b) => a.rank - b.rank || a.priority - b.priority);
  if (orders.length === 0) return { total_withheld: 0, per_order: [] };

  // The law of the pay date, read only now that there is an order to cap.
  const law = await (input.law ?? (() => garnishmentLaw(input.pay_date)))();

  const weekly = weeklyEquivalent(input.disposable_earnings, input.pay_frequency);
  // 30 × 7.25 = $217.50/week under the rows of migration 358.
  const fmwThreshold = new Decimal(law.weeklyMinimumWageMultiple).times(law.federalMinimumHourly).toNumber();
  const creditorMaxWeekly = Math.max(0, Math.min(weekly * law.creditor, weekly - fmwThreshold));
  const creditorCap = `CCPA ${percent(law.creditor)}% / ${law.weeklyMinimumWageMultiple}×FMW`;
  // THE ORDINARY CEILING OF THE PAYCHECK, shared by every order the CCPA caps at
  // 25 % / 30 × FMW: creditors, bankruptcy and student loans (MNE-001-984).
  const ordinaryMaxPeriod = creditorMaxWeekly * (input.disposable_earnings > 0 ? (input.disposable_earnings / weekly) : 0);
  /**
   * What the ordinary ceiling leaves after EVERYTHING already garnished on this
   * paycheck, support and levies included: §303(a) caps «the maximum part of the
   * aggregate disposable earnings … which is subjected to garnishment», and Fact
   * Sheet No. 30's last example leaves the consumer creditor nothing once 140.00
   * of support passes 25 % of 370.00. It used to subtract only what was withheld
   * OUTSIDE support, and left that creditor 92.50.
   */
  const ordinaryRoom = (garnished: number): { room: number; label: string } => ({
    room: Math.max(0, ordinaryMaxPeriod - garnished),
    label: garnished > 0 ? `${creditorCap} less ${new Decimal(garnished).toFixed(2)} already garnished` : creditorCap,
  });

  // Overall CCPA ceiling from child-support orders (tracks highest)
  let csCapPct = 0;
  for (const o of orders) {
    if (o.type === 'child_support') {
      csCapPct = Math.max(csCapPct, ccpaChildSupportCap(law, !!o.supports_second_family, !!o.arrears_over_12_weeks));
    }
  }
  const childSupportMax = csCapPct > 0 ? input.disposable_earnings * csCapPct : 0;

  let totalWithheld = 0;
  let csWithheld = 0;
  const perOrder: GarnishmentResult['per_order'] = [];

  for (const o of orders) {
    let amount = 0;
    let cap: string | null = null;

    if (o.type === 'child_support') {
      const desired = o.desired;
      const remainingCsCap = Math.max(0, childSupportMax - csWithheld);
      amount = Math.min(desired, remainingCsCap);
      if (amount < desired) cap = `CCPA ${percent(csCapPct)}%`;
    } else if (o.type === 'tax_levy') {
      const exempt = o.exempt_amount || 0;
      amount = Math.max(0, input.disposable_earnings - exempt);
      cap = exempt > 0 ? 'Pub 1494 exempt' : null;
    } else if (o.type === 'creditor') {
      const desired = o.desired;
      const ordinary = ordinaryRoom(totalWithheld);
      amount = Math.min(desired, ordinary.room);
      if (amount < desired) cap = ordinary.label;
    } else if (o.type === 'student_loan') {
      // Administrative Wage Garnishment: 15% of disposable, and «also subject
      // to the wage garnishment provisions of the CCPA» (Fact Sheet No. 30):
      // inside the ordinary ceiling, so its 30 × FMW floor and one cap for
      // every loan and creditor of the paycheck.
      const awg = input.disposable_earnings * STUDENT_LOAN_SHARE;
      const ordinary = ordinaryRoom(totalWithheld);
      amount = Math.min(o.desired || awg, awg);
      cap = 'AWG 15%';
      if (ordinary.room < amount) {
        amount = ordinary.room;
        cap = ordinary.label;
      }
    }

    // AN ORDER STOPS AT WHAT IS OWED (MNE-001-984): never past its balance,
    // whatever its ceiling. Paid in full, it withholds nothing.
    if (o.owed_remaining !== null && o.owed_remaining < amount) {
      amount = o.owed_remaining;
      cap = `Balance owed ${new Decimal(o.owed_remaining).toFixed(2)}`;
    }
    if (o.type === 'child_support') csWithheld += amount;

    // ROUNDED DOWN TO THE CENT, never to the nearest (Witness WIT-02, #272).
    // Every ceiling above is a MAXIMUM, and half-up rounding can take half a
    // cent past it: on 1,000.04 disposable, a 55 % support cap and three 15 %
    // student loans round to 550.02 + 3 × 150.01 = 1,000.05, one cent more than
    // there is — with a set whose ceilings add to exactly 100 %, which the
    // writer admits. Truncating each line keeps every line under its own cap
    // and their sum under the sum of the caps. The epsilon absorbs the binary
    // representation of amounts already in cents (150.01 × 100 = 15000.999…).
    // (Since MNE-001-984 those three loans share the ordinary ceiling and take
    // nothing after 55 % of support; the truncation stays for every line.)
    amount = Math.floor(amount * 100 + 1e-6) / 100;
    totalWithheld += amount;
    perOrder.push({ order_id: o.id, type: o.type, amount, cap_applied: cap, owed_remaining: o.owed_remaining });
  }

  return {
    total_withheld: Math.round(totalWithheld * 100) / 100,
    per_order: perOrder,
  };
}
