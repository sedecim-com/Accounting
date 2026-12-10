import Decimal from 'decimal.js';
import type pg from 'pg';
import { getPolicy } from '../../policy/policy-service.js';
import { AccountingError } from '../../../utils/errors.js';

// ============================================================
// MX · HOW THE IMSS QUOTAS REACH THE CENT (#1076, MNE-001-945)
//
// LSS art. 39 has the employer determine the quotas with the program the
// IMSS authorizes, the SUA. Its manual on the global payment (pp. 11-12) lays
// out the determination sheet with one amount per branch and worker, the
// worker's sum adding the branches, but no official text read on 2026-12-09
// says how a branch reaches the cent, and the SUA questions page admits cent
// differences between the sheet and the summary. CFF art. 20 keeps every
// fraction of the currency unit while determining. So this file does not
// choose: the policy `imss_quota_rounding` does (AGENTS.md invariant 6).
//
//   · total_to_the_cent (default): the branches are added unrounded and the
//     side's total goes half-up to the cent, the figure before this key.
//   · per_branch_to_the_cent: each branch goes half-up to the cent first and
//     the total is their sum, as the sheet's columns add.
//
// A branch is settled over the paycheck's days; the SUA settles a month (a
// bimester for retirement and old age) per worker, so two fortnights can
// differ from it by a cent.
// The sources, quoted: src/ai/docs/payroll.md.
// ============================================================

/** The policy that decides how the quotas reach the cent. Its values are persisted: never rename them. */
export const IMSS_QUOTA_ROUNDING_POLICY = 'imss_quota_rounding';

export const IMSS_QUOTA_ROUNDINGS = ['total_to_the_cent', 'per_branch_to_the_cent'] as const;
export type ImssQuotaRounding = (typeof IMSS_QUOTA_ROUNDINGS)[number];

/** The branches of one side and their total, as the rule states them. */
export interface SettledBranches {
  total: Decimal;
  /** Each branch as stated: to the cent by branch, else unrounded. */
  branches: Record<string, number>;
  /** «Branches (<rule>): <branch> <amount>, … = <total>», for the calculation notes. */
  note: string;
}

const toCent = (d: Decimal): Decimal => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** Takes the unrounded branches of one side to the cent by the entity's rule. */
export function settleBranches(raw: Record<string, Decimal>, rule: ImssQuotaRounding): SettledBranches {
  const entries = Object.entries(raw);
  const byBranch = rule === 'per_branch_to_the_cent';
  const stated = entries.map(([k, v]) => [k, byBranch ? toCent(v) : v] as const);
  const unrounded = entries.reduce((sum, [, v]) => sum.plus(v), new Decimal(0));
  const total = byBranch ? stated.reduce((sum, [, v]) => sum.plus(v), new Decimal(0)) : toCent(unrounded);
  const list = stated.map(([k, v]) => `${k} ${v.toFixed(byBranch ? 2 : 4)}`).join(', ');
  return {
    total,
    branches: Object.fromEntries(stated.map(([k, v]) => [k, v.toNumber()])),
    note: byBranch
      ? `Branches (${rule}): ${list} = ${total.toFixed(2)}`
      : `Branches (${rule}): ${list} = ${unrounded.toFixed(4)} → ${total.toFixed(2)}`,
  };
}

/** Reads the rule of the entity. Closed on declaring, like `readOldAgeBandEdge`. */
export async function readImssQuotaRounding(
  ctx: { tenantId: string; entityId?: string },
  client?: pg.PoolClient
): Promise<ImssQuotaRounding> {
  const policy = await getPolicy(ctx, IMSS_QUOTA_ROUNDING_POLICY, client);
  const value = IMSS_QUOTA_ROUNDINGS.find((rule) => rule === policy.value);
  if (!value) {
    throw new AccountingError(
      'IMSS_QUOTA_ROUNDING_UNKNOWN',
      `The policy ${IMSS_QUOTA_ROUNDING_POLICY} is "${policy.value}" and this reader only knows ` +
        `${IMSS_QUOTA_ROUNDINGS.join(', ')}. Correct it in mnemosine pending.`
    );
  }
  return value;
}
