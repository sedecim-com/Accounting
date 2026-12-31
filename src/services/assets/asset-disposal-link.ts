import type pg from 'pg';
import Decimal from 'decimal.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { atMinorUnit } from '../fx/conversion.js';
import { requireProvenCharges } from '../accruals/instalment-state.js';
import { LIVE_ROW } from './depreciation.js';

// ============================================================
// MNE-001-879 (#1069) · AN ASSET LEAVES THE REGISTER WHEN ITS DISPOSAL IS
// APPROVED, NOT WHEN IT IS PROPOSED.
//
// `asset dispose` leaves a draft in `mnemosine review`; the asset stays as it
// was. When a person approves that draft, `draft-service` posts its entry and
// calls `closeDisposedAsset` in the same transaction, as it links a pay run's
// entry (MNE-001-069). This module holds what both sides agree on, so the
// draft service needs no import of the disposal service that imports it.
// ============================================================

/** What `ai_drafts.ai_model` says produced a disposal draft. The agent cannot set it. */
export const ASSET_DISPOSAL_PRODUCER = 'mnemosine/asset-disposal';

/** The reference that ties a disposal draft, and its entry, to its asset. */
export function disposalReference(assetId: string): string {
  return `asset-dispose:${assetId}`;
}

const REFERENCE_RE = /^asset-dispose:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The asset a draft disposes of, or null. The producer AND the reference must say so. */
export function assetOfDisposalDraft(draft: { ai_model: string; payload: { reference?: string } }): string | null {
  if (draft.ai_model !== ASSET_DISPOSAL_PRODUCER) return null;
  return REFERENCE_RE.exec(draft.payload.reference ?? '')?.[1] ?? null;
}

/**
 * MNE-001-862 (#1066), part 2c · The figures a disposal posts, at the minor
 * unit. The cost and the sum of the live rows are read at the cent, half-up:
 * three months posted before at 333.3333 hold 999.9999, so 1,000.00 is
 * cancelled and the account keeps −0.0001 for the adjusting entry of
 * MNE-001-863, the nearest a line in cents can get. The draft and its approval
 * read them here, so the two cannot disagree.
 */
export function disposalFigures(
  cost: Decimal.Value,
  liveRows: Decimal.Value
): { cost: Decimal; accumulated: Decimal; bookValue: Decimal } {
  const atCent = { cost: atMinorUnit(cost), accumulated: atMinorUnit(liveRows) };
  return { ...atCent, bookValue: atCent.cost.minus(atCent.accumulated) };
}

/**
 * MNE-001-879 part 3 · What a sale received and the account it was charged
 * to, written by `asset dispose` into the STORED payload of its draft. The
 * approval reads it from there, never from a correction.
 */
export interface DisposalSale {
  proceeds: string;
  account_code: string;
  /** MNE-001-1028 · The VAT of its CFDI and the account credited with it; absent without a CFDI or VAT. */
  vat?: string;
  vat_account?: string;
  /** Decision review #1505 · How a sale by proceeds on Mexican books stands before the VAT (asset-dispose.ts). */
  vat_treatment?: string;
}

/** What a pre-registration closed by an approved sale says it became (MNE-001-1028). */
export const ASSET_DISPOSAL_RESULT = 'asset_disposal';

/**
 * MNE-001-1061 · The `source_type` of the entry that books the VAT of a sale
 * approved before its CFDI came (`asset sale apply`, asset-sale-cfdi.ts). Its
 * `source_id` is the disposal draft: the VAT is part of that sale.
 */
export const ASSET_SALE_VAT_SOURCE = 'asset_sale_vat';

/**
 * Closes the pre-registration of a sale's CFDI as the sale of `assetId`, with
 * the disposal's entry, and its XML document with it; false when it was not
 * open. The approval of a linked disposal (MNE-001-1028) and the link of an
 * approved one (MNE-001-1061) close it the same way, so `asset restore`
 * reopens either by the same predicate.
 */
export async function closeSalePreRegistration(
  client: pg.PoolClient,
  c: { preRegistrationId: string; entityId: string; assetId: string; entryId: string; userId: string }
): Promise<boolean> {
  const closed = await client.query(
    `WITH closed AS (
       UPDATE pre_registrations
          SET status = 'completed', result_type = $3, result_id = $4, journal_entry_id = $5,
              processed_at = NOW(), processed_by = $6, error_message = NULL, updated_at = NOW()
        WHERE id = $1 AND entity_id = $2 AND status IN ('ready', 'draft', 'error') AND result_id IS NULL
       RETURNING xml_document_id)
     UPDATE xml_documents x SET processing_status = 'completed'
       FROM closed WHERE x.id = closed.xml_document_id AND x.entity_id = $2`,
    [c.preRegistrationId, c.entityId, ASSET_DISPOSAL_RESULT, c.assetId, c.entryId, c.userId]
  );
  return closed.rowCount === 1;
}

interface ApprovedDisposal {
  assetId: string;
  tenantId: string;
  entityId: string;
  userId: string;
  entryId: string;
  entryNumber: string;
  /** MNE-001-1028 · The pre-registration of the sale's CFDI the draft is linked to; null without one. */
  preRegistrationId: string | null;
  /** The day of the disposal: the entry date of the draft as it was proposed. */
  proposedDate: string;
  /** The sale the draft was proposed with, from its stored payload; null with no proceeds. */
  sale: DisposalSale | null;
  /** What is about to post. */
  approved: { entry_date: string; lines: Array<{ account_code: string; debit?: number | null; credit?: number | null }> };
}

/**
 * Leaves the asset `disposed` with its date, proceeds, method and its gain
 * or loss: what was received less the book value, at the cent.
 *
 * The draft is checked against the asset as it is NOW, under its lock: the
 * cost leaves its account whole, and the accumulated depreciation cancelled
 * is the sum of the live rows plus the opening one (MNE-001-886). A month posted after the draft was proposed
 * makes it stale, and the approval rolls back: reject it and dispose again.
 * An entry put back meanwhile that no row records leaves that sum as it was,
 * so the proof the proposal asked for is asked again (MNE-001-1433). The
 * approval locks the asset before (`draft-service`), so this reads what the
 * reversal it waited for left.
 * A correction may move the gain or the loss, not the proceeds: what was
 * received, on the account it was charged to, is a fact of the sale; nor the
 * VAT its CFDI transferred. A sale linked to its CFDI closes that CFDI's
 * pre-registration as this sale, with no customer invoice (MNE-001-1028).
 */
export async function closeDisposedAsset(client: pg.PoolClient, d: ApprovedDisposal): Promise<void> {
  const locked = await client.query<{
    asset_number: string; status: string; cost: string; asset_code: string; accum_code: string; accumulated: string;
  }>(
    `SELECT fa.asset_number, fa.status, fa.acquisition_cost::text AS cost,
            aa.code AS asset_code, ac.code AS accum_code,
            (fa.opening_accumulated_depreciation + (SELECT COALESCE(SUM(ds.depreciation_expense), 0)
               FROM depreciation_schedules ds WHERE ds.asset_id = fa.id AND ${LIVE_ROW}))::text AS accumulated
       FROM fixed_assets fa
       JOIN accounts aa ON aa.id = fa.asset_account_id
       JOIN accounts ac ON ac.id = fa.accumulated_depreciation_account_id
      WHERE fa.id = $1 AND fa.entity_id = $2
        FOR UPDATE OF fa`,
    [d.assetId, d.entityId]
  );
  const asset = locked.rows[0];
  if (!asset) throw new NotFoundError('Asset', d.assetId);
  await requireProvenCharges(client, 'depreciation', d.entityId, d.assetId);

  const sum = (code: string, side: 'debit' | 'credit') =>
    d.approved.lines.filter((l) => l.account_code === code).reduce((s, l) => s.plus(l[side] ?? 0), new Decimal(0));
  const { cost, accumulated, bookValue } = disposalFigures(asset.cost, asset.accumulated);
  if (
    asset.status === 'disposed' ||
    d.approved.entry_date !== d.proposedDate ||
    !sum(asset.asset_code, 'credit').equals(cost) ||
    !sum(asset.accum_code, 'debit').equals(accumulated)
  ) {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.asset.dispose_draft_stale',
      params: { asset: asset.asset_number, accumulated: accumulated.toFixed(2) },
    });
  }

  const proceeds = atMinorUnit(d.sale?.proceeds ?? 0);
  if (d.sale) {
    const vat = atMinorUnit(d.sale.vat ?? 0);
    const charged = sum(d.sale.account_code, 'debit').minus(sum(d.sale.account_code, 'credit'));
    if (!charged.equals(proceeds.plus(vat))) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.asset.dispose_proceeds_changed',
        params: { asset: asset.asset_number, proceeds: proceeds.plus(vat).toFixed(2), account: d.sale.account_code },
      }, 'lines');
    }
    const vatAccount = d.sale.vat_account;
    if (vatAccount && !sum(vatAccount, 'credit').minus(sum(vatAccount, 'debit')).equals(vat)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.asset.dispose_vat_changed',
        params: { asset: asset.asset_number, vat: vat.toFixed(2), account: vatAccount },
      }, 'lines');
    }
  }

  const amount = proceeds.toFixed(4);
  const method = d.sale ? 'sale' : 'no_proceeds';
  const gainLoss = proceeds.minus(bookValue).toFixed(4);
  const updated = await client.query(
    `UPDATE fixed_assets
        SET status = 'disposed', disposal_date = $4::date, disposal_amount = $5,
            disposal_method = $6, gain_loss_amount = $7, updated_at = NOW()
      WHERE id = $1 AND entity_id = $2 AND status = $3`,
    [d.assetId, d.entityId, asset.status, d.proposedDate, amount, method, gainLoss]
  );
  if (updated.rowCount !== 1) throw new NotFoundError('Asset', asset.asset_number);
  if (d.preRegistrationId) {
    const closed = await closeSalePreRegistration(client, {
      preRegistrationId: d.preRegistrationId, entityId: d.entityId, assetId: d.assetId, entryId: d.entryId, userId: d.userId,
    });
    if (!closed) {
      throw new ConflictError({
        key: 'error.RESOURCE_ALREADY_EXISTS.asset.dispose_draft_stale',
        params: { asset: asset.asset_number, accumulated: accumulated.toFixed(2) },
      });
    }
  }
  await registrarAuditoria(client, {
    tenantId: d.tenantId,
    legalEntityId: d.entityId,
    userId: d.userId,
    action: 'update',
    entityType: 'fixed_assets',
    entityId: d.assetId,
    oldValues: { status: asset.status },
    newValues: {
      status: 'disposed', disposal_date: d.proposedDate, disposal_amount: amount, disposal_method: method, gain_loss_amount: gainLoss,
    },
    reason: `asset dispose: entry ${d.entryNumber}`,
  });
}

/**
 * The asset an entry disposed of, when it is the entry of an approved
 * disposal draft and that asset is still `disposed`; null for any other
 * entry. Read from the draft the entry's `source_id` names, by its producer
 * and its STORED reference, never from a text of the entry. The entry that
 * booked the VAT of that sale later (ASSET_SALE_VAT_SOURCE, MNE-001-1061)
 * names the same draft, and is the same sale's.
 *
 * While it is disposed, reversing or voiding that entry alone is refused
 * (posting.ts): the asset would stay `disposed` while the ledger takes its
 * cost back and the run skips it. `asset restore` (asset-restore.ts) gives the
 * asset back its state first, in the same transaction, and then reverses it.
 */
export async function disposedAssetOfEntry(
  client: pg.PoolClient,
  entry: { id: string; entity_id: string; source_type?: string | null; source_id?: string | null }
): Promise<string | null> {
  const vat = entry.source_type === ASSET_SALE_VAT_SOURCE;
  if ((entry.source_type !== 'ai_draft' && !vat) || !entry.source_id) return null;
  const r = await client.query<{ asset_number: string }>(
    `SELECT fa.asset_number
       FROM ai_drafts d
       JOIN fixed_assets fa ON fa.entity_id = d.entity_id AND d.payload->>'reference' = 'asset-dispose:' || fa.id::text
      WHERE d.id = $1::uuid AND d.entity_id = $2 AND d.ai_model = $3 AND (d.journal_entry_id = $4 OR $5)
        AND fa.status = 'disposed'`,
    [entry.source_id, entry.entity_id, ASSET_DISPOSAL_PRODUCER, entry.id, vat]
  );
  return r.rows[0]?.asset_number ?? null;
}
