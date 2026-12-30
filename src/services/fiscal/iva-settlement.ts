import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { entityScope } from '../../database/scope.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { createDraft, type DraftPayload } from '../../ai/draft-service.js';
import { entryStands } from '../accruals/prepaid-service.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { PARKED_WITHHELD_VAT_ROLE } from '../accounting/withheld-vat-parking.js';
import { filedReturnInForce } from './filed-returns.js';
import { buildIvaWorkpaper, type IvaSettlement } from './iva-workpaper.js';
import { IVA_SETTLEMENT_PRODUCER, ivaSettlementReference } from './iva-settlement-link.js';

// ============================================================
// MNE-001-915 (#308, #1321 part 1) · THE MONTH'S IVA DETERMINATION, AS A DRAFT
//
// LIVA art. 5o.-D, quoted from the official text in the registry manual of
// the agent's corpus: the tax is computed per calendar month, and
// the monthly payment is the difference between the tax on the month's
// activities and the creditable amounts, less the tax withheld in the month;
// art. 6o.: a balance in favour is credited against the following months.
// The IVA paper computes that difference and the ledger never settled it:
// 2120 and 1130 kept growing, and a hand-made entry made both tie-outs of the
// paper warn every month.
//
// THE PLAN reads the month's paper and writes nothing. Each line of its
// settlement that adds to or subtracts from the result goes to its role, at
// the cent («cents», what the ledger holds), on the accounts of the roles the
// seed maps: the IVA charged out of 2120, the IVA credited out of 1130 (with a
// proportion, only the credited share: the rest is the close draft's, decision
// review #1516), the IVA customers withheld out of 1146, the earlier balance
// credited out of 1131, the IVA withheld to vendors that the payment parked
// (MNE-001-909) out of 1137 instead of 1130, and the result into the IVA payable, 2122, or, when
// negative, the balance in favour, 1131. With 16,000.00 charged and 9,600.00 creditable:
// DR 2120 16,000.00 · CR 1130 9,600.00 · CR 2122 6,400.00. A paper blocked by
// a finding proposes nothing.
//
// THE DATE is the panel key `tax_settlement_entry_date`: `month_end` (the
// default) dates it the month's last day, so the liability stays in the month
// that caused it (NIF A-1 cap. 20, accrual); `filing_date` dates it the day
// the return in force for the month was filed (`filing record`), and without
// one it is refused. The period of that day must be open: nothing is reopened.
//
// THE DRAFT is ONE per entity and month for `mnemosine review`; the system
// never posts it (owner rule of 21 Dec 2026: an entry an engine drafts always
// needs a person to post it). Approved, its entry carries the source type the
// paper leaves out of its tie-outs (iva-settlement-link.ts).
//
// NEVER TWICE: the entity's row is locked; a draft of the month awaiting
// review refuses a second, and so does one posted and not reversed.
//
// Part 2 (release 1.1) is the payment of the IVA, of the provisional ISR
// (account 1147) and of the withholdings, against the bank.
// ============================================================

/** The panel key. Its values are persisted: never rename them. */
export const TAX_SETTLEMENT_ENTRY_DATE_KEY = 'tax_settlement_entry_date';

export type TaxSettlementEntryDate = 'month_end' | 'filing_date';

/** The reader of `tax_settlement_entry_date`: any value but `filing_date` reads as the default. */
export async function readTaxSettlementEntryDate(
  ctx: PolicyContext,
  client: pg.PoolClient
): Promise<{ key: string; value: TaxSettlementEntryDate; defined: boolean }> {
  const p = await getPolicy(ctx, TAX_SETTLEMENT_ENTRY_DATE_KEY, client);
  return { key: p.key, value: p.value === 'filing_date' ? 'filing_date' : 'month_end', defined: p.defined };
}

/** The roles the determination moves, in the order its lines are written. */
export const SETTLEMENT_ROLES = [
  'iva_trasladado', 'iva_acreditable', PARKED_WITHHELD_VAT_ROLE, 'iva_retenido_a_favor', 'iva_a_favor', 'iva_por_pagar',
] as const;
export type SettlementRole = (typeof SETTLEMENT_ROLES)[number];

export interface SettlementLine {
  role: SettlementRole;
  /** At the cent; exactly one of the two is above zero. */
  debit: string;
  credit: string;
}

/** The role a settlement line that adds or subtracts settles. Shown-only lines (sign 0) settle nothing. */
function roleOfLine(key: string): Exclude<SettlementRole, 'iva_por_pagar' | typeof PARKED_WITHHELD_VAT_ROLE> {
  if (key.startsWith('charged.') && key.endsWith('.iva')) return 'iva_trasladado';
  if ((key.startsWith('creditable.') && key.endsWith('.iva')) || key === 'creditable.prorated') return 'iva_acreditable';
  if (key === 'withheld_by_customers') return 'iva_retenido_a_favor';
  if (key === 'prior_balance_in_favor') return 'iva_a_favor';
  // A new line of `settleIva` must say where it goes before it can be posted.
  throw new Error(`The IVA settlement line "${key}" has no role: map it in iva-settlement.ts before posting it`);
}

/**
 * The entry that settles a paper's result, debit-positive per role and at the
 * cent: the lines of `settleIva` that add (sign 1) or subtract (sign −1), and
 * the result to the IVA payable or the balance in favour. Balanced
 * by construction, since the result is the signed sum of those lines.
 *
 * `parked` is the part of the creditable figure the ledger holds in 1137
 * (`parkedVatSettled`): it is inside the creditable lines, so it moves between
 * the two accounts and leaves the result alone. It leaves 1137 whole even with
 * a proportion, because the close draft takes the share not credited out of 1130.
 */
export function settlementLines(settlement: IvaSettlement, parked: Decimal.Value = 0): SettlementLine[] {
  const net = new Map<SettlementRole, Decimal>();
  const add = (role: SettlementRole, amount: Decimal.Value): void => {
    net.set(role, (net.get(role) ?? new Decimal(0)).plus(amount));
  };
  for (const line of settlement.lines) {
    if (line.sign === 0) continue;
    add(roleOfLine(line.key), new Decimal(line.cents).times(line.sign));
  }
  const fromParked = new Decimal(parked).toDecimalPlaces(2);
  add('iva_acreditable', fromParked);
  add(PARKED_WITHHELD_VAT_ROLE, fromParked.negated());
  const result = new Decimal(settlement.resultCents);
  if (result.isPositive()) add('iva_por_pagar', result.negated());
  else add('iva_a_favor', result.negated());
  return SETTLEMENT_ROLES.flatMap((role) => {
    const amount = net.get(role) ?? new Decimal(0);
    if (amount.isZero()) return [];
    return [{
      role,
      debit: amount.isPositive() ? amount.toFixed(2) : '0.00',
      credit: amount.isNegative() ? amount.negated().toFixed(2) : '0.00',
    }];
  });
}

export interface IvaSettlementPlan {
  month: string;
  date: string;
  entryDate: { key: string; value: TaxSettlementEntryDate; defined: boolean };
  /** The return in force for the month, when `filing_date` dated the entry with it. */
  filedReturn: { acknowledgement: string; filedOn: string } | null;
  rounding: string;
  /** The paper's result at the cent (what posts) and rounded to the unit (what is declared). Positive: payable. */
  resultCents: string;
  resultWhole: string;
  lines: Array<SettlementLine & { accountCode: string }>;
  payload: DraftPayload;
}

type Scope = { tenantId: string; entityId: string };

type Refusal = 'month_unreadable' | 'draft_pending' | 'already_posted' | 'blocked' | 'nothing_to_settle' | 'not_filed' | 'period_not_open' | 'entity_unknown';
const refuse = (key: Refusal, params: Record<string, string | number> = {}): never => {
  throw new ConflictError({ key: `fiscal.iva_settlement.${key}`, params });
};

const ROLE_DESCRIPTION: Record<SettlementRole, string> = {
  iva_trasladado: 'IVA charged of the month',
  iva_acreditable: 'IVA credited in the month',
  [PARKED_WITHHELD_VAT_ROLE]: 'IVA withheld to vendors and remitted, credited in the month',
  iva_retenido_a_favor: 'IVA customers withheld in the month',
  iva_a_favor: 'IVA balance in favour',
  iva_por_pagar: 'IVA payable of the month',
};

/** THE PLAN, and the dry run: reads, refuses what the draft would refuse, writes nothing. */
export async function planIvaSettlement(scope: Scope, month: string, client?: pg.PoolClient): Promise<IvaSettlementPlan> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) refuse('month_unreadable', { value: month });
  const work = async (c: pg.PoolClient): Promise<IvaSettlementPlan> => {
    const reference = ivaSettlementReference(month);
    const earlier = await c.query<{ id: string; status: string; entry: string | null }>(
      `SELECT d.id, d.status, je.entry_number AS entry
         FROM ai_drafts d
         LEFT JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
        WHERE d.tenant_id = $1 AND d.entity_id = $2 AND d.ai_model = $3 AND d.payload->>'reference' = $4
          AND (d.status = 'pending_review'
               OR (d.status = 'approved' AND ${entryStands('je')}))
        ORDER BY d.created_at LIMIT 1`,
      [scope.tenantId, scope.entityId, IVA_SETTLEMENT_PRODUCER, reference]
    );
    const prior = earlier.rows[0];
    if (prior?.status === 'pending_review') refuse('draft_pending', { draft: prior.id, month });
    if (prior) refuse('already_posted', { entry: prior.entry ?? '—', month });

    const [year, mm] = month.split('-').map(Number);
    const paper = await buildIvaWorkpaper({ ...scope, year, month: mm, client: c });
    if (!paper.settlement) return refuse('blocked', { month, codes: paper.blockedBy.join(', ') });
    const lines = settlementLines(paper.settlement, paper.parkedVatSettled);
    if (lines.length === 0) return refuse('nothing_to_settle', { month });

    const entryDate = await readTaxSettlementEntryDate(scope, c);
    let date = new Date(Date.UTC(year, mm, 0)).toISOString().slice(0, 10);
    let filedReturn: IvaSettlementPlan['filedReturn'] = null;
    if (entryDate.value === 'filing_date') {
      const filed = await filedReturnInForce(entityScope(scope.tenantId, scope.entityId), 'iva_monthly', month, c);
      if (!filed) return refuse('not_filed', { month, key: entryDate.key });
      filedReturn = { acknowledgement: filed.acknowledgementNumber, filedOn: filed.filedOn };
      date = filed.filedOn;
    }
    const period = await c.query<{ period_name: string; status: string }>(
      `SELECT period_name, status FROM fiscal_periods
        WHERE entity_id = $1 AND period_type = 'regular' AND $2::date BETWEEN start_date AND end_date`,
      [scope.entityId, date]
    );
    if (period.rows[0]?.status !== 'open') {
      refuse('period_not_open', { date, period: period.rows[0]?.period_name ?? '—', status: period.rows[0]?.status ?? 'missing' });
    }
    const roles = await c.query<{ role: SettlementRole; code: string }>(
      `SELECT ar.role, a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
        WHERE ar.tenant_id = $1 AND ar.entity_id = $2 AND ar.qualifier IS NULL AND ar.role = ANY($3::text[])`,
      [scope.tenantId, scope.entityId, [...new Set(lines.map((l) => l.role))]]
    );
    const codeOf = new Map(roles.rows.map((r) => [r.role, r.code]));
    const coded = lines.map((l) => {
      const accountCode = codeOf.get(l.role);
      if (!accountCode) {
        throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role: l.role } });
      }
      return { ...l, accountCode };
    });
    const { resultCents, resultWhole } = paper.settlement;
    return {
      month, date, entryDate, filedReturn, rounding: paper.rounding.value, resultCents, resultWhole, lines: coded,
      payload: {
        entry_date: date,
        description: `IVA determination of ${month} (LIVA art. 5o.-D)`,
        reference,
        lines: coded.map((l) => ({
          account_code: l.accountCode,
          ...(new Decimal(l.debit).isZero() ? { credit: Number(l.credit) } : { debit: Number(l.debit) }),
          description: ROLE_DESCRIPTION[l.role],
        })),
      },
    };
  };
  return client ? work(client) : withTransaction(work);
}

/**
 * THE DOOR THAT WRITES: one draft for `mnemosine review`, never an entry. The
 * lock on the entity's row serializes two requests; the second finds the
 * first's draft and is refused.
 */
export async function draftIvaSettlement(scope: Scope, month: string): Promise<{ draftId: string; plan: IvaSettlementPlan }> {
  return withTransaction(async (client) => {
    const locked = await client.query('SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [scope.entityId, scope.tenantId]);
    if (locked.rowCount !== 1) refuse('entity_unknown');
    const plan = await planIvaSettlement(scope, month, client);
    const result = new Decimal(plan.resultCents);
    const draft = await createDraft(
      scope,
      {
        payload: plan.payload,
        // The figures are the IVA paper's and the date the administrator's: nothing here is a guess.
        confidence: 1,
        reasoning:
          `IVA paper of ${plan.month}: ${result.isNegative() ? `balance in favour ${result.negated().toFixed(2)}` : `payable ${result.toFixed(2)}`} ` +
          `at the cent (${plan.resultWhole} in whole pesos, rounding ${plan.rounding}); ` +
          plan.lines.map((l) => `${l.role} ${l.accountCode} ${new Decimal(l.debit).isZero() ? `CR ${l.credit}` : `DR ${l.debit}`}`).join(', ') +
          `; dated ${plan.date} by ${plan.entryDate.key} = ${plan.entryDate.value}` +
          (plan.filedReturn ? ` (return ${plan.filedReturn.acknowledgement})` : '') + '.',
        model: IVA_SETTLEMENT_PRODUCER,
        userRequest: `filing post --form iva --period ${plan.month}`,
      },
      client
    );
    return { draftId: draft.id, plan };
  });
}
