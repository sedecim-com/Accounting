import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { JournalEntryType, type JournalEntry } from '../../types/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { attestEntryAsync, createJournalEntry } from '../accounting/posting.js';
import { assetKey } from './asset-edit.js';
import { saleCfdi, type DisposalRefusal } from './asset-dispose.js';
import {
  ASSET_DISPOSAL_PRODUCER, ASSET_SALE_VAT_SOURCE, closeSalePreRegistration, disposalReference, type DisposalSale,
} from './asset-disposal-link.js';

// ============================================================
// MNE-001-1061 (#1069) · `asset sale apply`: THE CFDI OF A SALE ALREADY
// APPROVED IS LINKED TO IT, AND ITS VAT IS BOOKED, ONCE.
//
// `asset dispose --proceeds` books a sale with no CFDI. On Mexican books a
// taxed one says so (`--vat-treatment cfdi_to_follow`, decision review #1505)
// and the IVA workpaper of its month blocks until a CFDI is linked to its
// draft. Until now the only way to link one was `asset restore` and a second
// disposal with `--cfdi-uuid`; meanwhile `cfdi post` took the CFDI as a
// customer invoice and credited 4100 a second time on top of the disposal.
//
// Here, in ONE transaction, the CFDI the entity issued for the sale (read by
// `saleCfdi`, the rules of `--cfdi-uuid`) becomes that sale's:
//   · its price (the subtotal less the discount) must equal the approved
//     proceeds: the disposal's entry stands as it is, and a different price
//     is undone with `asset restore` and disposed of again with `--cfdi-uuid`;
//   · its VAT is booked: debit the sale's proceeds account, credit the
//     transferred-VAT role, dated the day of the disposal: a PUE sale is
//     collected when it is made (LIVA arts. 1o.-B and 11), so its VAT belongs
//     to that month, where the workpaper waited for it. The entry is `asset_sale_vat`, sourced from the
//     disposal draft; the books end as `--cfdi-uuid` would have left them;
//   · the draft takes the CFDI (`ai_drafts.pre_registration_id`) and the
//     pre-registration closes as the sale (`closeSalePreRegistration`), so
//     `cfdi post` refuses it, naming the asset, and the workpaper counts it;
//   · a treatment the CFDI contradicts is refused: an exempt sale whose CFDI
//     transfers VAT, or a cfdi_to_follow one whose CFDI transfers none.
// `asset restore` reverses this entry with the disposal's and reopens the CFDI.
//
// Locks in the order of `asset restore`: the entry first, the asset after,
// then the CFDI's pre-registration.
// ============================================================

export interface SaleCfdiLink {
  asset_number: string;
  asset_name: string;
  cfdi: string;
  /** The day of the disposal, which the VAT entry is dated. */
  date: string;
  disposal_entry: string;
  proceeds: string;
  proceeds_account: string;
  vat: string;
  /** The account the VAT was credited to; null when the CFDI transfers none. */
  vat_account: string | null;
  /** The entry that booked the VAT; null when the CFDI transfers none. */
  vat_entry: string | null;
  vat_entry_id: string | null;
}

interface Options {
  /** The caller's transaction: `--dry-run` runs the real path and rolls it back. */
  client?: pg.PoolClient;
}

type Refusal = DisposalRefusal | 'sale_apply_not_sold' | 'sale_apply_linked' | 'sale_apply_price_differs' | 'sale_apply_treatment_differs';

const VAT_ROLE = 'iva_trasladado';

export async function applySaleCfdi(
  entityId: string,
  asset: string,
  uuid: string,
  reason: string,
  userId: string,
  opts: Options = {}
): Promise<SaleCfdiLink> {
  if (reason.trim() === '') throw new ValidationError('A CFDI is not linked to a sale without a reason.', 'reason');
  const ref = asset.trim();
  let attest: { tenantId: string; entryId: string } | null = null;

  const run = async (client: pg.PoolClient): Promise<SaleCfdiLink> => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM fixed_assets WHERE entity_id = $1 AND ${assetKey(ref)} = $2`,
      [entityId, ref]
    );
    const id = found.rows[0]?.id;
    if (!id) throw new NotFoundError('Asset', ref);

    // The entry of the approved disposal that still stands, locked first, with its draft.
    const entry = (await client.query<JournalEntry & { draft_id: string; day: string; sale: DisposalSale | null; linked: string | null }>(
      `SELECT je.*, je.entry_date::text AS day, d.id AS draft_id, d.payload -> 'sale' AS sale, x.cfdi_uuid AS linked
         FROM ai_drafts d
         JOIN journal_entries je ON je.id = d.journal_entry_id AND je.entity_id = d.entity_id
         LEFT JOIN pre_registrations p ON p.id = d.pre_registration_id AND p.entity_id = d.entity_id
         LEFT JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = d.entity_id
        WHERE d.entity_id = $1 AND d.status = 'approved' AND d.ai_model = $2 AND d.payload->>'reference' = $3
          AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
          FOR UPDATE OF je`,
      [entityId, ASSET_DISPOSAL_PRODUCER, disposalReference(id)]
    )).rows[0];
    const fa = (await client.query<{ asset_number: string; asset_name: string; status: string; disposal_date: string | null }>(
      `SELECT asset_number, asset_name, status, disposal_date::text FROM fixed_assets WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
      [id, entityId]
    )).rows[0];
    const refuse = (key: Refusal, params: Record<string, string>, field = 'asset'): never => {
      throw new ValidationError({ key: `error.VALIDATION_ERROR.asset.${key}`, params: { asset: fa.asset_number, ...params } }, field);
    };
    if (fa.status !== 'disposed' || !entry?.sale) return refuse('sale_apply_not_sold', { status: fa.status });
    const sale = entry.sale;
    if (entry.linked) refuse('sale_apply_linked', { cfdi: entry.linked });

    const cfdi = await saleCfdi(client, entityId, uuid.trim(), refuse);
    const proceeds = new Decimal(sale.proceeds);
    if (!cfdi.price.equals(proceeds)) {
      refuse('sale_apply_price_differs', { cfdi: cfdi.uuid, price: cfdi.price.toFixed(2), proceeds: proceeds.toFixed(2) }, 'cfdi');
    }
    const treatment = sale.vat_treatment ?? 'none';
    const exempt = treatment === 'exempt_land' || treatment === 'exempt_housing';
    if ((exempt && cfdi.vat.greaterThan(0)) || (treatment === 'cfdi_to_follow' && cfdi.vat.isZero())) {
      refuse('sale_apply_treatment_differs', { cfdi: cfdi.uuid, treatment, vat: cfdi.vat.toFixed(2) }, 'cfdi');
    }

    const tenantId = await tenantDe(client, entityId);
    const date = entry.day;
    let vatEntry: JournalEntry | null = null;
    let vatAccount: string | null = null;
    if (cfdi.vat.greaterThan(0)) {
      const accounts = (await client.query<{ code: string; id: string; role: string | null }>(
        `SELECT a.code, a.id, r.role FROM accounts a
           LEFT JOIN account_roles r ON r.account_id = a.id AND r.entity_id = a.entity_id AND r.role = $3 AND r.qualifier IS NULL
          WHERE a.entity_id = $1 AND (a.code = $2 OR r.role IS NOT NULL)`,
        [entityId, sale.account_code, VAT_ROLE]
      )).rows;
      const charged = accounts.find((a) => a.code === sale.account_code);
      const credited = accounts.find((a) => a.role === VAT_ROLE);
      if (!credited) return refuse('dispose_no_vat_account', { role: VAT_ROLE });
      if (!charged) throw new NotFoundError('Account', sale.account_code);
      const vat = cfdi.vat.toFixed(2);
      vatEntry = await createJournalEntry(
        entityId,
        date,
        JournalEntryType.STANDARD,
        `VAT of the sale of ${fa.asset_number} ${fa.asset_name} on CFDI ${cfdi.uuid}: ${reason.trim()}`,
        [
          { account_id: charged.id, debit_amount: vat, credit_amount: null, description: `Sale: the VAT received on CFDI ${cfdi.uuid}` },
          { account_id: credited.id, debit_amount: null, credit_amount: vat, description: `Sale: the VAT transferred on CFDI ${cfdi.uuid}` },
        ],
        userId,
        { sourceType: ASSET_SALE_VAT_SOURCE, sourceId: entry.draft_id, reference: cfdi.uuid, autoPost: true, client }
      );
      vatAccount = credited.code;
    }

    const linked = await client.query(
      `UPDATE ai_drafts SET pre_registration_id = $1
        WHERE id = $2 AND entity_id = $3 AND status = 'approved' AND ai_model = $4 AND pre_registration_id IS NULL`,
      [cfdi.preRegistrationId, entry.draft_id, entityId, ASSET_DISPOSAL_PRODUCER]
    );
    const closed = linked.rowCount === 1 && await closeSalePreRegistration(client, {
      preRegistrationId: cfdi.preRegistrationId, entityId, assetId: id, entryId: entry.id, userId,
    });
    if (!closed) refuse('sale_apply_linked', { cfdi: cfdi.uuid });
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId,
      action: 'update',
      entityType: 'fixed_assets',
      entityId: id,
      oldValues: { sale_cfdi: null },
      newValues: { sale_cfdi: cfdi.uuid, vat: cfdi.vat.toFixed(2), vat_entry: vatEntry?.entry_number ?? null },
      reason: `asset sale apply: entry ${entry.entry_number}: ${reason.trim()}`,
    });

    if (vatEntry) attest = { tenantId, entryId: vatEntry.id };
    return {
      asset_number: fa.asset_number,
      asset_name: fa.asset_name,
      cfdi: cfdi.uuid,
      date,
      disposal_entry: entry.entry_number,
      proceeds: proceeds.toFixed(2),
      proceeds_account: sale.account_code,
      vat: cfdi.vat.toFixed(2),
      vat_account: vatAccount,
      vat_entry: vatEntry?.entry_number ?? null,
      vat_entry_id: vatEntry?.id ?? null,
    };
  };

  if (opts.client) return run(opts.client);
  const result = await withTransaction(run);
  // Its own transaction, so its own attestation, after the commit.
  const done = attest as { tenantId: string; entryId: string } | null;
  if (done) attestEntryAsync(done.tenantId, entityId, done.entryId);
  return result;
}
