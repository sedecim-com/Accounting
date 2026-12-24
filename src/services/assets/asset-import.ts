import Decimal from 'decimal.js';
import type pg from 'pg';
import { query } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { ValidationError } from '../../utils/errors.js';
import { DepreciationMethod } from '../../types/index.js';
import { resolveAccount } from '../accounting/account-service.js';
import { auditedSource, nameKey, type ImportContext, type RecordImport, type RowReader } from '../record-import/engine.js';
import { resolverCategoriaDeActivo } from './asset-lookup.js';
import { reconcileAssetRegister, tieParams } from './asset-reconcile.js';
import { crearActivo, type AutomobileKind, type DatosDeAlta } from './asset-service.js';

// ============================================================
// MNE-001-1269 (#1301) · What `asset import` says of an asset. The rules of
// every load are the engine's (record-import/engine.ts); the registration is
// `crearActivo`, the one of `asset create`, so its accounts, its life, its
// methods and the start of each schedule are judged and written there.
//
// THE FILE IS THE REGISTER BEHIND THE OPENING BALANCE. The purchase of each
// asset is already in that balance, so nothing is posted, and its
// accumulated depreciation is recorded as the opening one: the run counts it
// as posted and never charges those months again. An asset bought after the
// opening is not in it, and is refused here: `asset create` registers it.
//
// THE REGISTER MUST AGREE WITH THE OPENING, ACCOUNT BY ACCOUNT, OR NOTHING IS
// LOADED. RCFF art. 33, section B, fr. V (DOF 02-04-2014) has the records
// relate each operation to the balances that give the final figures of the
// accounts: a register that explains another balance does not. No norm says
// how much a loading program may let pass, so the load takes the strict side,
// as the opening balance itself does (opening-balance.ts): no tolerance and no
// flag to skip it. The figures are those of `asset reconcile` at the opening,
// read inside the load's transaction with the new assets in it.
//
// WHICH ROWS ARE THE SAME ASSET. No registry names one, as the RFC names a
// customer. Its number does when the row has it (`asset_number` is unique per
// entity). Without it, the data by which fr. IV of the same article has an
// investment identified: its description, its acquisition date and its
// original amount, with the serial number when there is one. Two alike in all
// of that are refused rather than guessed: they may be two chairs of one
// invoice, or one chair twice, and only the person knows.
// ============================================================

/** The posted opening balance that stands: its day is the one the register is compared at. */
async function standingOpening(scope: EntityScope): Promise<{ id: string; date: string }> {
  const { rows } = await query<{ id: string; date: string }>(
    `SELECT je.id, je.entry_date::text AS date
       FROM journal_entries je
       JOIN legal_entities le ON le.id = je.entity_id AND le.tenant_id = $2
      WHERE je.entity_id = $1 AND je.source_type = 'opening_balance'
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
      ORDER BY je.entry_date DESC LIMIT 1`,
    [scope.entityId, scope.tenantId]
  );
  if (rows.length === 0) throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset_import.no_opening' });
  return rows[0];
}

const METHODS: ReadonlyMap<string, DepreciationMethod> = new Map(Object.values(DepreciationMethod).map((m) => [m, m]));

function method(row: RowReader, name: string): DepreciationMethod | undefined {
  const value = row.text(name);
  if (value === null) return undefined;
  const found = METHODS.get(value.toLowerCase());
  if (!found) row.defect(name, { key: 'asset_import.method_unknown', params: { value, methods: [...METHODS.keys()].join(', ') } });
  return found;
}

/** An asset by what identifies it when no number does. */
const likeness = (a: { name: string; acquired: string; cost: string; serial: string | null }): string =>
  `name:${JSON.stringify([nameKey(a.name), a.acquired, new Decimal(a.cost || 0).toFixed(), nameKey(a.serial ?? '')])}`;

const numbered = (number: string): string => `number:${nameKey(number)}`;

/** The load of one entity, judged against the opening balance it has now. */
export async function assetImport(ctx: ImportContext): Promise<RecordImport<DatosDeAlta>> {
  const opening = await standingOpening(ctx.scope);
  return {
    kind: 'asset',
    auditedAs: 'fixed_assets',
    keptAs: 'fixed_assets',
    texts: { repeated: 'asset_import.repeated', sameName: 'asset_import.same_name' },
    columns: [
      { name: 'name', aliases: ['nombre', 'activo', 'asset_name'], field: 'asset_name', maxLength: 255 },
      { name: 'category', aliases: ['clase', 'categoria', 'class'], field: 'category_id' },
      { name: 'acquired', aliases: ['fecha_de_adquisicion', 'adquisicion', 'acquisition_date'], field: 'acquisition_date' },
      { name: 'cost', aliases: ['costo', 'moi', 'monto_original_de_la_inversion', 'acquisition_cost'], field: 'acquisition_cost' },
      { name: 'salvage', aliases: ['valor_de_desecho', 'valor_de_rescate', 'valor_de_salvamento', 'salvage_value'], field: 'salvage_value' },
      { name: 'life_months', aliases: ['vida_util_meses', 'vida_util_en_meses', 'useful_life_months'], field: 'useful_life_months' },
      { name: 'life_years', aliases: ['vida_util_anos', 'vida_util_en_anos', 'useful_life_years'], field: 'useful_life_years' },
      {
        name: 'accumulated',
        aliases: ['depreciacion_acumulada', 'acumulada', 'opening_accumulated', 'accumulated_depreciation'],
        field: 'opening_accumulated_depreciation',
      },
      { name: 'in_service', aliases: ['inicio_de_uso', 'fecha_de_inicio_de_uso', 'depreciation_start_date'], field: 'depreciation_start_date' },
      { name: 'number', aliases: ['numero', 'numero_de_activo', 'numero_de_inventario', 'asset_number'], field: 'asset_number', maxLength: 50 },
      { name: 'serial', aliases: ['serie', 'numero_de_serie', 'serial_number'], field: 'serial_number', maxLength: 100 },
      { name: 'description', aliases: ['descripcion'], field: 'description' },
      { name: 'location', aliases: ['ubicacion'], field: 'location', maxLength: 255 },
      { name: 'method', aliases: ['metodo', 'book_method'], field: 'book_depreciation_method' },
      { name: 'tax_method', aliases: ['metodo_fiscal'], field: 'tax_depreciation_method' },
      { name: 'macrs_class', aliases: ['clase_macrs'], field: 'macrs_class' },
      { name: 'automobile', aliases: ['automovil'], field: 'automobile' },
      { name: 'asset_account', aliases: ['cuenta_de_activo'], field: 'asset_account_id' },
      {
        name: 'accum_account',
        aliases: ['cuenta_de_depreciacion_acumulada', 'accumulated_account'],
        field: 'accumulated_depreciation_account_id',
      },
      { name: 'expense_account', aliases: ['cuenta_de_gasto'], field: 'depreciation_expense_account_id' },
    ],
    anyOf: ['name'],

    async read(row) {
      const name = row.text('name');
      if (name === null) row.defect('name', { key: 'record_import.name_missing' });

      const wanted = row.text('category');
      if (wanted === null) row.defect('category', { key: 'asset_import.category_missing' });
      const category = wanted === null
        ? undefined
        : await row.attempt('category', () => resolverCategoriaDeActivo(ctx.scope.entityId, wanted));

      const before = row.defects.length;
      const acquired = row.date('acquired');
      if (acquired === null && row.defects.length === before) row.defect('acquired', { key: 'asset_import.acquired_missing' });
      if (acquired !== null && acquired > opening.date) {
        row.defect('acquired', { key: 'asset_import.after_opening', params: { acquired, opening: opening.date } });
      }

      const read = row.defects.length;
      const cost = row.amount('cost');
      if (cost === null && row.defects.length === read) row.defect('cost', { key: 'asset_import.cost_missing' });

      const account = async (column: string): Promise<string | undefined> => {
        const code = row.text(column);
        if (code === null) return undefined;
        return (await row.attempt(column, () => resolveAccount(ctx.scope.entityId, code)))?.id;
      };
      // A zero is what a program exports for an asset with none, land among them.
      const accumulated = row.amount('accumulated');
      return {
        asset_name: name ?? '',
        category_id: category?.id ?? '',
        acquisition_date: acquired ?? '',
        acquisition_cost: cost ?? '',
        contabilizacion: 'ya_contabilizado',
        asiento_de_origen_id: opening.id,
        opening_accumulated_depreciation: accumulated === null || new Decimal(accumulated).isZero() ? undefined : accumulated,
        salvage_value: row.amount('salvage') ?? undefined,
        useful_life_months: row.wholeNumber('life_months'),
        useful_life_years: row.wholeNumber('life_years'),
        depreciation_start_date: row.date('in_service') ?? undefined,
        asset_number: row.text('number') ?? undefined,
        serial_number: row.text('serial'),
        description: row.text('description'),
        location: row.text('location'),
        book_depreciation_method: method(row, 'method'),
        tax_depreciation_method: method(row, 'tax_method'),
        macrs_class: row.text('macrs_class') ?? undefined,
        automobile: (row.text('automobile')?.toLowerCase() ?? undefined) as AutomobileKind | undefined,
        asset_account_id: await account('asset_account'),
        accumulated_depreciation_account_id: await account('accum_account'),
        depreciation_expense_account_id: await account('expense_account'),
      };
    },

    identity: (input) => ({
      keys: [
        input.asset_number === undefined
          ? likeness({
              name: input.asset_name, acquired: input.acquisition_date, cost: input.acquisition_cost, serial: input.serial_number ?? null,
            })
          : numbered(input.asset_number),
      ],
      hasTaxId: false,
      name: input.asset_name,
    }),

    async stored(client, entityId) {
      const { rows } = await client.query<{
        id: string; asset_number: string; name: string; acquired: string; cost: string; serial: string | null;
      }>(
        `SELECT id, asset_number, asset_name AS name, acquisition_date::text AS acquired,
                acquisition_cost::text AS cost, serial_number AS serial
           FROM fixed_assets WHERE entity_id = $1 ORDER BY asset_number COLLATE "C"`,
        [entityId]
      );
      return rows.map((r) => ({
        id: r.id, number: r.asset_number, name: r.name, keys: [numbered(r.asset_number), likeness(r)], hasTaxId: false,
      }));
    },

    async create(client, input, source) {
      const created = await crearActivo(ctx.scope.entityId, input, ctx.userId, { client, auditedSource: auditedSource(source) });
      return { id: created.id, number: created.asset_number };
    },

    async tie(client: pg.PoolClient, _ctx, created) {
      const tie = await reconcileAssetRegister(ctx.scope.tenantId, ctx.scope.entityId, opening.date, client);
      const apart = tie.rows.filter((r) => r.difference !== '0.00');
      // A load that adds none changes no figure: what is apart is told, not refused.
      if (created === 0 || tie.balanced) return tie;
      throw new ValidationError(
        {
          key: 'error.VALIDATION_ERROR.asset_import.not_tied',
          params: { date: opening.date, count: apart.length },
          lists: { list: { join: '\n', items: apart.map((r) => ({ key: 'assets.asset.reconcile.differs' as const, params: tieParams(r) })) } },
        },
        undefined,
        { as_of: opening.date, accounts: apart }
      );
    },
  };
}
