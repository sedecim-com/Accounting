import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { AccountingError, ConflictError } from '../../utils/errors.js';
import { JournalEntryType } from '../../types/index.js';
import type { JournalEntry } from '../../types/index.js';
import { minorUnitDecimalsSql } from '../fx/conversion.js';
import { getPolicy } from '../policy/policy-service.js';
import { importesDeclarados, naturDe, recalculoDelSat } from '../sat/anexo24/balanza-invariantes.js';
import { createJournalEntry } from './posting.js';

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
// calendar month, with the two functions `verificarRedondeo` uses. The file
// also declares each parent with its subaccounts; the census names the
// accounts that carry lines, and bringing them to the minor unit brings their
// parents with them.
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
 * Who writes this entry and how it is named: both persisted, never rename
 * them. The producer is on each line's `tags`, which no hand door and no REST
 * route writes; the reference is on the entry. No `source_type`: a person
 * prepared this entry, and segregation of duties weighs it as a hand entry.
 * The refusal of lines finer than the minor unit (MNE-001-862 part 2g) names
 * this entry as its exception by BOTH: the reference alone is free text.
 */
export const SUBCENT_ADJUSTMENT_PRODUCER = 'mnemosine/subcent-adjustment';
export const subcentAdjustmentReference = (entityId: string): string => `subcent-adjust:${entityId}`;

const CENT_DIFFERENCE_POLICY = 'fx_conversion_cent_difference';
const CENT_DIFFERENCE_VALUES = ['exchange_difference_line', 'largest_line'];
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

/**
 * Pure: from the monthly sums, ordered by account and month, to the accounts
 * that hold a fraction. Half a minor unit rounds away from zero, as the
 * Anexo 24 file declares an amount.
 */
export function buildSubcentCensus(rows: readonly AccountMonth[], decimals: number): SubcentFinding[] {
  const byAccount = new Map<string, AccountMonth[]>();
  for (const r of rows) {
    const months = byAccount.get(r.account_id);
    if (months) months.push(r);
    else byAccount.set(r.account_id, [r]);
  }

  const findings: SubcentFinding[] = [];
  for (const months of byAccount.values()) {
    const nature = naturDe(months[0].normal_balance);
    const unsquared: string[] = [];
    let balance = new Decimal(0);
    let lastFine = '';
    for (const m of months) {
      const ending = balance.plus(m.debit).minus(m.credit);
      const declared = importesDeclarados({
        account_id: m.account_id, num_cta: m.account_code, natur: nature,
        saldo_ini_mayor: balance.toFixed(SCALE), debe: m.debit, haber: m.credit, saldo_fin_mayor: ending.toFixed(SCALE),
        codigo_agrupador: null, natur_del_agrupador: null,
      });
      if (!recalculoDelSat(declared, nature).equals(declared.SaldoFin)) unsquared.push(m.month);
      if (m.fine) lastFine = m.month;
      balance = ending;
    }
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

/**
 * THE CENSUS. One statement: the posted lines of the entity summed by account
 * and month, kept for the accounts whose balance holds a fraction. It reads
 * through `idx_je_entity_status_date` and `idx_jel_entry`; nothing per account.
 */
export async function censusSubcentBalances(entityId: string, client?: pg.PoolClient): Promise<SubcentFinding[]> {
  const sql = `
    WITH monthly AS (
      SELECT l.account_id, to_char(je.entry_date, 'YYYY-MM') AS month,
             SUM(COALESCE(l.debit_amount, 0)) AS debit, SUM(COALESCE(l.credit_amount, 0)) AS credit,
             BOOL_OR(COALESCE(l.debit_amount, l.credit_amount, 0) <> ROUND(COALESCE(l.debit_amount, l.credit_amount, 0), e.decimals)) AS fine,
             e.decimals
        FROM (SELECT id, ${minorUnitDecimalsSql('functional_currency')} AS decimals FROM legal_entities WHERE id = $1) e
        JOIN journal_entries je ON je.entity_id = e.id AND je.status = 'posted'
        JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       GROUP BY l.account_id, to_char(je.entry_date, 'YYYY-MM'), e.decimals
    ), fractional AS (
      SELECT account_id FROM monthly GROUP BY account_id, decimals
      HAVING SUM(debit - credit) <> ROUND(SUM(debit - credit), decimals)
    )
    SELECT a.id AS account_id, a.code AS account_code, a.name AS account_name, a.normal_balance,
           m.month, m.debit::text AS debit, m.credit::text AS credit, m.fine, m.decimals
      FROM fractional f
      JOIN monthly m ON m.account_id = f.account_id
      JOIN accounts a ON a.id = f.account_id AND a.entity_id = $1
     ORDER BY a.code COLLATE "C", a.id, m.month`;
  type Row = AccountMonth & { decimals: number };
  const r = client ? await client.query<Row>(sql, [entityId]) : await query<Row>(sql, [entityId]);
  return r.rows.length === 0 ? [] : buildSubcentCensus(r.rows, Number(r.rows[0].decimals));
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
 * before the entry's own inserts, six when there is a cent to place; none per
 * account.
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

    const findings = await censusSubcentBalances(scope.entityId, client);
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

    const plan = planSubcentAdjustment(findings);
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
