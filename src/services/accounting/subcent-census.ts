import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { JournalEntryType } from '../../types/index.js';
import type { JournalEntry } from '../../types/index.js';
import { minorUnitDecimalsSql } from '../fx/conversion.js';
import { getPolicy } from '../policy/policy-service.js';
import { importesDeclarados, naturDe, recalculoDelSat, type Natur } from '../sat/anexo24/balanza-invariantes.js';
import { rollUpTrialBalanceRows, type AccountAncestry, type TrialBalanceReportRow } from '../reporting/report-service.js';
import { createJournalEntry, SUBCENT_ADJUSTMENT_PRODUCER, subcentAdjustmentReference } from './posting.js';

// ============================================================
// MNE-001-863 (#1066) · WHAT WAS POSTED WITH A FRACTION OF A CENT
//
// Since MNE-001-862 the engines post the functional currency at its minor
// unit. What was posted before at four decimals stays: an account that holds
// 570.7552 of January and 100.0058 of February declares 570.76 + 100.01 =
// 670.77 against a SaldoFin of 670.76, and the Anexo 24 trial balance of
// February is refused (`verificarRedondeo`).
//
// THE CENSUS reads and writes nothing: each account whose balance holds a
// fraction of the minor unit, the fraction, and the months whose trial
// balance does not square once rounded. One statement, whatever the number
// of accounts. A month is judged on the account's OWN posted figures of the
// calendar month, with the two functions `verificarRedondeo` uses.
//
// THE PARENTS (MNE-001-1026). The file also declares each parent with its
// subaccounts summed, and the SAT rounds the debit and the credit column
// APART. Subaccounts at +0.0040, +0.0040 and −0.0040 each square, while their
// parent declares 20.01 (20.0080) to the debit and 5.00 (5.0040) to the
// credit against an ending balance of 15.00 (15.0040). The adjustment cannot
// prevent that in its own month either: every line on a subaccount adds to
// one of the parent's two columns. So the census also names each parent and
// the months that only the roll-up breaks, summed by the trial balance's own
// roll-up (`rollUpTrialBalanceRows`). A month one of its subaccounts already
// fails is left to that subaccount.
//
// ONE SIDE (MNE-001-1165). Under the panel key `subcent_adjustment_side` =
// `one_side`, the draft puts the fractions below a parent its own month would
// break on the one side that squares it: 6130 at −5.0040 is credited 0.0060
// (to −5.01) instead of debited 0.0040. That takes some balances a cent past
// their nearest cent, so the entity asks for it; by default the census warns.
//
// THE ADJUSTMENT is ONE draft a person posts with `entry post`: a line per
// account for its fraction, and what the fractions do not cancel (whole
// cents, because the ledger balances) where the panel key
// `fx_conversion_cent_difference` says. Nothing posted is edited and no
// period is reopened: the months that already failed stay named by the
// trial balance check.
//
// IN WHICH PERIOD. The first regular period that still admits entries, not
// before the month of the last line finer than the minor unit: dated before
// such a line, the adjustment would break a month that squared (570.76 in
// January against a SaldoFin of 570.75).
//
// NEVER TWICE: one live draft per entity, found by its stored reference and
// its producer; the check and the insert run under a lock on the entity's row. Posted, the
// census is empty and a new request has nothing to adjust; reversed, the
// fractions are back and the census names them again.
// ============================================================

/**
 * Who writes this entry and how it is named: the engine declares both, as the
 * one exception of its refusal of lines finer than the minor unit
 * (MNE-001-862 part 2g). No `source_type`: a person prepared this entry, and
 * segregation of duties weighs it as a hand entry.
 */
export { SUBCENT_ADJUSTMENT_PRODUCER, subcentAdjustmentReference };

const CENT_DIFFERENCE_POLICY = 'fx_conversion_cent_difference';
const CENT_DIFFERENCE_VALUES = ['exchange_difference_line', 'largest_line'];
const SIDE_POLICY = 'subcent_adjustment_side';
const SIDE_VALUES = ['nearest_cent', 'one_side'];
/** The ledger's scale: DECIMAL(19,4). */
const SCALE = 4;

/** One account in one calendar month, as the census statement sums it. */
export interface AccountMonth {
  account_id: string;
  account_code: string;
  account_name: string;
  normal_balance: string;
  /** YYYY-MM. */
  month: string;
  debit: string;
  credit: string;
  /** The month holds a line finer than the minor unit. */
  fine: boolean;
}

export interface SubcentFinding {
  account_id: string;
  account_code: string;
  account_name: string;
  /** Debit-positive, at the ledger's four decimals. */
  balance: string;
  /** What the balance holds over its nearest minor unit, debit-positive. */
  fraction: string;
  /** The months whose rounded trial balance does not square for this account. */
  unsquared_months: string[];
  /** The last month with a line finer than the minor unit. */
  last_fine_month: string;
}

/** Opening plus debits minus credits equals the ending balance on the figures the file declares, as `verificarRedondeo` judges it. */
function squaresRounded(
  accountId: string, code: string, nature: Natur, beginning: Decimal.Value, debit: Decimal.Value, credit: Decimal.Value, ending: Decimal.Value
): boolean {
  const declared = importesDeclarados({
    account_id: accountId, num_cta: code, natur: nature,
    saldo_ini_mayor: new Decimal(beginning).toFixed(SCALE), debe: new Decimal(debit).toFixed(SCALE),
    haber: new Decimal(credit).toFixed(SCALE), saldo_fin_mayor: new Decimal(ending).toFixed(SCALE),
    codigo_agrupador: null, natur_del_agrupador: null,
  });
  return recalculoDelSat(declared, nature).equals(declared.SaldoFin);
}

/** The monthly sums grouped by account, each account's months in the order given. */
function byAccount(rows: readonly AccountMonth[]): AccountMonth[][] {
  const grouped = new Map<string, AccountMonth[]>();
  for (const r of rows) {
    const months = grouped.get(r.account_id);
    if (months) months.push(r);
    else grouped.set(r.account_id, [r]);
  }
  return [...grouped.values()];
}

/** One account's months, in order, judged on its own posted figures. */
function judgeOwnMonths(months: readonly AccountMonth[]): { balance: Decimal; unsquared: string[]; lastFine: string } {
  const nature = naturDe(months[0].normal_balance);
  const unsquared: string[] = [];
  let balance = new Decimal(0);
  let lastFine = '';
  for (const m of months) {
    const ending = balance.plus(m.debit).minus(m.credit);
    if (!squaresRounded(m.account_id, m.account_code, nature, balance, m.debit, m.credit, ending)) unsquared.push(m.month);
    if (m.fine) lastFine = m.month;
    balance = ending;
  }
  return { balance, unsquared, lastFine };
}

/**
 * Pure: from the monthly sums, ordered by account and month, to the accounts
 * that hold a fraction. Half a minor unit rounds away from zero, as the
 * Anexo 24 file declares an amount.
 */
export function buildSubcentCensus(rows: readonly AccountMonth[], decimals: number): SubcentFinding[] {
  const findings: SubcentFinding[] = [];
  for (const months of byAccount(rows)) {
    const { balance, unsquared, lastFine } = judgeOwnMonths(months);
    const fraction = balance.minus(balance.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP));
    if (fraction.isZero()) continue;
    findings.push({
      account_id: months[0].account_id,
      account_code: months[0].account_code,
      account_name: months[0].account_name,
      balance: balance.toFixed(SCALE),
      fraction: fraction.toFixed(SCALE),
      unsquared_months: unsquared,
      last_fine_month: lastFine,
    });
  }
  return findings;
}

/** An account the census statement returns: one with a line finer than the minor unit, or one above it. */
export interface CensusTreeAccount {
  account_id: string;
  parent_id: string | null;
  account_code: string;
  account_name: string;
  normal_balance: string;
}

/** A parent account the file declares with its subaccounts summed, and the months only that sum fails. */
export interface SubcentParentFinding {
  account_id: string;
  account_code: string;
  account_name: string;
  /** The months whose rolled-up figures do not square once rounded, though every account below squares. */
  unsquared_months: string[];
}

/**
 * Pure: the parents of `tree` whose rolled-up month does not square once
 * rounded while no account below fails that month on its own figures.
 * `rows` are the monthly sums of the accounts with a finer line. An account
 * whose lines are all whole cents adds whole cents to the four figures, which
 * changes no rounding, so it is not needed here.
 */
export function buildSubcentParents(rows: readonly AccountMonth[], tree: readonly CensusTreeAccount[]): SubcentParentFinding[] {
  const byId = new Map(tree.map((a) => [a.account_id, a]));
  // Strict ancestors inside the tree; a hand-edited `parent_id` cycle ends at the first repeat.
  const ancestry = new Map<string, AccountAncestry>();
  const below = new Map<string, string[]>();
  for (const a of tree) {
    const ancestors: string[] = [];
    const seen = new Set([a.account_id]);
    for (let p = a.parent_id; p && byId.has(p) && !seen.has(p); p = byId.get(p)!.parent_id) {
      ancestors.push(p);
      seen.add(p);
      // Each parent with every account under it, itself included: its own lines are judged too.
      const under = below.get(p);
      if (under) under.push(a.account_id);
      else below.set(p, [p, a.account_id]);
    }
    ancestry.set(a.account_id, { level: ancestors.length + 1, ancestors });
  }

  const byMonth = new Map<string, Map<string, AccountMonth>>();
  for (const r of rows) byMonth.set(r.month, (byMonth.get(r.month) ?? new Map<string, AccountMonth>()).set(r.account_id, r));
  // A month an account fails on its own figures is named by that account, not by its parents.
  const failedOwn = new Set(byAccount(rows).flatMap((months) => judgeOwnMonths(months).unsquared.map((m) => `${months[0].account_id} ${m}`)));

  const balance = new Map<string, Decimal>();
  const unsquared = new Map<string, string[]>();
  for (const month of [...byMonth.keys()].sort()) {
    const moved = byMonth.get(month)!;
    const own: TrialBalanceReportRow[] = tree.map((a) => {
      const m = moved.get(a.account_id);
      const beginning = balance.get(a.account_id) ?? new Decimal(0);
      const ending = beginning.plus(m?.debit ?? 0).minus(m?.credit ?? 0);
      balance.set(a.account_id, ending);
      return {
        account_id: a.account_id, account_code: a.account_code, account_name: a.account_name, account_type: '',
        debit_total: m?.debit ?? '0', credit_total: m?.credit ?? '0',
        beginning_balance: beginning.toFixed(SCALE), final_balance: ending.toFixed(SCALE), ending_balance: ending.toFixed(SCALE),
      };
    });
    for (const r of rollUpTrialBalanceRows(own, ancestry)) {
      const members = below.get(r.account_id);
      if (!members) continue;
      const a = byId.get(r.account_id)!;
      if (squaresRounded(a.account_id, a.account_code, naturDe(a.normal_balance), r.beginning_balance!, r.debit_total, r.credit_total, r.final_balance!)) continue;
      if (members.some((id) => failedOwn.has(`${id} ${month}`))) continue;
      unsquared.set(a.account_id, [...(unsquared.get(a.account_id) ?? []), month]);
    }
  }
  return tree
    .filter((a) => unsquared.has(a.account_id))
    .map((a) => ({ account_id: a.account_id, account_code: a.account_code, account_name: a.account_name, unsquared_months: unsquared.get(a.account_id)! }));
}

/**
 * THE CENSUS. One statement: the posted lines of the entity summed by account
 * and month, kept for the accounts with a line finer than the minor unit (the
 * only ones whose balance can hold a fraction), and every account above them.
 * It reads through `idx_je_entity_status_date` and `idx_jel_entry`; nothing
 * per account.
 */
async function censusRows(entityId: string, client?: pg.PoolClient): Promise<{ rows: AccountMonth[]; tree: CensusTreeAccount[]; decimals: number }> {
  const sql = `
    WITH RECURSIVE monthly AS (
      SELECT l.account_id, to_char(je.entry_date, 'YYYY-MM') AS month,
             SUM(COALESCE(l.debit_amount, 0)) AS debit, SUM(COALESCE(l.credit_amount, 0)) AS credit,
             BOOL_OR(COALESCE(l.debit_amount, l.credit_amount, 0) <> ROUND(COALESCE(l.debit_amount, l.credit_amount, 0), e.decimals)) AS fine,
             e.decimals
        FROM (SELECT id, ${minorUnitDecimalsSql('functional_currency')} AS decimals FROM legal_entities WHERE id = $1) e
        JOIN journal_entries je ON je.entity_id = e.id AND je.status = 'posted'
        JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       GROUP BY l.account_id, to_char(je.entry_date, 'YYYY-MM'), e.decimals
    ), fine_accounts AS (
      SELECT account_id FROM monthly GROUP BY account_id HAVING BOOL_OR(fine)
    ), tree AS (
      -- UNION, not UNION ALL: a hand-edited parent_id cycle repeats a row and ends the recursion.
      SELECT account_id AS id FROM fine_accounts
      UNION
      SELECT a.parent_id FROM tree t JOIN accounts a ON a.id = t.id AND a.entity_id = $1 WHERE a.parent_id IS NOT NULL
    )
    SELECT a.id AS account_id, a.parent_id, a.code AS account_code, a.name AS account_name, a.normal_balance,
           m.month, m.debit::text AS debit, m.credit::text AS credit, m.fine, m.decimals
      FROM tree t
      JOIN accounts a ON a.id = t.id AND a.entity_id = $1
      LEFT JOIN fine_accounts f ON f.account_id = a.id
      LEFT JOIN monthly m ON m.account_id = f.account_id
     ORDER BY a.code COLLATE "C", a.id, m.month`;
  type Row = CensusTreeAccount & { month: string | null; debit: string; credit: string; fine: boolean; decimals: number | null };
  const r = client ? await client.query<Row>(sql, [entityId]) : await query<Row>(sql, [entityId]);
  const rows = r.rows.filter((x): x is Row & { month: string } => x.month !== null);
  const tree = [...new Map(r.rows.map((x) => [x.account_id, {
    account_id: x.account_id, parent_id: x.parent_id, account_code: x.account_code, account_name: x.account_name, normal_balance: x.normal_balance,
  }])).values()];
  return { rows, tree, decimals: Number(rows[0]?.decimals ?? 0) };
}

/** The accounts whose balance holds a fraction: what the adjustment takes out. */
export async function censusSubcentBalances(entityId: string, client?: pg.PoolClient): Promise<SubcentFinding[]> {
  const { rows, decimals } = await censusRows(entityId, client);
  return rows.length === 0 ? [] : buildSubcentCensus(rows, decimals);
}

/**
 * What `ledger subcent list` names, from the same one statement: the accounts
 * that hold a fraction, and the parents whose rolled-up months only the file's
 * rounding breaks. The adjustment posts on the first, never on the second.
 */
export async function censusSubcentWithParents(
  entityId: string,
  client?: pg.PoolClient
): Promise<{ accounts: SubcentFinding[]; parents: SubcentParentFinding[] }> {
  const { rows, tree, decimals } = await censusRows(entityId, client);
  if (rows.length === 0) return { accounts: [], parents: [] };
  return { accounts: buildSubcentCensus(rows, decimals), parents: buildSubcentParents(rows, tree) };
}

export interface SubcentAdjustmentLine {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
}

export interface SubcentAdjustmentPlan {
  /** One line per account, in the order of the census. */
  lines: SubcentAdjustmentLine[];
  /** What those lines do not cancel, always whole minor units; null when they cancel. */
  counter: { side: 'debit' | 'credit'; amount: string; largestAccountId: string } | null;
}

/** Pure: the lines that take each fraction out, and what is left for the panel key's account. */
export function planSubcentAdjustment(findings: readonly SubcentFinding[]): SubcentAdjustmentPlan {
  let left = new Decimal(0);
  let largest: SubcentFinding | undefined;
  const lines = findings.map((x) => {
    const fraction = new Decimal(x.fraction);
    left = left.plus(fraction);
    if (!largest || fraction.abs().greaterThan(new Decimal(largest.fraction).abs())) largest = x;
    const amount = fraction.abs().toFixed(SCALE);
    return {
      account_id: x.account_id,
      debit_amount: fraction.isNegative() ? amount : null,
      credit_amount: fraction.isNegative() ? null : amount,
    };
  });
  return {
    lines,
    counter: left.isZero() || !largest
      ? null
      : { side: left.isNegative() ? 'credit' : 'debit', amount: left.abs().toFixed(SCALE), largestAccountId: largest.account_id },
  };
}

/** The monthly sums as they stand once the fractions of `findings` are posted in `month`. */
function withFractionsTakenOut(rows: readonly AccountMonth[], findings: readonly SubcentFinding[], month: string): AccountMonth[] {
  const taken = new Map(findings.map((x) => [x.account_id, new Decimal(x.fraction)]));
  return byAccount(rows).flatMap((months) => {
    const fraction = taken.get(months[0].account_id);
    if (!fraction) return months;
    const same = months.find((m) => m.month === month) ?? { ...months[0], month, debit: '0', credit: '0', fine: true };
    const adjusted = {
      ...same,
      debit: new Decimal(same.debit).plus(fraction.isNegative() ? fraction.abs() : 0).toFixed(SCALE),
      credit: new Decimal(same.credit).plus(fraction.isNegative() ? 0 : fraction).toFixed(SCALE),
    };
    return [...months.filter((m) => m.month !== month), adjusted].sort((a, b) => (a.month < b.month ? -1 : 1));
  });
}

/** The parents the adjustment's own month would leave broken, by the census's own judgement. */
function brokenByTheAdjustment(
  rows: readonly AccountMonth[], tree: readonly CensusTreeAccount[], findings: readonly SubcentFinding[], month: string
): string[] {
  return buildSubcentParents(withFractionsTakenOut(rows, findings, month), tree)
    .filter((p) => p.unsquared_months.includes(month))
    .map((p) => p.account_id);
}

/**
 * Pure (MNE-001-1165): the same findings with the fractions below each parent
 * that `month` would break moved to one side, the one that squares it; when
 * both do, the one that takes fewer accounts past their nearest cent. The
 * highest broken parent goes first, because the ones below it square with it.
 * A parent neither side squares, because its month already holds fractions on
 * both, keeps the nearest cents and stays named by the census.
 */
export function fractionsOnOneSide(
  rows: readonly AccountMonth[], tree: readonly CensusTreeAccount[], findings: readonly SubcentFinding[], month: string, decimals: number
): SubcentFinding[] {
  const unit = new Decimal(10).pow(-decimals);
  const parentOf = new Map(tree.map((a) => [a.account_id, a.parent_id]));
  const isUnder = (id: string, ancestor: string): boolean => {
    const seen = new Set([id]);
    for (let p = parentOf.get(id); p && !seen.has(p); p = parentOf.get(p)) {
      if (p === ancestor) return true;
      seen.add(p);
    }
    return false;
  };
  const squares = (placed: readonly SubcentFinding[], top: string): boolean =>
    !brokenByTheAdjustment(rows, tree, placed, month).some((id) => id === top || isUnder(id, top)) &&
    !byAccount(withFractionsTakenOut(rows, placed, month))
      .some((months) => isUnder(months[0].account_id, top) && judgeOwnMonths(months).unsquared.includes(month));

  let placed = [...findings];
  const tried = new Set<string>();
  for (;;) {
    const broken = brokenByTheAdjustment(rows, tree, placed, month).filter((id) => !tried.has(id));
    const top = broken.find((id) => !broken.some((other) => isUnder(id, other)));
    if (!top) return placed;
    tried.add(top);
    const options = [1, -1].map((side) => {
      let moved = 0;
      const lines = findings.map((x, i) => {
        if (!isUnder(x.account_id, top)) return placed[i];
        const fraction = new Decimal(x.fraction);
        if (fraction.isNegative() === (side < 0)) return x;
        moved += 1;
        return { ...x, fraction: fraction.plus(unit.times(side)).toFixed(SCALE) };
      });
      return { lines, moved };
    }).filter(({ lines }) => squares(lines, top)).sort((a, b) => a.moved - b.moved);
    if (options[0]) placed = options[0].lines;
  }
}

/** Whether the entity asked for the fractions on one side; any other value of the key fails closed. */
async function asksForOneSide(client: pg.PoolClient, scope: { tenantId: string; entityId: string }): Promise<boolean> {
  const { value } = await getPolicy(scope, SIDE_POLICY, client);
  if (!SIDE_VALUES.includes(value)) {
    throw new AccountingError('FX_POLITICA_DESCONOCIDA', {
      key: 'error.FX_POLITICA_DESCONOCIDA.policy', params: { policy: SIDE_POLICY, value, known: SIDE_VALUES.join(', ') },
    });
  }
  return value === 'one_side';
}

/** The account of the cent the fractions do not cancel, as the panel key says; any other value fails closed. */
async function counterAccount(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  counter: NonNullable<SubcentAdjustmentPlan['counter']>
): Promise<string> {
  const policy = await getPolicy(scope, CENT_DIFFERENCE_POLICY, client);
  if (policy.value === 'largest_line') return counter.largestAccountId;
  if (policy.value !== 'exchange_difference_line') {
    throw new AccountingError('FX_POLITICA_DESCONOCIDA', {
      key: 'error.FX_POLITICA_DESCONOCIDA.policy',
      params: { policy: CENT_DIFFERENCE_POLICY, value: policy.value, known: CENT_DIFFERENCE_VALUES.join(', ') },
    });
  }
  // As a converted document's cent (ar-ap-posting.ts): a credit is a gain, a debit a loss.
  const role = counter.side === 'credit' ? 'utilidad_cambiaria' : 'perdida_cambiaria';
  const r = await client.query<{ account_id: string }>(
    'SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = $2 AND qualifier IS NULL',
    [scope.entityId, role]
  );
  if (!r.rows[0]) throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.unmapped', params: { role } });
  return r.rows[0].account_id;
}

/**
 * THE DOOR THAT WRITES: one draft, never a posted entry. Four statements
 * before the entry's own inserts, one more when its month would break a parent
 * and two more when there is a cent to place; none per account.
 */
export async function draftSubcentAdjustment(
  scope: { tenantId: string; entityId: string },
  userId: string
): Promise<{ entry: JournalEntry; findings: SubcentFinding[]; period: string; date: string }> {
  const reference = subcentAdjustmentReference(scope.entityId);
  return withTransaction(async (client) => {
    // The lock serializes two requests: the second finds the first's draft.
    const locked = await client.query(
      'SELECT id FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [scope.entityId, scope.tenantId]
    );
    if (locked.rowCount !== 1) throw new ConflictError({ key: 'ledger.ledger.subcent.entity_unknown' });
    // By its reference AND its producer: a reference is free text a hand entry can carry, a line's
    // `tags` are not.
    const live = await client.query<{ entry_number: string }>(
      `SELECT je.entry_number FROM journal_entries je
        WHERE je.entity_id = $1 AND je.reference = $2 AND je.status IN ('draft', 'pending_approval', 'approved')
          AND EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.journal_entry_id = je.id AND l.tags->>'producer' = $3)
        ORDER BY je.created_at LIMIT 1`,
      [scope.entityId, reference, SUBCENT_ADJUSTMENT_PRODUCER]
    );
    if (live.rows[0]) {
      throw new ConflictError({ key: 'ledger.ledger.subcent.draft_pending', params: { entry: live.rows[0].entry_number } });
    }

    const { rows, tree, decimals } = await censusRows(scope.entityId, client);
    const findings = buildSubcentCensus(rows, decimals);
    if (findings.length === 0) throw new ConflictError({ key: 'ledger.ledger.subcent.nothing_to_adjust' });

    const from = findings.reduce((last, x) => (x.last_fine_month > last ? x.last_fine_month : last), '');
    const period = await client.query<{ id: string; period_name: string; end_date: string }>(
      `SELECT id, period_name, end_date::text AS end_date FROM fiscal_periods
        WHERE entity_id = $1 AND period_type = 'regular' AND status NOT IN ('hard_close', 'locked')
          AND end_date >= $2::date
        ORDER BY start_date LIMIT 1`,
      [scope.entityId, `${from}-01`]
    );
    const target = period.rows[0];
    if (!target) throw new ConflictError({ key: 'ledger.ledger.subcent.no_open_period', params: { month: from } });

    // Asked only when the answer changes something: a month that squares keeps the nearest cents.
    const month = target.end_date.slice(0, 7);
    const oneSide = brokenByTheAdjustment(rows, tree, findings, month).length > 0 && await asksForOneSide(client, scope);
    const plan = planSubcentAdjustment(oneSide ? fractionsOnOneSide(rows, tree, findings, month, decimals) : findings);
    const tags = { producer: SUBCENT_ADJUSTMENT_PRODUCER };
    const lines = plan.lines.map((l) => ({ ...l, description: 'Balance brought to the minor unit', tags }));
    if (plan.counter) {
      lines.push({
        account_id: await counterAccount(client, scope, plan.counter),
        debit_amount: plan.counter.side === 'debit' ? plan.counter.amount : null,
        credit_amount: plan.counter.side === 'credit' ? plan.counter.amount : null,
        description: 'What the fractions do not cancel',
        tags,
      });
    }
    // The period's last day: an adjusting entry is dated at the end of its period.
    const entry = await createJournalEntry(
      scope.entityId,
      target.end_date,
      JournalEntryType.ADJUSTING,
      `Sub-cent adjustment: ${findings.length} account(s) brought to the minor unit`,
      lines,
      userId,
      { reference, client, fiscalPeriodId: target.id }
    );
    return { entry, findings, period: target.period_name, date: target.end_date };
  });
}
