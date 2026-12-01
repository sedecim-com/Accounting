import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { createDraft } from '../../ai/draft-service.js';
import { tenantDe } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import { todayFor } from '../policy/today.js';
import { assetKey } from './asset-edit.js';
import { exigirFecha } from './asset-service.js';
import { LIVE_ROW } from './depreciation.js';
import { ASSET_DISPOSAL_PRODUCER, disposalFigures, disposalReference } from './asset-disposal-link.js';

// ============================================================
// MNE-001-879 (#1069), part 1 · `asset dispose`: AN ASSET LEAVES THE BOOKS
// WITH NO PROCEEDS (scrapped, donated, lost), AS A DRAFT. Part 3 · OR IS
// SOLD: with `proceeds` and the account they are charged to, the same draft
// charges what was received and books the difference with the book value as
// a gain or a loss, on GAIN_ROLE or LOSS_ROLE below, at the cent. The proceeds are the price WITHOUT its VAT: the VAT of the sale, its
// CFDI and its fiscal gain are not in this entry (the acceptance leaves them
// out). The receivables control account is refused as the account of the
// proceeds: a line there with no invoice opens the close's AR-subledger delta.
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
const PROCEEDS_RE = /^\d+(\.\d+)?$/;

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
}

type Refusal =
  | 'dispose_already_disposed' | 'dispose_date_future' | 'dispose_date_before_acquisition'
  | 'dispose_months_after' | 'dispose_month_unposted' | 'dispose_draft_open' | 'dispose_no_loss_account'
  | 'dispose_proceeds_invalid' | 'dispose_proceeds_account_invalid' | 'dispose_proceeds_account_receivables'
  | 'dispose_no_gain_account';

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
  if ((opts.proceeds === undefined) !== (opts.proceedsAccount === undefined)) {
    throw new ValidationError('The proceeds of a sale and the account they are charged to go together.', 'proceeds');
  }

  const run = async (client: pg.PoolClient): Promise<AssetDisposal> => {
    const locked = await client.query<{
      id: string; asset_number: string; asset_name: string; status: string; acquired: string;
      cost: string; asset_code: string; accum_code: string;
    }>(
      `SELECT id, asset_number, asset_name, status, acquisition_date::text AS acquired,
              acquisition_cost::text AS cost,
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
    const given = opts.proceeds?.trim();
    const sale = given === undefined ? null : PROCEEDS_RE.test(given) ? new Decimal(given) : null;
    if (given !== undefined && (!sale || sale.lessThanOrEqualTo(0) || !sale.equals(sale.toDecimalPlaces(2)))) {
      refuse('dispose_proceeds_invalid', { proceeds: given }, 'proceeds');
    }

    const tenantId = await tenantDe(client, entityId);
    const today = await todayFor({ tenantId, entityId }, { client, now: opts.now });
    if (day > today) refuse('dispose_date_future', { date: day, today }, 'date');
    if (day < fa.acquired) refuse('dispose_date_before_acquisition', { date: day, acquired: fa.acquired }, 'date');

    const key = (await getPolicy({ tenantId, entityId }, ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY, client)).value;
    const through = monthEnd(day, key !== 'through_disposal_month');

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

    // The months of its life up to `through` with no live row. Only an asset in
    // use owes them: a retired one stopped on purpose.
    const unposted = fa.status !== 'active' ? [] : (await client.query<{ end_date: string; period_name: string }>(
      `SELECT fp.end_date::text AS end_date, fp.period_name
         FROM fiscal_periods fp
         JOIN fixed_assets fa ON fa.id = $1 AND fa.entity_id = fp.entity_id
        WHERE fp.entity_id = $2 AND fp.period_type = 'regular'
          AND fp.end_date >= fa.depreciation_start_date AND fp.end_date <= $3::date
          AND fp.start_date < fa.depreciation_start_date + make_interval(months => fa.useful_life_months)
          AND NOT EXISTS (SELECT 1 FROM depreciation_schedules ds
                           WHERE ds.asset_id = fa.id AND ds.fiscal_period_id = fp.id AND ${LIVE_ROW})
        ORDER BY fp.start_date`,
      [fa.id, entityId, through]
    )).rows;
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

    const { cost, accumulated, bookValue } = disposalFigures(
      fa.cost,
      live.rows.reduce((s, r) => s.plus(r.expense), new Decimal(0))
    );
    // The result: what was received less the book value (IAS 16, as the IFRS
    // manual of the corpus carries it); with no proceeds, the whole book value.
    const result = (sale ?? new Decimal(0)).minus(bookValue);
    const roles = new Map((await client.query<{ role: string; code: string }>(
      `SELECT r.role, a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
        WHERE r.entity_id = $1 AND r.role = ANY($2::text[]) AND r.qualifier IS NULL`,
      [entityId, [LOSS_ROLE, GAIN_ROLE, RECEIVABLES_ROLE]]
    )).rows.map((r) => [r.role, r.code]));
    if (result.lessThan(0) && !roles.has(LOSS_ROLE)) refuse('dispose_no_loss_account', { role: LOSS_ROLE });
    if (result.greaterThan(0) && !roles.has(GAIN_ROLE)) refuse('dispose_no_gain_account', { role: GAIN_ROLE });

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
      ...(sale ? [{ account_code: proceedsCode!, debit: sale.toNumber(), description: 'Sale: what was received for it, without VAT' }] : []),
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
          ...(sale ? { sale: { proceeds: sale.toFixed(2), account_code: proceedsCode! } } : {}),
        },
        confidence: 1,
        reasoning:
          (sale
            ? `The asset is sold for ${sale.toFixed(2)} without VAT: its cost and its accumulated depreciation are cancelled, ` +
              `the proceeds are charged to ${proceedsCode} and the difference with the book value is a ` +
              `${result.greaterThanOrEqualTo(0) ? 'gain' : 'loss'}`
            : 'The asset leaves the books with no proceeds: its cost and its accumulated depreciation are cancelled and the ' +
              'book value is a loss') +
          ` (derecognition, IAS 16 as niif-activos.md carries it). Depreciated through ${through} (${key}).`,
        model: ASSET_DISPOSAL_PRODUCER,
        userRequest: reason.trim(),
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
      gain_loss: result.toFixed(2),
      unposted: unposted.map((p) => p.period_name),
    };
  };
  return opts.client ? run(opts.client) : withTransaction(run);
}
