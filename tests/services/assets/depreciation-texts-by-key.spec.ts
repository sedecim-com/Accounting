/**
 * MNE-001-845 (#1370), I9 by folder, part 8b: the approved plan that
 * `depreciation post --file` reads, and the run stopped because its assets do
 * not resolve their accounts, speak by catalogue key. The Spanish twin prints,
 * byte for byte, what each site printed before; the texts below are written by
 * hand from those sites, with synthetic assets.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(async (_scope: unknown, key: string) => ({ value: POLICIES[key], defined: true })),
}));

import { query } from '../../../src/database/connection.js';
import { leerPlanAprobado, planDeDepreciacion } from '../../../src/services/assets/depreciation-plan.js';
import { ValidationError } from '../../../src/utils/errors.js';

const POLICIES: Record<string, string> = {
  base_depreciacion: 'vida_util_nif',
  convencion_primer_mes: 'mes_completo',
  depreciacion_faltante_al_cierre: 'avisar',
};

const PERIOD = {
  id: 'p-3', start_date: new Date(2026, 2, 1), end_date: new Date(2026, 2, 31),
  period_name: 'Marzo 2026', period_number: 3, period_type: 'regular', status: 'open',
};

const row = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `fa-${n}`, entity_id: 'ent-1', asset_number: `AF-2026-0000${n}`, asset_name: `Synthetic lathe ${n}`,
  acquisition_cost: '12000.0000', salvage_value: '0.0000', opening_accumulated_depreciation: '0.0000',
  useful_life_months: 12, depreciation_start_date: new Date(2026, 0, 1), status: 'active',
  depreciation_method: 'straight_line', book_depreciation_method: 'straight_line',
  tax_depreciation_method: 'straight_line', macrs_class: null, tax_rate: null, tax_base: null,
  depreciation_expense_account_id: 'acc-exp', accumulated_depreciation_account_id: 'acc-acc',
  categoria: null, cuenta_gasto: '6140', gasto_es_encabezado: false, cuenta_acumulada: '1290', acumulada_es_encabezado: false,
  ...over,
});

/** What each statement of the plan and of the run reads, told apart by its text. */
interface Ledger {
  assets?: Array<Record<string, unknown>>;
  /** Live rows of the month: what already charged it. */
  thisMonth?: Array<Record<string, unknown>>;
  /** Live rows of any month, with their book. */
  posted?: Array<Record<string, unknown>>;
}

function ledger(l: Ledger): void {
  (query as unknown as Mock).mockImplementation(async (sql: string) => {
    if (sql.includes('period_number, period_type')) return { rows: [PERIOD] };
    if (sql.includes('EXTRACT(MONTH')) return { rows: [{ month: 1 }] };
    if (sql.includes('DISTINCT ON (ds.asset_id)')) return { rows: [] };
    if (sql.includes('ds.schedule_type AS book')) return { rows: l.posted ?? [] };
    if (sql.includes('ds.schedule_type, ds.is_posted')) return { rows: l.thisMonth ?? [] };
    if (/FROM fixed_assets( fa|\s+WHERE)/.test(sql)) return { rows: l.assets ?? [] };
    return { rows: [] };
  });
}

function refusal(act: () => unknown): ValidationError {
  try {
    act();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('VALIDATION_ERROR');
    return err as ValidationError;
  }
  throw new Error('it did not refuse');
}

beforeEach(() => ledger({}));

describe('the approved plan of depreciation post --file', () => {
  it('an empty file', () => {
    const e = refusal(() => leerPlanAprobado('  \n', 'plan.json'));
    expect(e.message).toBe('plan.json is empty: there is no plan to check.');
    expect(e.localized('es')).toBe('plan.json está vacío: no hay plan que verificar.');
  });

  it('a JSON that is not a plan: the braces of the envelope are printed, not read as a placeholder', () => {
    const e = refusal(() => leerPlanAprobado('{"hola": 1}', 'plan.json'));
    expect(e.message).toBe(
      'plan.json does not have the shape of a plan: expected the envelope `{ "rows": [...] }` that ' +
        '`mnemosine depreciation run --format json` writes, or an array of rows.'
    );
    expect(e.localized('es')).toBe(
      'plan.json no tiene forma de plan: se esperaba el sobre `{ "rows": [...] }` que escribe ' +
        '`mnemosine depreciation run --format json`, o un arreglo de renglones.'
    );
  });

  it('a line that is not JSON, by its number', () => {
    const e = refusal(() => leerPlanAprobado('asset_id,depreciacion\na1,2083.3333\n', 'plan.csv'));
    expect(e.message).toBe(
      'plan.csv: line 1 is not JSON. If the file is csv or tsv, generate it again with `--format json`: ' +
        'rebuilding amounts from a csv means guessing which mark is the separator and which is the decimal.'
    );
    expect(e.localized('es')).toBe(
      'plan.csv: la línea 1 no es JSON. Si el archivo es csv o tsv, vuelve a generarlo con `--format json`: ' +
        'reconstruir importes desde un csv es decidir a ojo qué es separador y qué es decimal.'
    );
  });

  it('a plan with no row that posts', () => {
    const e = refusal(() => leerPlanAprobado('{"rows": [{"hola": 1}]}', 'plan.json'));
    expect(e.message).toBe(
      'plan.json does not carry a single row with an asset and an amount. A plan with no rows approves nothing: ' +
        'if the run of that period had nothing to post, there is no need to post it.'
    );
    expect(e.localized('es')).toBe(
      'plan.json no trae un solo renglón con activo e importe. Un plan sin renglones no aprueba nada: si la ' +
        'corrida de ese periodo no tenía nada que postear, no hace falta contabilizarla.'
    );
  });
});

describe('the run stopped by unresolved accounts', () => {
  const stopped = async (assets: Array<Record<string, unknown>>): Promise<ValidationError> => {
    ledger({ assets });
    const err: unknown = await planDeDepreciacion('ent-1', 'p-3').then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    return err as ValidationError;
  };

  it('names each asset with its account and its reason, all in the language of the reader', async () => {
    const e = await stopped([
      row(1, { cuenta_gasto: null }),
      row(2, { gasto_es_encabezado: true }),
      row(3, { cuenta_acumulada: null }),
      row(4, { acumulada_es_encabezado: true }),
    ]);
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.message).toBe(
      "4 assets of this run do not resolve their accounts against this entity's chart, so the whole run stops: " +
        'posting the others would bury the finding in a line of warnings. ' +
        "AF-2026-00001: the depreciation expense account is not in this entity's chart; " +
        'AF-2026-00002: the depreciation expense account (6140) is a header account and takes no postings; ' +
        "AF-2026-00003: the accumulated depreciation account is not in this entity's chart; " +
        'AF-2026-00004: the accumulated depreciation account (1290) is a header account and takes no postings.'
    );
    expect(e.localized('es')).toBe(
      '4 activo(s) de esta corrida no resuelven sus cuentas contra el catálogo de esta entidad, así que la ' +
        'corrida entera se detiene: postear los demás enterraría el hallazgo en un renglón de avisos. ' +
        'AF-2026-00001: la cuenta de gasto por depreciación no está en el catálogo de esta entidad; ' +
        'AF-2026-00002: la cuenta de gasto por depreciación (6140) es de encabezado y no admite movimientos; ' +
        'AF-2026-00003: la cuenta de depreciación acumulada no está en el catálogo de esta entidad; ' +
        'AF-2026-00004: la cuenta de depreciación acumulada (1290) es de encabezado y no admite movimientos.'
    );
  });

  it('one asset is singular in English', async () => {
    const e = await stopped([row(1, { cuenta_gasto: null }), row(2)]);
    expect(e.message).toMatch(/^1 asset of this run does not resolve its accounts against this entity's chart, /);
  });
});
