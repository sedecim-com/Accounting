/**
 * MNE-001-845 (#1370), I9 by folder, part 8b: the approved plan that
 * `depreciation post --file` reads, and the run stopped because its assets do
 * not resolve their accounts, speak by catalogue key. The Spanish twin prints,
 * byte for byte, what each site printed before; the texts below are written by
 * hand from those sites, with synthetic assets.
 *
 * MNE-001-846, part 8c: the reasons the plan skips an asset for, and what
 * moved between the approved plan and the one of today.
 *
 * MNE-001-847, part 8d: the errors per asset of the run, whose frame was
 * Spanish and whose lock was English in every session, and the two plain
 * `Error`s of units of production in depreciation-math.ts.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));
vi.mock('../../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })),
  attestEntryAsync: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(async (_scope: unknown, key: string) => ({ value: POLICIES[key], defined: true })),
}));

import { query, withTransaction } from '../../../src/database/connection.js';
import { diferenciasContraPlan, leerPlanAprobado, planDeDepreciacion } from '../../../src/services/assets/depreciation-plan.js';
import { calculateDepreciation } from '../../../src/services/assets/depreciation-math.js';
import { runMonthlyDepreciation } from '../../../src/services/assets/depreciation.js';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { DepreciationMethod } from '../../../src/types/index.js';
import { ValidationError, textIn } from '../../../src/utils/errors.js';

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
  /** The run's own look at the month of one asset. */
  rowOfTheMonth?: Array<Record<string, unknown>>;
}

/** The entries of the month, one per live row: standing, and held at its end. */
const chargedThisMonth = (l: Ledger) => (l.thisMonth ?? []).map((r) => ({
  subject: r.asset_id, id: `je-${String(r.asset_id)}`, of_month: true, recorded: true, stands: true, net: 1,
  month_end: '2026-03-31', day_after: '2026-04-01', entry: 'JE-1', entry_date: '2026-03-31', ...(r.returned as object | undefined),
}));

function ledger(l: Ledger): void {
  (query as unknown as Mock).mockImplementation(async (sql: string) => {
    if (sql.includes('period_number, period_type')) return { rows: [PERIOD] };
    if (sql.includes('WITH RECURSIVE own')) return { rows: chargedThisMonth(l) };
    if (sql.includes('EXTRACT(MONTH')) return { rows: [{ month: 1 }] };
    if (sql.includes('DISTINCT ON (ds.asset_id)')) return { rows: [] };
    if (sql.includes('ds.schedule_type AS book')) return { rows: l.posted ?? [] };
    if (sql.includes('ds.schedule_type, ds.is_posted')) return { rows: l.thisMonth ?? [] };
    if (sql.includes('AS stands')) return { rows: l.rowOfTheMonth ?? [] };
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

describe('why the plan skips an asset', () => {
  const skipped = async (l: Ledger): Promise<Array<readonly [reason: string, en: string, es: string]>> => {
    ledger(l);
    const plan = await planDeDepreciacion('ent-1', 'p-3');
    return plan.omitidos.map((o) => [o.motivo, textIn(o.detalle, 'en'), textIn(o.detalle, 'es')]);
  };

  it('each reason in the language of the reader, its code unchanged', async () => {
    expect(
      await skipped({
        assets: [
          row(1),
          row(2),
          row(3, { book_depreciation_method: 'units_of_production' }),
          row(4, { depreciation_start_date: new Date(2026, 3, 1) }),
          row(5, { depreciation_start_date: new Date(2024, 0, 1) }),
          row(6, { salvage_value: '12000.0000' }),
        ],
        thisMonth: [
          { asset_id: 'fa-1', schedule_type: 'tax', is_posted: true },
          { asset_id: 'fa-2', schedule_type: 'book', is_posted: true },
        ],
      })
    ).toEqual([
      ['ya_corrido', 'its expense of Marzo 2026 is already in the ledger through the tax book',
        'su gasto de Marzo 2026 ya está en el mayor por el libro tax'],
      ['ya_corrido', 'it already has a book row for Marzo 2026', 'ya tiene renglón book de Marzo 2026'],
      ['unidades_de_produccion',
        'it depreciates by units, and the monthly run has nowhere to read the production of the period from',
        'se deprecia por unidades y la corrida mensual no tiene de dónde leer la producción del periodo'],
      ['aun_no_en_servicio', 'it enters service on 2026-04-01, after Marzo 2026',
        'entra en servicio el 2026-04-01, después de Marzo 2026'],
      ['vida_terminada', 'month 27 of a life of 12 months', 'mes 27 de una vida de 12 mes(es)'],
      ['importe_cero', 'its row of the schedule is worth zero: there is no entry to make',
        'el renglón del calendario vale cero: no hay asiento que hacer'],
    ]);
  });

  it('a charge a later date returned, and one that cannot be proven (MNE-001-1433)', async () => {
    const entry = (over: Record<string, unknown>) => ({ asset_id: 'fa-1', schedule_type: 'book', is_posted: true, returned: over });
    const [returned] = await skipped({ assets: [row(1)], thisMonth: [entry({ stands: false, entry: 'JE-2', entry_date: '2026-04-15' })] });
    expect(returned).toEqual(['ya_corrido',
      'entry JE-2 returned its charge after Marzo 2026, which still holds it: it is not posted again. If the month was right, reverse JE-2 dated 2026-04-15',
      'la póliza JE-2 devolvió su cargo después de Marzo 2026, que todavía lo tiene: no se contabiliza otra vez. Si el mes estaba bien, reversa la JE-2 con fecha 2026-04-15']);
    const [unproven] = await skipped({ assets: [row(1)], thisMonth: [entry({ recorded: false })] });
    expect(unproven[0]).toBe('unproven_charge');
    expect(unproven[1]).toContain('Reverse JE-1 dated 2026-03-31');
    expect(unproven[2]).toContain('Reversa la JE-1 con fecha 2026-03-31');
  });

  it('the reason of a refusal written by key travels as that key', async () => {
    const [[reason, en, es]] = await skipped({ assets: [row(7, { book_depreciation_method: 'macrs' })] });
    expect(reason).toBe('sin_calendario');
    expect(en).toMatch(/^MACRS depreciation needs the asset's recovery class/);
    expect(es).toMatch(/^La depreciación MACRS necesita/);
  });
});

describe('what moved between the approved plan and the one of today', () => {
  it('the asset gone, the amount and the new asset, in both languages', async () => {
    ledger({ assets: [row(1), row(2)] });
    const today = await planDeDepreciacion('ent-1', 'p-3');
    const moved = diferenciasContraPlan(
      [
        { asset_id: 'fa-1', asset_number: 'AF-2026-00001', depreciacion: '900.0000' },
        { asset_id: 'fa-9', asset_number: 'AF-2026-00009', depreciacion: '500.0000' },
      ],
      today
    );
    expect(moved.map((m) => textIn(m, 'en'))).toEqual([
      'AF-2026-00001: the plan said 900.0000 and it is now 1000.0000',
      'AF-2026-00009 was in the approved plan and is no longer in the run',
      'AF-2026-00002 (1000.0000) was not in the approved plan',
    ]);
    expect(moved.map((m) => textIn(m, 'es'))).toEqual([
      'AF-2026-00001: el plan decía 900.0000 y ahora sale 1000.0000',
      'AF-2026-00009 estaba en el plan aprobado y ya no entra en la corrida',
      'AF-2026-00002 (1000.0000) no estaba en el plan aprobado',
    ]);
  });
});

const LOCK = {
  en: 'it already posted rows on the tax book, and `base_depreciacion` now says book: the basis of an asset with ' +
    'posted rows cannot change, or it could depreciate more than its cost',
  es: 'ya posteó renglones en el libro tax, y `base_depreciacion` ahora dice book: la base de un activo con ' +
    'renglones posteados no puede cambiar, o podría depreciar más que su costo',
};

describe('the errors per asset of the run', () => {
  /** What each statement inside the posting transaction answers. */
  function transaction(answers: { locked?: unknown[]; deleted?: number; inserted?: number; card?: number }): void {
    (withTransaction as unknown as Mock).mockImplementation(async (fn: (client: unknown) => Promise<unknown>) =>
      fn({
        query: async (sql: string) => {
          if (sql.includes('FOR UPDATE')) return { rows: [{ id: 'fa-1' }] };
          if (sql.startsWith('SELECT * FROM fixed_assets')) return { rows: answers.locked ?? [row(1)] };
          // Read again under the lock (MNE-001-1433): the same as before it.
          if (/^\s*(SELECT|WITH)/.test(sql)) return query(sql);
          if (sql.includes('DELETE FROM depreciation_schedules')) return { rowCount: answers.deleted ?? 1 };
          if (sql.includes('INSERT INTO depreciation_schedules')) return { rowCount: answers.inserted ?? 1 };
          if (sql.includes('UPDATE fixed_assets')) return { rowCount: answers.card ?? 1 };
          throw new Error(`unexpected statement: ${sql}`);
        },
      })
    );
  }
  const errorsOf = async (l: Ledger): Promise<{ en: string[]; es: string[] }> => {
    ledger(l);
    const { errors } = await runMonthlyDepreciation('ent-1', 'p-3', 'u-1');
    return { en: errors.map((e) => textIn(e, 'en')), es: errors.map((e) => textIn(e, 'es')) };
  };

  beforeEach(() => transaction({}));

  it('the lock of the basis, in the run and in the plan', async () => {
    const locked: Ledger = { assets: [row(1)], posted: [{ asset_id: 'fa-1', book: 'tax', start: '2026-02-01', expense: '100.0000' }] };
    expect(await errorsOf(locked)).toEqual({
      en: [`Asset AF-2026-00001: ${LOCK.en}.`],
      es: [`Activo AF-2026-00001: ${LOCK.es}.`],
    });
    const [skipped] = (await planDeDepreciacion('ent-1', 'p-3')).omitidos;
    expect([skipped.motivo, textIn(skipped.detalle, 'en'), textIn(skipped.detalle, 'es')]).toEqual([
      'base_bloqueada', LOCK.en, LOCK.es,
    ]);
  });

  it('a refusal written by key reads whole in one language', async () => {
    const { en, es } = await errorsOf({ assets: [row(1, { book_depreciation_method: 'macrs' })] });
    expect(en[0]).toMatch(/^Asset AF-2026-00001: MACRS depreciation needs the asset's recovery class/);
    expect(es[0]).toMatch(/^Activo AF-2026-00001: La depreciación MACRS necesita/);
  });

  it('an error with no key keeps its text inside the frame', async () => {
    vi.mocked(createJournalEntry).mockRejectedValueOnce(new Error('deadlock detected'));
    expect(await errorsOf({ assets: [row(1)] })).toEqual({
      en: ['Asset AF-2026-00001: deadlock detected'], es: ['Activo AF-2026-00001: deadlock detected'],
    });
  });

  it('an asset that changed while the run was posting', async () => {
    transaction({ locked: [row(1, { acquisition_cost: '99.0000' })] });
    expect(await errorsOf({ assets: [row(1)] })).toEqual({
      en: ['Asset AF-2026-00001: it changed in the register while this run was posting: nothing was posted for it. ' +
        'Run the month again.'],
      es: ['Activo AF-2026-00001: cambió en el registro mientras esta corrida posteaba: no se posteó nada por él. ' +
        'Vuelve a correr el mes.'],
    });
  });

  it('a row another run replaced', async () => {
    transaction({ deleted: 0 });
    expect(await errorsOf({ assets: [row(1)], rowOfTheMonth: [{ id: 's-1', stands: false, is_posted: true, own: true }] })).toEqual({
      en: ['Asset AF-2026-00001: its reversed or unposted row of Marzo 2026 was replaced by another run meanwhile: ' +
        'nothing was posted'],
      es: ['Activo AF-2026-00001: otra corrida sustituyó entretanto su renglón reversado o sin postear de Marzo 2026: ' +
        'no se posteó nada'],
    });
  });

  it('an asset of another entity: its row, and its card', async () => {
    transaction({ inserted: 0 });
    expect(await errorsOf({ assets: [row(1)] })).toEqual({
      en: ['Asset AF-2026-00001: The asset AF-2026-00001 does not belong to this entity: its row was not written.'],
      es: ['Activo AF-2026-00001: El activo AF-2026-00001 no es de esta entidad: no se escribió su renglón.'],
    });
    transaction({ card: 0 });
    expect(await errorsOf({ assets: [row(1)] })).toEqual({
      en: ['Asset AF-2026-00001: The asset AF-2026-00001 does not belong to this entity: its book value was not updated.'],
      es: ['Activo AF-2026-00001: El activo AF-2026-00001 no es de esta entidad: no se actualizó su valor en libros.'],
    });
  });

  it('the other book: an asset it could not compute carries the same frame', async () => {
    const asset = row(1, { tax_depreciation_method: 'macrs' });
    transaction({ locked: [asset] });
    ledger({ assets: [asset] });
    const { processed, unposted } = await runMonthlyDepreciation('ent-1', 'p-3', 'u-1');
    expect(processed).toBe(1);
    expect(textIn(unposted.errors[0], 'en')).toMatch(/^Asset AF-2026-00001: MACRS depreciation needs/);
    expect(textIn(unposted.errors[0], 'es')).toMatch(/^Activo AF-2026-00001: La depreciación MACRS necesita/);
  });
});

describe('units of production in the arithmetic', () => {
  const input = {
    asset_id: 'fa-1', acquisition_cost: '12000.0000', salvage_value: '0.0000', useful_life_months: 12,
    depreciation_start_date: new Date(2026, 0, 1), method: DepreciationMethod.UNITS_OF_PRODUCTION,
  };

  it('with no production there is no amount', () => {
    const e = refusal(() => calculateDepreciation(input));
    expect(e.message).toBe(
      'Depreciation by units of production needs the total capacity and the production of the period: with no ' +
        'production there is no amount to compute.'
    );
    expect(e.localized('es')).toBe(
      'La depreciación por unidades de producción necesita la capacidad total y la producción del periodo: sin ' +
        'producción no hay importe que calcular.'
    );
  });

  it('a capacity of zero', () => {
    const e = refusal(() => calculateDepreciation(input, { totalCapacity: 0, periodsUnits: [{ period: 1, units: 10 }] }));
    expect(e.message).toBe('The total capacity of an asset by units of production must be greater than zero.');
    expect(e.localized('es')).toBe(
      'La capacidad total de un activo por unidades de producción tiene que ser mayor que cero.'
    );
  });
});
