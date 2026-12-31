import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { createDraft } from '../../ai/draft-service.js';
import { tenantDe } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import { todayFor } from '../policy/today.js';
import { decideMetodoPago } from '../accounting/iva-cash-basis.js';
import { keepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { money, sumTax } from '../xml-ingestion/cfdi-amounts.js';
import type { CFDIParsed } from '../xml-ingestion/cfdi-parser.js';
import { assetKey } from './asset-edit.js';
import { exigirFecha } from './asset-service.js';
import { libroQueRige } from './asset-lookup.js';
import { holdsMonthSql } from '../accounting/periodo-de-corrida.js';
import { requireProvenCharges } from '../accruals/instalment-state.js';
import { LIVE_ROW, inUsefulLifeSql, monthsOwed } from './depreciation.js';
import { scheduleStartSql } from './tax-months.js';
import { ASSET_DISPOSAL_PRODUCER, disposalFigures, disposalReference } from './asset-disposal-link.js';

// ============================================================
// MNE-001-879 (#1069), part 1 · `asset dispose`: AN ASSET LEAVES THE BOOKS
// WITH NO PROCEEDS (scrapped, donated, lost), AS A DRAFT. Part 3 · OR IS
// SOLD: with `proceeds` and the account they are charged to, the same draft
// charges what was received and books the difference with the book value as
// a gain or a loss, on GAIN_ROLE or LOSS_ROLE below, at the cent. The
// proceeds are the price WITHOUT its VAT. The receivables control account is
// refused as the account of the proceeds: a line there with no invoice opens
// the close's AR-subledger delta.
//
// MNE-001-1028 · WITH ITS CFDI. A company's sale of a used asset is taxed
// (LIVA arts. 1o., 8o., 9o. fr. IV, 12). Given the UUID of the sale invoice the
// entity issued, the price (its subtotal less its discount) and the VAT come from it:
// the draft charges the total and credits the VAT to VAT_ROLE. The draft is
// linked to the CFDI's pre-registration (ai_drafts.pre_registration_id), so
// `cfdi post` and the ingest refuse it while it waits, and its approval closes
// the CFDI as this sale instead of a customer invoice: the price never reaches
// 4100. A PPD sale is refused on Mexican books: its VAT is owed when collected
// (art. 1o.-B), and only an invoice's collection releases 2125. So is a CFDI
// with taxes other than its VAT. The fiscal gain is not in this entry.
//
// DECISION REVIEW #1505 · WITH --proceeds ON MEXICAN BOOKS, THE VAT IS DECLARED.
// `proceeds` books no VAT, and LIVA art. 9o. fr. IV exempts used movables
// except those sold by companies: a company's sale of a used asset is taxed
// at the rate of art. 1o. So on Mexican books (`keepsMexicanBooks`) a sale by
// `proceeds` names its treatment, one of VAT_TREATMENTS: `exempt_land`
// (art. 9o. fr. I, the land), `exempt_housing` (fr. II, a building used as a
// dwelling) or `cfdi_to_follow` (taxed, and its CFDI is still to come). Without one it is refused, naming fr. IV. The
// treatment is stored in the draft's `sale`; a `cfdi_to_follow` sale is named
// in the IVA workpaper of its month, its VAT pending, until a CFDI is linked
// to its draft (fiscal/asset-sales.ts). Elsewhere the treatment is refused as
// unused: with a CFDI its VAT is the CFDI's; on other books it is not the LIVA's.
// Text read 2026-12-15 at https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf
// (last reform published in the DOF on 12-11-2021).
//
// RETIRE AND DISPOSE ARE TWO ACTS. `asset retire` takes an asset out of use:
// it stays on the books and posts nothing. Disposing derecognises it: the
// draft cancels its cost and its accumulated depreciation and books what was
// left as a loss: derecognition by IAS 16, whose summary is in the IFRS
// manual of the corpus; the corpus has no disposal paragraph of NIF C-6.
// A retired asset can be disposed of; a disposed one, neither.
//
// NOTHING CHANGES UNTIL A PERSON APPROVES. The draft goes to `mnemosine
// review`; the asset is left `disposed` by the approval, in the same
// transaction as its entry (asset-disposal-link.ts), and the run then skips it.
//
// WHICH MONTHS ARE DEPRECIATED FIRST is the panel key below. The accumulated
// depreciation cancelled is the sum of the live rows: the ledger's figure,
// read at the cent (MNE-001-862 part 2c, `disposalFigures`).
// A live month after the last one the key allows is refused, naming its entry;
// under `through_disposal_month` the month of the disposal must be posted
// first. Earlier months with no row are named, not refused: they may lie in
// closed periods, and the loss then carries them.
// ============================================================

export const ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY = 'asset_disposal_month_depreciation';
const LOSS_ROLE = 'perdida_baja_activo';
const GAIN_ROLE = 'utilidad_venta_activo';
const RECEIVABLES_ROLE = 'cxc';
const VAT_ROLE = 'iva_trasladado';
const PROCEEDS_RE = /^\d+(\.\d+)?$/;

/** Decision review #1505 · How a sale by `proceeds` on Mexican books stands before the VAT (LIVA art. 9o.). */
export const VAT_TREATMENTS = ['exempt_land', 'exempt_housing', 'cfdi_to_follow'] as const;
export type VatTreatment = (typeof VAT_TREATMENTS)[number];
const isVatTreatment = (v: string): v is VatTreatment => (VAT_TREATMENTS as readonly string[]).includes(v);

export interface AssetDisposal {
  draft_id: string;
  asset_number: string;
  asset_name: string;
  date: string;
  /** The last day depreciated before the disposal, by the panel key. */
  through: string;
  cost: string;
  accumulated: string;
  book_value: string;
  /** What was received, without VAT; 0.00 with no proceeds. */
  proceeds: string;
  /** The account the proceeds are charged to; null with no proceeds. */
  proceeds_account: string | null;
  /** The VAT of the sale, from its CFDI; 0.00 without one. */
  vat: string;
  /** The account the VAT is credited to; null when there is none. */
  vat_account: string | null;
  /** The UUID of the sale's CFDI, as stored; null without one. */
  cfdi: string | null;
  /** Decision review #1505 · The VAT treatment a sale by proceeds declared; null otherwise. */
  vat_treatment: VatTreatment | null;
  /** Proceeds less book value: a gain when positive, a loss when negative. */
  gain_loss: string;
  /** Months of its life up to `through` with no live row; the loss carries them. */
  unposted: string[];
}

interface Options {
  /** The caller's transaction: `--dry-run` runs the real path and rolls it back. */
  client?: pg.PoolClient;
  /** The instant «today» is read from; exists for tests. */
  now?: Date;
  /** A sale: what was received for it, without VAT, at the cent. Goes with `proceedsAccount`. */
  proceeds?: string;
  /** The account code the proceeds are charged to: a bank, or a receivable other than the control. */
  proceedsAccount?: string;
  /** A sale with its CFDI: the UUID of the sale invoice the entity issued. Instead of `proceeds`. */
  cfdi?: string;
  /** Decision review #1505 · With `proceeds` on Mexican books: one of VAT_TREATMENTS. */
  vatTreatment?: string;
}

type Refusal =
  | 'dispose_already_disposed' | 'dispose_date_future' | 'dispose_date_before_acquisition'
  | 'dispose_months_after' | 'dispose_month_unposted' | 'dispose_draft_open' | 'dispose_no_loss_account'
  | 'dispose_proceeds_invalid' | 'dispose_proceeds_account_invalid' | 'dispose_proceeds_account_receivables'
  | 'dispose_no_gain_account' | 'dispose_cfdi_with_proceeds' | 'dispose_cfdi_not_issued' | 'dispose_cfdi_not_open'
  | 'dispose_cfdi_unsupported' | 'dispose_no_vat_account'
  | 'dispose_vat_treatment_required' | 'dispose_vat_treatment_invalid' | 'dispose_vat_treatment_unused';

export type { Refusal as DisposalRefusal };

/** The sale a CFDI gives: its price, its VAT and the pre-registration the draft is linked to. */
export interface SaleCfdi { uuid: string; preRegistrationId: string; price: Decimal; vat: Decimal }

/**
 * The issued CFDI of a sale, read and locked in its entity by the indexed
 * `lower(cfdi_uuid)`, or a refusal. It must be an income CFDI the entity issued,
 * open, and taken by no pending draft; in the books' currency; not a PPD on
 * Mexican books; and carry no tax but its VAT. `asset sale apply` reads the
 * CFDI of a sale already approved by the same rules (MNE-001-1061).
 */
export async function saleCfdi(
  client: pg.PoolClient, entityId: string, uuid: string, refuse: (key: Refusal, params: Record<string, string>, field?: string) => never
): Promise<SaleCfdi> {
  const r = (await client.query<{
    id: string; open: boolean; status: string; document_type: string; issued: boolean; currency: string;
    functional: string; taxes: Partial<CFDIParsed['impuestos']> | null; cfdi_uuid: string; subtotal: string; discount: string;
    total: string; metodo_pago: string | null; country: string | null; standard: string | null; draft: string | null;
  }>(
    `SELECT p.id, (p.status IN ('ready', 'draft', 'error') AND p.result_id IS NULL) AS open, p.status, p.document_type,
            UPPER(TRIM(le.tax_id)) = UPPER(TRIM(x.emisor_rfc)) AS issued, p.currency_code AS currency,
            le.functional_currency AS functional, p.tax_breakdown AS taxes, x.cfdi_uuid, x.subtotal::text,
            COALESCE(x.descuento, 0)::text AS discount, x.total::text, x.metodo_pago,
            le.incorporation_country AS country, le.accounting_standard AS standard,
            (SELECT d.id::text FROM ai_drafts d
              WHERE d.pre_registration_id = p.id AND d.entity_id = p.entity_id AND d.status = 'pending_review'
              LIMIT 1) AS draft
       FROM xml_documents x
       JOIN pre_registrations p ON p.xml_document_id = x.id AND p.entity_id = x.entity_id
       JOIN legal_entities le ON le.id = x.entity_id
      WHERE x.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2)
      ORDER BY p.created_at DESC LIMIT 1
        FOR UPDATE OF p`,
    [entityId, uuid]
  )).rows[0];
  if (!r) throw new NotFoundError('CFDI', uuid);
  const cfdi = r.cfdi_uuid;
  if (!r.issued || r.document_type !== 'invoice') refuse('dispose_cfdi_not_issued', { cfdi }, 'cfdi');
  if (!r.open || r.draft) refuse('dispose_cfdi_not_open', { cfdi, status: r.status, draft: r.draft ?? 'none' }, 'cfdi');
  const unsupported = (reason: string, detail: string) => refuse('dispose_cfdi_unsupported', { cfdi, reason, detail }, 'cfdi');
  if (r.currency.trim() !== r.functional.trim()) unsupported('currency', r.currency.trim());
  const method = decideMetodoPago('issued', { cfdiMetodoPago: r.metodo_pago }).metodo;
  if (method === 'PPD' && keepsMexicanBooks(r.country, r.standard)) unsupported('ppd', method);
  const price = money(r.subtotal).minus(money(r.discount));
  const vat = sumTax(r.taxes?.traslados, '002');
  if (!money(r.total).equals(price.plus(vat))) unsupported('taxes', money(r.total).toFixed(2));
  return { uuid: cfdi, preRegistrationId: r.id, price, vat };
}

/**
 * Decision review #1505 · The VAT treatment of the sale, or a refusal: required
 * with `proceeds` on Mexican books, one of VAT_TREATMENTS, and refused where it
 * applies to nothing (no sale by proceeds, or books that are not Mexican).
 */
function vatTreatmentOf(
  opts: Options, mexican: boolean, refuse: (key: Refusal, params: Record<string, string>, field?: string) => never
): VatTreatment | null {
  const given = opts.vatTreatment?.trim();
  if (given === undefined) {
    if (opts.proceeds !== undefined && mexican) refuse('dispose_vat_treatment_required', {}, 'vatTreatment');
    return null;
  }
  if (!isVatTreatment(given)) refuse('dispose_vat_treatment_invalid', { treatment: given }, 'vatTreatment');
  const unused = opts.cfdi !== undefined ? 'cfdi' : opts.proceeds === undefined ? 'no_sale' : mexican ? null : 'not_mexican';
  if (unused) refuse('dispose_vat_treatment_unused', { treatment: given, reason: unused }, 'vatTreatment');
  return given;
}

/** The last day of `day`'s month, or of the month before it. */
function monthEnd(day: string, before: boolean): string {
  const [y, m] = day.split('-').map(Number);
  return new Date(Date.UTC(y, before ? m - 1 : m, 0)).toISOString().slice(0, 10);
}

export async function disposeAsset(
  entityId: string,
  asset: string,
  date: string,
  reason: string,
  userId: string,
  opts: Options = {}
): Promise<AssetDisposal> {
  if (reason.trim() === '') throw new ValidationError('An asset is not disposed of without a reason.', 'reason');
  const day = exigirFecha(date, 'date');
  const ref = asset.trim();
  if ((opts.proceeds === undefined && opts.cfdi === undefined) !== (opts.proceedsAccount === undefined)) {
    throw new ValidationError('The proceeds of a sale and the account they are charged to go together.', 'proceeds');
  }

  const run = async (client: pg.PoolClient): Promise<AssetDisposal> => {
    const locked = await client.query<{
      id: string; asset_number: string; asset_name: string; status: string; acquired: string;
      cost: string; opening: string; asset_code: string; accum_code: string; country: string | null; standard: string | null;
    }>(
      `SELECT id, asset_number, asset_name, status, acquisition_date::text AS acquired,
              acquisition_cost::text AS cost, opening_accumulated_depreciation::text AS opening,
              (SELECT incorporation_country FROM legal_entities WHERE id = $1) AS country,
              (SELECT accounting_standard FROM legal_entities WHERE id = $1) AS standard,
              (SELECT code FROM accounts WHERE id = asset_account_id AND entity_id = $1) AS asset_code,
              (SELECT code FROM accounts WHERE id = accumulated_depreciation_account_id AND entity_id = $1) AS accum_code
         FROM fixed_assets
        WHERE entity_id = $1 AND ${assetKey(ref)} = $2
          FOR UPDATE`,
      [entityId, ref]
    );
    const fa = locked.rows[0];
    if (!fa) throw new NotFoundError('Asset', ref);
    const refuse = (key: Refusal, params: Record<string, string>, field = 'asset'): never => {
      throw new ValidationError({ key: `error.VALIDATION_ERROR.asset.${key}`, params: { asset: fa.asset_number, ...params } }, field);
    };
    if (fa.status === 'disposed') refuse('dispose_already_disposed', {});
    if (opts.cfdi !== undefined && opts.proceeds !== undefined) refuse('dispose_cfdi_with_proceeds', { cfdi: opts.cfdi.trim() }, 'cfdi');
    const treatment = vatTreatmentOf(opts, keepsMexicanBooks(fa.country, fa.standard), refuse);
    const cfdi = opts.cfdi === undefined ? null : await saleCfdi(client, entityId, opts.cfdi.trim(), refuse);
    const given = cfdi ? cfdi.price.toFixed(2) : opts.proceeds?.trim();
    const sale = given === undefined ? null : PROCEEDS_RE.test(given) ? new Decimal(given) : null;
    if (given !== undefined && (!sale || sale.lessThanOrEqualTo(0) || !sale.equals(sale.toDecimalPlaces(2)))) {
      refuse('dispose_proceeds_invalid', { proceeds: given }, 'proceeds');
    }
    const vat = cfdi?.vat ?? new Decimal(0);

    const tenantId = await tenantDe(client, entityId);
    const today = await todayFor({ tenantId, entityId }, { client, now: opts.now });
    if (day > today) refuse('dispose_date_future', { date: day, today }, 'date');
    if (day < fa.acquired) refuse('dispose_date_before_acquisition', { date: day, acquired: fa.acquired }, 'date');

    const key = (await getPolicy({ tenantId, entityId }, ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY, client)).value;
    const through = monthEnd(day, key !== 'through_disposal_month');

    // CONTRACT (MNE-001-1433): what is accumulated is the sum of the rows, so an entry no row records would stay behind.
    await requireProvenCharges(client, 'depreciation', entityId, fa.id);
    const live = await client.query<{ end_date: string; month: string; expense: string }>(
      `SELECT fp.end_date::text AS end_date, fp.period_name || ' (' || je.entry_number || ')' AS month,
              ds.depreciation_expense::text AS expense
         FROM depreciation_schedules ds
         JOIN fixed_assets fa ON fa.id = ds.asset_id
         JOIN fiscal_periods fp ON fp.id = ds.fiscal_period_id AND fp.entity_id = fa.entity_id
         JOIN journal_entries je ON je.id = ds.journal_entry_id
        WHERE ds.asset_id = $1 AND fa.entity_id = $2 AND ${LIVE_ROW}
        ORDER BY fp.start_date`,
      [fa.id, entityId]
    );
    const after = live.rows.filter((r) => r.end_date > through).map((r) => r.month);
    if (after.length > 0) refuse('dispose_months_after', { through, months: after.join(', ') });

    // The months from its start up to `through` with no live row. Only an asset in
    // use owes them: a retired one stopped on purpose. MNE-001-886 · With an
    // opening accumulated depreciation, the months before its first live row
    // (or before the month of `through`, with none) are the opening's, as the
    // run reads them (`rowToPost`).
    // MNE-001-1354 · From the first month of the book the panel posts.
    // MNE-001-1433 · `monthsOwed` leaves the ones the run would post, on the
    // calendar of that book: refused for any other, the asset could never be
    // disposed of in it.
    const starts = scheduleStartSql('fa', (await libroQueRige(tenantId, entityId, client)).libro);
    const withoutRow = fa.status !== 'active' ? [] : (await client.query<{ id: string; start: string; end_date: string; period_name: string; in_useful_life: boolean }>(
      `SELECT fp.id, fp.start_date::text AS start, fp.end_date::text AS end_date, fp.period_name, ${inUsefulLifeSql(starts)} AS in_useful_life
         FROM fiscal_periods fp
         JOIN fixed_assets fa ON fa.id = $1 AND fa.entity_id = fp.entity_id
        WHERE fp.entity_id = $2 AND fp.period_type = 'regular'
          AND fp.end_date >= ${starts} AND fp.end_date <= $3::date
          AND (fa.opening_accumulated_depreciation = 0 OR fp.start_date >= COALESCE(
                (SELECT MIN(fp2.start_date) FROM depreciation_schedules ds
                   JOIN fiscal_periods fp2 ON fp2.id = ds.fiscal_period_id AND fp2.entity_id = fa.entity_id
                  WHERE ds.asset_id = fa.id AND ${LIVE_ROW}),
                date_trunc('month', $3::date)::date))
          AND NOT EXISTS (SELECT 1 FROM depreciation_schedules ds
                           WHERE ds.asset_id = fa.id AND ${holdsMonthSql('ds.fiscal_period_id', 'fp.id')} AND ${LIVE_ROW})
        ORDER BY fp.start_date`,
      [fa.id, entityId, through]
    )).rows;
    const unposted = await monthsOwed(tenantId, entityId, fa.id, withoutRow, client);
    if (key === 'through_disposal_month' && unposted.some((p) => p.end_date === through)) {
      refuse('dispose_month_unposted', { month: unposted[unposted.length - 1].period_name, date: day });
    }

    const reference = disposalReference(fa.id);
    const open = await client.query<{ id: string }>(
      `SELECT id FROM ai_drafts
        WHERE entity_id = $1 AND ai_model = $2 AND payload->>'reference' = $3 AND status = 'pending_review'`,
      [entityId, ASSET_DISPOSAL_PRODUCER, reference]
    );
    if (open.rows[0]) refuse('dispose_draft_open', { draft: open.rows[0].id });

    // MNE-001-886 · The opening accumulated depreciation leaves with the rest.
    const { cost, accumulated, bookValue } = disposalFigures(
      fa.cost,
      live.rows.reduce((s, r) => s.plus(r.expense), new Decimal(fa.opening))
    );
    // The result: what was received less the book value (IAS 16, as the IFRS
    // manual of the corpus carries it); with no proceeds, the whole book value.
    const result = (sale ?? new Decimal(0)).minus(bookValue);
    const roles = new Map((await client.query<{ role: string; code: string }>(
      `SELECT r.role, a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
        WHERE r.entity_id = $1 AND r.role = ANY($2::text[]) AND r.qualifier IS NULL`,
      [entityId, [LOSS_ROLE, GAIN_ROLE, RECEIVABLES_ROLE, VAT_ROLE]]
    )).rows.map((r) => [r.role, r.code]));
    if (result.lessThan(0) && !roles.has(LOSS_ROLE)) refuse('dispose_no_loss_account', { role: LOSS_ROLE });
    if (result.greaterThan(0) && !roles.has(GAIN_ROLE)) refuse('dispose_no_gain_account', { role: GAIN_ROLE });
    if (vat.greaterThan(0) && !roles.has(VAT_ROLE)) refuse('dispose_no_vat_account', { role: VAT_ROLE });
    const vatCode = vat.greaterThan(0) ? roles.get(VAT_ROLE)! : null;

    let proceedsCode: string | null = null;
    if (sale) {
      const account = opts.proceedsAccount!.trim();
      const found = await client.query<{ code: string }>(
        `SELECT code FROM accounts
          WHERE entity_id = $1 AND code = $2 AND account_type = 'asset'
            AND is_active AND NOT is_header AND allow_manual_entries`,
        [entityId, account]
      );
      if (!found.rows[0] || account === fa.asset_code) refuse('dispose_proceeds_account_invalid', { account }, 'proceedsAccount');
      if (account === roles.get(RECEIVABLES_ROLE)) refuse('dispose_proceeds_account_receivables', { account }, 'proceedsAccount');
      proceedsCode = account;
    }

    const lines = [
      { account_code: fa.asset_code, credit: cost.toNumber(), description: 'Disposal: the cost leaves the books' },
      ...(accumulated.greaterThan(0)
        ? [{ account_code: fa.accum_code, debit: accumulated.toNumber(), description: 'Disposal: its accumulated depreciation' }]
        : []),
      ...(sale
        ? [{
            account_code: proceedsCode!, debit: sale.plus(vat).toNumber(),
            description: vatCode ? 'Sale: what was received for it, VAT included' : 'Sale: what was received for it, without VAT',
          }]
        : []),
      ...(vatCode ? [{ account_code: vatCode, credit: vat.toNumber(), description: `Sale: the VAT transferred on CFDI ${cfdi!.uuid}` }] : []),
      ...(result.lessThan(0)
        ? [{
            account_code: roles.get(LOSS_ROLE)!, debit: result.negated().toNumber(),
            description: sale ? 'Sale below the book value: the difference is a loss' : 'Disposal with no proceeds: the book value is a loss',
          }]
        : []),
      ...(result.greaterThan(0)
        ? [{ account_code: roles.get(GAIN_ROLE)!, credit: result.toNumber(), description: 'Sale above the book value: the difference is a gain' }]
        : []),
    ];
    const draft = await createDraft(
      { tenantId, entityId },
      {
        payload: {
          entry_date: day,
          description: `${sale ? 'Sale' : 'Disposal'} of ${fa.asset_number} ${fa.asset_name}: ${reason.trim()}`,
          reference,
          lines,
          ...(sale
            ? {
                sale: {
                  proceeds: sale.toFixed(2), account_code: proceedsCode!,
                  ...(vatCode ? { vat: vat.toFixed(2), vat_account: vatCode } : {}),
                  ...(treatment ? { vat_treatment: treatment } : {}),
                },
              }
            : {}),
        },
        confidence: 1,
        reasoning:
          (sale
            ? `The asset is sold for ${sale.toFixed(2)} without VAT: its cost and its accumulated depreciation are cancelled, ` +
              `the proceeds are charged to ${proceedsCode} and the difference with the book value is a ` +
              `${result.greaterThanOrEqualTo(0) ? 'gain' : 'loss'}` +
              (cfdi ? `; the price and its ${vat.toFixed(2)} of VAT come from CFDI ${cfdi.uuid}, linked to this draft` : '') +
              (treatment ? `; VAT treatment ${treatment} (LIVA art. 9o.)` : '')
            : 'The asset leaves the books with no proceeds: its cost and its accumulated depreciation are cancelled and the ' +
              'book value is a loss') +
          ` (derecognition, IAS 16 as niif-activos.md carries it). Depreciated through ${through} (${key}).`,
        model: ASSET_DISPOSAL_PRODUCER,
        userRequest: reason.trim(),
        preRegistrationId: cfdi?.preRegistrationId,
      },
      client
    );
    return {
      draft_id: draft.id,
      asset_number: fa.asset_number,
      asset_name: fa.asset_name,
      date: day,
      through,
      cost: cost.toFixed(2),
      accumulated: accumulated.toFixed(2),
      book_value: bookValue.toFixed(2),
      proceeds: (sale ?? new Decimal(0)).toFixed(2),
      proceeds_account: proceedsCode,
      vat: vat.toFixed(2),
      vat_account: vatCode,
      cfdi: cfdi?.uuid ?? null,
      vat_treatment: treatment,
      gain_loss: result.toFixed(2),
      unposted: unposted.map((p) => p.period_name),
    };
  };
  return opts.client ? run(opts.client) : withTransaction(run);
}
