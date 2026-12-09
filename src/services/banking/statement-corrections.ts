import type pg from 'pg';
import type { TranslationKey } from '../../i18n/index.js';
import { ConflictError, textIn } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import type { LineaLeida } from './parsers/tipos.js';

// ============================================================
// A BANK'S CORRECTION OF ITS OWN RECORD (MNE-001-1155, #124 J1·13)
//
// An OFX line with `CORRECTACTION` REPLACE or DELETE names with
// `CORRECTFITID` the FITID it corrects (the acceptance's reading of the OFX
// specification, not yet checked against its official text). It is not one
// more movement: kept as a line, the wrong movement and its correction both
// enter and the statement no longer ties to its balance.
//
// WHERE THE TARGET IS DECIDES WHAT HAPPENS.
//   · In the same file: that line is dropped; a REPLACE enters in its place,
//     a DELETE leaves neither.
//   · Already stored and not reconciled: the row is rewritten in place (the
//     REPLACE's values and FITID) or deleted, with a guarded write and an
//     audit row that keeps what it said.
//   · Already stored and reconciled: the whole file is refused by key, naming
//     the FITID. Skipping only the correction would lose it for good: the same
//     file is then refused by its sha256.
//   · Nowhere: warned; a REPLACE enters as a movement of its own, a DELETE
//     does not.
//
// A correction whose OWN FITID is already stored was applied by an earlier
// import: it stays a plain line (the importer skips it by that FITID) and the
// original, if the file repeats it, does not come back.
// ============================================================

export interface StoredCorrectionTarget {
  id: string;
  fitid: string;
  statementId: string | null;
  amount: string;
  date: string;
  description: string;
  /** A live match, a reconciling item, a cleared check, or `is_matched`. */
  reconciled: boolean;
  /** Any match row, live or undone: its NOT NULL foreign key protects the row. */
  history: boolean;
}

export interface StoredCorrection {
  /** The line of the file, for the messages. */
  line: number;
  action: 'REPLACE' | 'DELETE';
  target: StoredCorrectionTarget;
  replacement: LineaLeida;
}

export interface CorrectionPlan {
  /** What enters as lines of this statement. */
  lines: LineaLeida[];
  /** What is applied to rows already stored. */
  stored: StoredCorrection[];
  warnings: string[];
}

/**
 * The stored rows a file's corrections may touch: their targets and their own
 * FITIDs, in one query, scoped to the account and the entity inside the SQL.
 */
export async function findCorrectionTargets(
  client: pg.PoolClient,
  entityId: string,
  bankAccountId: string,
  lines: LineaLeida[]
): Promise<Map<string, StoredCorrectionTarget>> {
  const fitids = lines.flatMap((l) => (l.correction ? [l.correction.target, ...(l.referencia ? [l.referencia] : [])] : []));
  if (fitids.length === 0) return new Map();
  const r = await client.query<{
    id: string; fitid: string; statement_id: string | null; amount: string; date: string;
    description: string | null; reconciled: boolean; history: boolean;
  }>(
    `SELECT bt.id, bt.bank_transaction_id AS fitid, bt.statement_id, bt.amount::text AS amount,
            bt.transaction_date::text AS date, bt.description,
            ${RECONCILED} AS reconciled, ${HISTORY} AS history
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id
      WHERE bt.bank_account_id = $1 AND ba.entity_id = $2
        AND bt.bank_transaction_id = ANY($3::text[])`,
    [bankAccountId, entityId, [...new Set(fitids)]]
  );
  return new Map(
    r.rows.map((x) => [
      x.fitid,
      {
        id: x.id, fitid: x.fitid, statementId: x.statement_id, amount: x.amount, date: x.date,
        description: x.description ?? '', reconciled: x.reconciled, history: x.history,
      },
    ])
  );
}

/** What enters, what is applied to stored rows, and what is said. Pure. */
export function planCorrections(lines: LineaLeida[], storedRows: Map<string, StoredCorrectionTarget>): CorrectionPlan {
  const stored = new Map(storedRows);
  const dropped = new Set<number>();
  const applied: StoredCorrection[] = [];
  const warnings: string[] = [];
  const indexOf = new Map<string, number>();
  lines.forEach((l, i) => {
    if (l.referencia && !indexOf.has(l.referencia)) indexOf.set(l.referencia, i);
  });

  lines.forEach((l, i) => {
    if (!l.correction) return;
    const { action, target } = l.correction;
    const line = lineOf(l, i);
    const inFile = indexOf.get(target);
    if (inFile !== undefined && inFile !== i) dropped.add(inFile);
    if (l.referencia && stored.has(l.referencia)) return;

    const row = stored.get(target);
    if (row) {
      if (row.reconciled || (action === 'DELETE' && row.history)) {
        throw new ConflictError({
          key: 'error.RESOURCE_ALREADY_EXISTS.bank_ofx.correction_reconciled',
          params: { line, action, fitid: target, statement: row.statementId ?? 'none', reason: row.reconciled ? 'reconciled' : 'history' },
        });
      }
      dropped.add(i);
      stored.delete(target);
      applied.push({ line, action, target: row, replacement: l });
      warnings.push(say('bank.ofx.correction_applied', { line, action, fitid: target, where: 'stored', statement: row.statementId ?? 'none' }));
      return;
    }
    if (action === 'DELETE') dropped.add(i);
    warnings.push(
      inFile !== undefined && inFile !== i
        ? say('bank.ofx.correction_applied', { line, action, fitid: target, where: 'file', statement: 'none' })
        : say('bank.ofx.correction_target_missing', { line, action, fitid: target })
    );
  });

  return { lines: lines.filter((_, i) => !dropped.has(i)), stored: applied, warnings };
}

export interface CorrectionContext {
  tenantId: string;
  entityId: string;
  userId: string;
  bankAccountId: string;
  /** The statement being imported, recorded on the row it corrected. */
  statementId: string;
}

/** A line as the importer stores it: the importer's own encoding, so a replaced row and an inserted one agree. */
export interface EncodedLine {
  amount: string;
  type: string;
  rawData: Record<string, unknown>;
}

/**
 * Each correction is a GUARDED write (invariant 3): the row, its account and
 * its entity in the WHERE, the FITID it had when it was read, and not
 * reconciled; a DELETE also with no match history. Zero rows means the row
 * changed under the import, and nothing of the file is kept.
 */
export async function applyStoredCorrections(
  client: pg.PoolClient,
  ctx: CorrectionContext,
  corrections: StoredCorrection[],
  encode: (l: LineaLeida) => EncodedLine
): Promise<void> {
  for (const c of corrections) {
    const previous = { fitid: c.target.fitid, amount: c.target.amount, date: c.target.date, description: c.target.description };
    const guard = `bt.id = $1 AND bt.bank_account_id = $2 AND bt.bank_transaction_id = $3
                   AND ba.id = bt.bank_account_id AND ba.entity_id = $4 AND NOT ${RECONCILED}`;
    const base = [c.target.id, ctx.bankAccountId, c.target.fitid, ctx.entityId];
    let newValues: Record<string, unknown> | undefined;
    let r: pg.QueryResult;
    if (c.action === 'DELETE') {
      r = await client.query(
        `DELETE FROM bank_transactions bt USING bank_accounts ba WHERE ${guard} AND NOT ${HISTORY}`,
        base
      );
    } else {
      const l = c.replacement;
      const row = encode(l);
      newValues = {
        fitid: l.referencia ?? null,
        amount: row.amount,
        date: l.fecha,
        description: l.descripcion ?? '',
      };
      const correction = { action: c.action, corrects: c.target.fitid, by_statement: ctx.statementId, previous };
      r = await client.query(
        `UPDATE bank_transactions bt
            SET bank_transaction_id = $5, transaction_date = $6::date, posted_date = $7::date,
                amount = $8::decimal, transaction_type = $9, description = $10, raw_data = $11::jsonb
           FROM bank_accounts ba
          WHERE ${guard}`,
        [
          ...base,
          l.referencia?.trim() || null,
          l.fecha,
          l.fechaValor ?? null,
          row.amount,
          row.type,
          l.descripcion ?? '',
          JSON.stringify({ ...row.rawData, correction }),
        ]
      );
    }
    if (r.rowCount !== 1) {
      throw new ConflictError({
        key: 'error.RESOURCE_ALREADY_EXISTS.bank_ofx.correction_reconciled',
        params: { line: c.line, action: c.action, fitid: c.target.fitid, statement: c.target.statementId ?? 'none', reason: 'reconciled' },
      });
    }
    await registrarAuditoria(client, {
      tenantId: ctx.tenantId,
      legalEntityId: ctx.entityId,
      userId: ctx.userId,
      action: c.action === 'DELETE' ? 'delete' : 'update',
      entityType: 'bank_transactions',
      entityId: c.target.id,
      oldValues: previous,
      ...(newValues ? { newValues } : {}),
      reason: `bank correction ${c.action} by statement ${ctx.statementId}`,
    });
  }
}

/** Reconciled: a live match, a reconciling item, a cleared check, or the legacy flag. Needs `bt` and `ba`. */
const RECONCILED = `(bt.is_matched
   OR EXISTS (SELECT 1 FROM reconciliation_matches rm WHERE rm.bank_transaction_id = bt.id AND rm.unapplied_at IS NULL)
   OR EXISTS (SELECT 1 FROM reconciling_items ri WHERE ri.bank_transaction_id = bt.id AND ri.entity_id = ba.entity_id)
   OR EXISTS (SELECT 1 FROM vendor_payments vp WHERE vp.check_cleared_tx_id = bt.id AND vp.entity_id = ba.entity_id)
   OR EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.check_cashed_tx_id = bt.id AND cp.entity_id = ba.entity_id))`;

/** Any match row, undone included. */
const HISTORY = `EXISTS (SELECT 1 FROM reconciliation_matches rh WHERE rh.bank_transaction_id = bt.id)`;

function lineOf(l: LineaLeida, index: number): number {
  return typeof l.crudo.__line === 'number' ? l.crudo.__line : index + 1;
}

/**
 * NOTE: rendered in English, like the reader's warnings (ofx.ts, `warn`): the
 * warnings of an import are prose and no service reads the reader's language.
 * The key and its Spanish twin are in the catalog for the day they travel keyed.
 */
function say(key: TranslationKey, params: Record<string, string | number>): string {
  return textIn({ key, params }, 'en');
}
