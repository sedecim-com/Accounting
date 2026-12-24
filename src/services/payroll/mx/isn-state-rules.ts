import type pg from 'pg';
import { findLegalParametersAt } from '../../jurisdiction/legal-parameters.js';

// ============================================================
// MNE-001-1350 and MNE-001-1240 (#1778) · WHAT EACH STATE'S LAW SAYS OF ITS
// PAYROLL TAX BEYOND THE RATE
//
// The day it is due, up to how many workers it goes by the quarter, and whether
// profit sharing and the indemnities of a work risk are out of the base. Dated
// facts of `legal_parameters`, with their article quoted (migration 423), read
// on the day of the payment.
//
// A STATE IS READ OR IT IS NOT. Only the states below had their official text
// read. One that is not here, or whose text starts after the payment, has no
// rule: no due date is written for it and nothing leaves its base, and
// `calcularIsn` says so. A plausible day for a state nobody read is a tax
// declared late with nobody to ask.
//
// The rate is not here: a person captures it, with its legal basis, by
// `isn rate set`.
// ============================================================

/** The key a state is written with on a worker, and the last segment of its facts. */
const STATES_READ: Readonly<Record<string, string>> = { BCN: 'bcn', CMX: 'cmx', JAL: 'jal', NLE: 'nle', QUE: 'que' };

const FACT = {
  dueDay: 'isn.due_day.',
  quarterlyUpToWorkers: 'isn.quarterly_up_to_workers.',
  ptuExcluded: 'isn.ptu_excluded.',
  indemnityByLawExcluded: 'isn.risk_indemnity_by_law_excluded.',
  indemnityByContractExcluded: 'isn.risk_indemnity_by_contract_excluded.',
} as const;

export interface IsnStateRule {
  /** The day of the month after the payment. */
  dueDay: number;
  /** The workers up to which the state takes the tax by the quarter; null: its text does not. */
  quarterlyUpToWorkers: number | null;
  ptuExcluded: boolean;
  indemnityByLawExcluded: boolean;
  indemnityByContractExcluded: boolean;
}

/** The states whose text in force on a date was read, by the key a rate is captured with. */
export type IsnStateRules = ReadonlyMap<string, IsnStateRule>;

/** The rules in force on `payDate` ('YYYY-MM-DD'). */
export async function isnStateRulesAt(payDate: string, client?: pg.PoolClient): Promise<IsnStateRules> {
  const states = Object.entries(STATES_READ);
  const keys = states.flatMap(([, suffix]) => Object.values(FACT).map((fact) => fact + suffix));
  const facts = await findLegalParametersAt('MX', keys, payDate, client);
  const figure = (fact: string): number | null => {
    const value = facts.get(fact)?.value;
    return value == null ? null : Number(value);
  };
  const rules = new Map<string, IsnStateRule>();
  for (const [state, suffix] of states) {
    const dueDay = figure(FACT.dueDay + suffix);
    if (dueDay === null) continue;
    rules.set(state, {
      dueDay,
      quarterlyUpToWorkers: figure(FACT.quarterlyUpToWorkers + suffix),
      ptuExcluded: figure(FACT.ptuExcluded + suffix) === 1,
      indemnityByLawExcluded: figure(FACT.indemnityByLawExcluded + suffix) === 1,
      indemnityByContractExcluded: figure(FACT.indemnityByContractExcluded + suffix) === 1,
    });
  }
  return rules;
}

/** The day the tax of a payment is due. Not moved to a business day, like the other dates of the accrual. */
export function isnDueDate(rule: IsnStateRule, payDate: string): string {
  const [year, month] = payDate.split('-').map(Number);
  // `month` counts from 1 and Date.UTC from 0: this is already the next month.
  return new Date(Date.UTC(year, month, rule.dueDay)).toISOString().slice(0, 10);
}
