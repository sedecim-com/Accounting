import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import type { JournalEntry } from '../../types/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { attestEntryAsync, reverseWithinTransaction } from '../accounting/posting.js';
import { requireUnreconciledLines } from '../accounting/reconciled-entry-door.js';
import { todayFor } from '../policy/today.js';
import { assetKey } from './asset-edit.js';
import { exigirFecha } from './asset-service.js';
import { libroQueRige } from './asset-lookup.js';
import { LIVE_ROW } from './depreciation.js';
import { scheduleStartSql } from './tax-months.js';
import { ASSET_DISPOSAL_PRODUCER, ASSET_DISPOSAL_RESULT, ASSET_SALE_VAT_SOURCE, disposalReference } from './asset-disposal-link.js';

// ============================================================
// MNE-001-879 (#1069), part 2 · `asset restore`: AN APPROVED DISPOSAL IS
// UNDONE, THE ENTRY AND THE ASSET TOGETHER.
//
// The disposal's entry took the cost and the accumulated depreciation off the
// books; its approval left the asset `disposed`. Undoing one without the
// other leaves the register and the ledger disagreeing, so the reversal core
// refuses that entry while its asset is `disposed` (posting.ts). Here, in ONE
// transaction: the asset gets back the state it had (read from the audit row
// of the approval), its four disposal columns are cleared, and the entry is
// reversed through that same core, which now lets it through. The ledger
// admits no other correction (NIF B-1, as accounting.md carries it).
//
// THE MONTHS THE RUN TAKES AGAIN. Nothing posts them here. An asset back in
// use owes the months of its life, from the disposal's month to the day of
// the undo, that have no live row: the run takes each one again and the
// result names them. A closed one (hard_close or locked: what the posting
// core refuses) could never be posted, so the undo is refused, naming it; so
// is a closed month for the reversal's own date. A retired asset comes back
// retired and owes nothing.
//
// MNE-001-1028 · A SALE LINKED TO ITS CFDI gives the CFDI back: the reversal
// takes its VAT out with the rest, and the CFDI's pre-registration is open
// again, for the next disposal to take. `cfdi post` still refuses it: the
// approved draft names it, and it is the sale of an asset, not revenue.
// MNE-001-1061: a sale whose CFDI came after its approval has the VAT in an
// entry of its own (`asset sale apply`); it is reversed with the disposal's,
// on the same day, and the CFDI is open again the same way.
//
// MNE-001-1047 · A SALE WHOSE DEPOSIT IS RECONCILED is not undone until its match
// is, or the person says it stands (`keepMatch`): the deposit did come in, and
// the mirror waits for the movement that gives it back.
//
// Locks in the order every reversal takes: the entry first, the asset after.
// ============================================================

export interface AssetRestoration {
  asset_number: string;
  asset_name: string;
  /** The state it had before the disposal, and has again. */
  status: string;
  disposal_entry: string;
  reversal_entry: string;
  reversal_id: string;
  /** The day the reversal is dated. */
  date: string;
  /** Months of its life since the disposal with no live row: the run takes them again. */
  owed: string[];
  /** What a sale received, taken back with the rest of its entry; 0.00 with no proceeds. */
  proceeds: string;
  /** The UUID of the sale's CFDI, open again; null when the disposal had none. */
  cfdi: string | null;
}

interface Options {
  /** The day of the reversal; today in the entity's time zone when omitted. */
  date?: string;
  /** The bank did move the money, and another movement gives it back: the match of the sale stays (MNE-001-1047). */
  keepMatch?: boolean;
  /** The caller's transaction: `--dry-run` runs the real path and rolls it back. */
  client?: pg.PoolClient;
  /** The instant «today» is read from; exists for tests. */
  now?: Date;
}

/** The states the posting core refuses to post into (posting.ts, `bloquearPeriodoParaPostear`). */
const CLOSED = new Set(['hard_close', 'locked']);

type Refusal = 'restore_not_disposed' | 'restore_date' | 'restore_period_closed';

export async function restoreDisposedAsset(
  entityId: string,
  asset: string,
  reason: string,
  userId: string,
  opts: Options = {}
): Promise<AssetRestoration> {
  if (reason.trim() === '') throw new ValidationError('A disposal is not undone without a reason.', 'reason');
  const ref = asset.trim();
  let attest: { tenantId: string; entryIds: string[] } | null = null;

  const run = async (client: pg.PoolClient): Promise<AssetRestoration> => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM fixed_assets WHERE entity_id = $1 AND ${assetKey(ref)} = $2`,
      [entityId, ref]
    );
    const id = found.rows[0]?.id;
    if (!id) throw new NotFoundError('Asset', ref);

    // The entry of the approved disposal that still stands, locked first.
    const entry = (await client.query<JournalEntry>(
      `SELECT je.* FROM ai_drafts d
         JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
        WHERE d.entity_id = $1 AND d.status = 'approved' AND d.ai_model = $2 AND d.payload->>'reference' = $3
          AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
          FOR UPDATE OF je`,
      [entityId, ASSET_DISPOSAL_PRODUCER, disposalReference(id)]
    )).rows[0];
    // MNE-001-1061 · the entry that booked its VAT later, if any, locked with it.
    const vatEntries = entry
      ? (await client.query<JournalEntry>(
          `SELECT * FROM journal_entries
            WHERE entity_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'posted' AND reversed_by_entry_id IS NULL
              FOR UPDATE`,
          [entityId, ASSET_SALE_VAT_SOURCE, entry.source_id]
        )).rows
      : [];
    // The asset, and the state its approval's audit row says it had.
    const fa = (await client.query<{
      asset_number: string; asset_name: string; status: string; before: string | null;
      disposal_date: string | null; disposal_amount: string | null; disposal_method: string | null; gain_loss_amount: string | null;
    }>(
      `SELECT asset_number, asset_name, status, disposal_date::text, disposal_amount::text, disposal_method,
              gain_loss_amount::text,
              (SELECT a.old_values->>'status' FROM audit_log a
                WHERE a.entity_type = 'fixed_assets' AND a.entity_id = fixed_assets.id AND a.legal_entity_id = $2
                  AND a.action = 'update' AND a.new_values->>'status' = 'disposed'
                ORDER BY a.timestamp DESC LIMIT 1) AS before
         FROM fixed_assets WHERE id = $1 AND entity_id = $2
          FOR UPDATE`,
      [id, entityId]
    )).rows[0];
    const refuse = (key: Refusal, params: Record<string, string>, field = 'asset'): never => {
      throw new ValidationError({ key: `error.VALIDATION_ERROR.asset.${key}`, params: { asset: fa.asset_number, ...params } }, field);
    };
    if (fa.status !== 'disposed' || !entry || !fa.before || !fa.disposal_date) {
      refuse('restore_not_disposed', { status: fa.status });
    }
    const disposed = fa.disposal_date!;
    const before = fa.before!;

    const tenantId = await tenantDe(client, entityId);
    const today = await todayFor({ tenantId, entityId }, { client, now: opts.now });
    const day = opts.date === undefined ? today : exigirFecha(opts.date, 'date');
    if (day < disposed || day > today) refuse('restore_date', { date: day, disposed, today }, 'date');

    // From the disposal's month to the reversal's: which ones the run owes
    // again, and which one holds the reversal.
    const starts = scheduleStartSql('fa', (await libroQueRige(tenantId, entityId, client)).libro);
    const months = await client.query<{ period_name: string; status: string; holds_reversal: boolean; owed: boolean }>(
      `SELECT fp.period_name, fp.status,
              ($3::date BETWEEN fp.start_date AND fp.end_date) AS holds_reversal,
              (fp.end_date >= ${starts}
               AND fp.start_date < ${starts} + make_interval(months => fa.useful_life_months)
               AND NOT EXISTS (SELECT 1 FROM depreciation_schedules ds
                                WHERE ds.asset_id = fa.id AND ds.fiscal_period_id = fp.id AND ${LIVE_ROW})) AS owed
         FROM fiscal_periods fp
         JOIN fixed_assets fa ON fa.id = $1 AND fa.entity_id = fp.entity_id
        WHERE fp.entity_id = $2 AND fp.period_type = 'regular'
          AND fp.end_date >= date_trunc('month', fa.disposal_date)::date AND fp.start_date <= $3::date
        ORDER BY fp.start_date`,
      [id, entityId, day]
    );
    const owed = before === 'active' ? months.rows.filter((m) => m.owed) : [];
    const closed = months.rows.filter((m) => CLOSED.has(m.status) && (m.holds_reversal || owed.includes(m)));
    if (closed.length > 0) {
      refuse('restore_period_closed', { periods: closed.map((m) => `${m.period_name} (${m.status})`).join(', ') });
    }

    const kept = await requireUnreconciledLines(client, { tenantId, entityId }, [entry, ...vatEntries], 'restore', opts.keepMatch);
    const keptOf = (e: JournalEntry) => ({ keptMatches: kept.filter((k) => k.entry === e.entry_number) });

    const updated = await client.query(
      `UPDATE fixed_assets
          SET status = $3, disposal_date = NULL, disposal_amount = NULL, disposal_method = NULL,
              gain_loss_amount = NULL, updated_at = NOW()
        WHERE id = $1 AND entity_id = $2 AND status = 'disposed'`,
      [id, entityId, before]
    );
    if (updated.rowCount !== 1) throw new NotFoundError('Asset', fa.asset_number);
    // Its asset is no longer disposed, so the core's guard lets the entry through.
    const mirror = await reverseWithinTransaction(
      client,
      entry,
      userId,
      `Reversal of ${entry.entry_number}: the disposal of ${fa.asset_number} is undone: ${reason.trim()}`,
      day,
      undefined,
      keptOf(entry)
    );
    const vatMirrors = [];
    for (const vatEntry of vatEntries) {
      vatMirrors.push(await reverseWithinTransaction(
        client,
        vatEntry,
        userId,
        `Reversal of ${vatEntry.entry_number}: the sale of ${fa.asset_number} is undone: ${reason.trim()}`,
        day,
        undefined,
        keptOf(vatEntry)
      ));
    }
    const reopened = await client.query<{ cfdi_uuid: string }>(
      `WITH reopened AS (
         UPDATE pre_registrations
            SET status = 'draft', result_type = NULL, result_id = NULL, journal_entry_id = NULL,
                processed_at = NULL, processed_by = NULL, updated_at = NOW()
          WHERE entity_id = $1 AND status = 'completed' AND result_type = $2 AND result_id = $3 AND journal_entry_id = $4
         RETURNING xml_document_id)
       UPDATE xml_documents x SET processing_status = 'pending'
         FROM reopened WHERE x.id = reopened.xml_document_id AND x.entity_id = $1
       RETURNING x.cfdi_uuid`,
      [entityId, ASSET_DISPOSAL_RESULT, id, entry.id]
    );
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId,
      action: 'update',
      entityType: 'fixed_assets',
      entityId: id,
      oldValues: {
        status: 'disposed', disposal_date: disposed, disposal_amount: fa.disposal_amount,
        disposal_method: fa.disposal_method, gain_loss_amount: fa.gain_loss_amount,
      },
      newValues: { status: before },
      reason: `asset restore: entry ${entry.entry_number} reversed by ${mirror.entry_number}: ${reason.trim()}`,
    });

    attest = { tenantId, entryIds: [mirror.id, ...vatMirrors.map((m) => m.id)] };
    return {
      asset_number: fa.asset_number,
      asset_name: fa.asset_name,
      status: before,
      disposal_entry: entry.entry_number,
      reversal_entry: mirror.entry_number,
      reversal_id: mirror.id,
      date: day,
      owed: owed.map((m) => m.period_name),
      proceeds: new Decimal(fa.disposal_amount ?? 0).toFixed(2),
      cfdi: reopened.rows[0]?.cfdi_uuid ?? null,
    };
  };

  if (opts.client) return run(opts.client);
  const result = await withTransaction(run);
  // Its own transaction, so its own attestation, after the commit.
  const done = attest as { tenantId: string; entryIds: string[] } | null;
  for (const entryId of done?.entryIds ?? []) attestEntryAsync(done!.tenantId, entityId, entryId);
  return result;
}
