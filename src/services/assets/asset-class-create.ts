import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { legalParameterAt } from '../jurisdiction/legal-parameters.js';
import { DepreciationMethod } from '../../types/index.js';
import { macrsTableOf } from './depreciation-math.js';
import { refuseUnitsOfProduction, stratumOfEntity, vidaUtilCoherente } from './asset-service.js';

// ============================================================
// MNE-001-887 (#1069) · AN ASSET CLASS THE SEED DOES NOT HAVE
//
// The seed gives six tangible classes (LISR arts. 34/35, or Table B-1 for a
// United States entity) and nothing else wrote `asset_categories`, so a
// software licence, a leasehold improvement or any intangible of NIF C-8 had
// no class and its amortisation was booked by hand. This is the class with
// its life and its three accounts; `asset create` takes it and the same run
// amortises it: a class without a tax rate runs on its useful life under
// either base (088), so the engine needs nothing new.
//
// WHAT IS NOT DECIDED HERE. Whether an outlay is capitalised (NIF C-8 names
// what never is) and whether an asset is impaired are the firm's judgement and
// NIF C-15's; the class only says how long and to which accounts.
//
// LAND (part 2, migration 401). `nonDepreciable` is a class with no life:
// land is not depreciated (IAS 16, in the IFRS manual of the corpus). It
// takes no life, method, art. 33 rate or MACRS class, and refuses any typed,
// naming them; it still names its three accounts, because 003 requires them
// on every asset (the run never posts to the last two). Its assets are
// registered with no life and the monthly run leaves them out.
//
// THE LAW OF THE CLASS FOLLOWS THE ENTITY'S, as the seed does. A Mexican class
// may carry a maximum rate of LISR art. 33 fr. I-III, read from
// `legal_parameters` (392), never typed; a United States class its MACRS
// class (IRS Pub. 946, Table A-1). Each is refused by key on the other law.
// ============================================================

/**
 * The fractions of LISR art. 33 that are a dated figure (392). Fr. IV, a
 * concession, is one over its years and is not loaded. Which fraction fits
 * an outlay is the administrator's reading of art. 32, so it is typed, never
 * inferred.
 */
export const LISR_ART_33_RATES = {
  deferred_charges: {
    key: 'income_tax.amortization_max_rate.deferred_charges',
    basis: 'LISR art. 33, fr. I: deferred charges',
  },
  preoperative_expenses: {
    key: 'income_tax.amortization_max_rate.preoperative_expenses',
    basis: 'LISR art. 33, fr. II: outlays of preoperative periods',
  },
  deferred_expenses: {
    key: 'income_tax.amortization_max_rate.deferred_expenses',
    basis: 'LISR art. 33, fr. III: royalties, technical assistance and other deferred expenses',
  },
} as const;

export type LisrArt33Rate = keyof typeof LISR_ART_33_RATES;
export const LISR_ART_33_NAMES = Object.keys(LISR_ART_33_RATES) as LisrArt33Rate[];

export interface NewAssetClass {
  name: string;
  lifeYears?: number;
  lifeMonths?: number;
  /** BOOK method; straight line when omitted. */
  method?: DepreciationMethod;
  /** The three accounts, each by its code or its id in this entity's chart. */
  assetAccount: string;
  accumulatedAccount: string;
  expenseAccount: string;
  /** Mexican books only: the fraction of LISR art. 33 whose maximum rate the class carries. */
  lisrRate?: string;
  /** United States only: the MACRS class an asset on MACRS takes from the class. */
  macrsClass?: string;
  /** 'YYYY-MM-DD' the art. 33 rate is read on; today (UTC) when omitted. */
  asOf?: string;
  /** Land: no life, no rate, no run (401). */
  nonDepreciable?: boolean;
}

export interface CreatedAssetClass {
  id: string;
  name: string;
  /** Null on a class of land. */
  life_years: number | null;
  life_months: number | null;
  method: DepreciationMethod;
  max_tax_rate: string | null;
  legal_basis: string | null;
  macrs_class: string | null;
  /** The codes of the three accounts. */
  accounts: { asset: string; accumulated: string; expense: string };
  /** True on Mexican books when no art. 33 rate was given, so the tax base runs on the useful life. */
  without_lisr_rate: boolean;
  non_depreciable: boolean;
}

/** One account of the class: by code or id, of this entity, postable and active, in the SQL. */
async function classAccount(
  client: pg.PoolClient,
  entityId: string,
  typed: string,
  field: string
): Promise<{ id: string; code: string }> {
  const ref = typed.trim();
  const r = await client.query<{ id: string; code: string }>(
    `SELECT id, code FROM accounts
      WHERE entity_id = $1 AND is_header = false AND is_active = true
        AND (code = $2 OR id::text = lower($2))`,
    [entityId, ref]
  );
  if (r.rows.length !== 1) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_account_unknown', params: { field, value: ref } }, field);
  }
  return r.rows[0];
}

/**
 * Creates an asset class of the entity. Writes `asset_categories` and its
 * audit row, in one transaction; posts nothing.
 */
export async function createAssetClass(
  entityId: string,
  input: NewAssetClass,
  userId: string,
  opts?: { client?: pg.PoolClient }
): Promise<CreatedAssetClass> {
  const run = async (client: pg.PoolClient): Promise<CreatedAssetClass> => {
    const name = input.name.trim();
    if (name.length === 0) throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_name_empty' }, 'name');
    const land = input.nonDepreciable === true;
    if (land) {
      const typed = ([
        ['--life-years', input.lifeYears], ['--life-months', input.lifeMonths], ['--method', input.method],
        ['--lisr-rate', input.lisrRate], ['--macrs-class', input.macrsClass],
      ] as const).filter(([, v]) => v !== undefined).map(([flag]) => flag);
      if (typed.length > 0) {
        throw new ValidationError(
          { key: 'error.VALIDATION_ERROR.asset.class_non_depreciable_with_life', params: { fields: typed.join(', ') } },
          'non_depreciable'
        );
      }
    } else if (input.lifeYears === undefined && input.lifeMonths === undefined) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_life_missing' }, 'life_months');
    }
    const life = land ? { anios: null, meses: null } : vidaUtilCoherente(input.lifeYears, input.lifeMonths, null);
    const method = input.method ?? DepreciationMethod.STRAIGHT_LINE;
    refuseUnitsOfProduction(method);

    const { stratum } = await stratumOfEntity(client, entityId);
    let maxRate: string | null = null;
    let basis: string | null = null;
    if (input.lisrRate !== undefined) {
      if (stratum !== 'MX') {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_lisr_rate_not_mx' }, 'lisr_rate');
      }
      const fraction = LISR_ART_33_RATES[input.lisrRate as LisrArt33Rate] as (typeof LISR_ART_33_RATES)[LisrArt33Rate] | undefined;
      if (fraction === undefined) {
        throw new ValidationError(
          { key: 'error.VALIDATION_ERROR.asset.class_lisr_rate_unknown', params: { value: input.lisrRate, known: LISR_ART_33_NAMES.join(', ') } },
          'lisr_rate'
        );
      }
      // NOTE: the UTC day is fine here, as in the seed: art. 33 has not changed since 2014.
      const asOf = input.asOf ?? new Date().toISOString().slice(0, 10);
      maxRate = new Decimal((await legalParameterAt('MX', fraction.key, asOf, client)).value).toFixed(4);
      basis = fraction.basis;
    }
    let macrsClass: string | null = null;
    if (input.macrsClass !== undefined) {
      if (stratum !== 'US') {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_macrs_not_us' }, 'macrs_class');
      }
      macrsClass = input.macrsClass.trim();
      macrsTableOf(macrsClass);
    }

    const asset = await classAccount(client, entityId, input.assetAccount, 'asset_account');
    const accumulated = await classAccount(client, entityId, input.accumulatedAccount, 'accum_account');
    const expense = await classAccount(client, entityId, input.expenseAccount, 'expense_account');

    // 003 put no UNIQUE on the name, and the name is how `asset create` finds
    // a class: two of one name would make every later lookup ambiguous. The
    // lock serialises two creations of the entity; the seed only adds names
    // it does not find.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`asset_categories:${entityId}`]);
    const taken = await client.query<{ name: string }>(
      'SELECT name FROM asset_categories WHERE entity_id = $1 AND lower(btrim(name)) = lower($2)',
      [entityId, name]
    );
    if (taken.rows.length > 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.class_name_taken', params: { name: taken.rows[0].name } }, 'name');
    }

    const ins = await client.query<{ id: string }>(
      `INSERT INTO asset_categories (
         entity_id, name, default_useful_life_years, default_useful_life_months,
         default_depreciation_method, max_tax_rate, legal_basis, default_macrs_class,
         default_asset_account_id, default_depreciation_account_id, default_expense_account_id, non_depreciable
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [entityId, name, life.anios, life.meses, method, maxRate, basis, macrsClass, asset.id, accumulated.id, expense.id, land]
    );
    const created: CreatedAssetClass = {
      id: ins.rows[0].id,
      name,
      life_years: life.anios,
      life_months: life.meses,
      method,
      max_tax_rate: maxRate,
      legal_basis: basis,
      macrs_class: macrsClass,
      accounts: { asset: asset.code, accumulated: accumulated.code, expense: expense.code },
      without_lisr_rate: !land && stratum === 'MX' && maxRate === null,
      non_depreciable: land,
    };
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, entityId),
      legalEntityId: entityId,
      userId,
      action: 'create',
      entityType: 'asset_categories',
      entityId: created.id,
      newValues: { ...created },
      reason: 'asset category create',
    });
    return created;
  };
  return opts?.client ? run(opts.client) : withTransaction(run);
}
