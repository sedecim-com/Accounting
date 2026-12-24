import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

// ============================================================
// I8.5 · the assets-inventory family speaks by key (MNE-001-222, #267)
//
// `depreciation run`, `depreciation post` and the dry run of `asset create`,
// end to end against doubles of what they read and write. Every line they
// write to a person comes from the catalogue: English under the suite's
// en-US, Spanish when the language is pinned. Texts written by hand, before
// the code. The engines themselves are proven elsewhere (the depreciation
// arithmetic, act2-checklist-and-depreciation, the month spec).
// ============================================================

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Demo Activos SA', tenantId: 'ten-1', currency: 'MXN',
    country: 'MX', accountingStandard: 'NIF', taxId: 'X',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'u-1' })) }));
vi.mock('../../src/services/accounting/fiscal-calendar-service.js', () => ({ resolvePeriod: vi.fn(async () => ({ id: 'p8' })) }));
vi.mock('../../src/services/idempotency/idempotency-store.js', () => ({
  conLlave: vi.fn(async (_ctx: unknown, _act: unknown, fn: () => Promise<unknown>) => ({ repetido: false, resultado: await fn() })),
  hashDeCarga: vi.fn(() => 'hash'),
}));
vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(async () => ({ rows: [] })),
  withTransaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock('../../src/services/assets/depreciation-plan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/assets/depreciation-plan.js')>()),
  planDeDepreciacion: vi.fn(),
  leerPlanAprobado: vi.fn(() => []),
  diferenciasContraPlan: vi.fn(() => []),
}));
vi.mock('../../src/services/assets/depreciation.js', () => ({ runMonthlyDepreciation: vi.fn() }));
vi.mock('../../src/services/assets/asset-lookup.js', () => ({
  exigirLibroDelPanel: vi.fn(() => 'book'),
  libroQueRige: vi.fn(async () => ({ libro: 'book', base: 'vida_util_nif', definida: true })),
  resolverCategoriaDeActivo: vi.fn(async () => ({ id: 'cat-1', name: 'Equipo de Cómputo' })),
}));
vi.mock('../../src/services/assets/asset-service.js', () => ({
  crearActivo: vi.fn(async () => ({
    id: 'fa-1', asset_number: 'AF-2026-00001', asset_name: 'Servidor', acquisition_cost: '100000.0000',
    current_book_value: '100000.0000', useful_life_months: 48, depreciation_method: 'straight_line',
    depreciation_start_date: '2026-04-01',
    politicas: { base_depreciacion: 'vida_util_nif', convencion_primer_mes: 'mes_completo' }, avisos: [],
  })),
  sembrarCategoriasDeActivo: vi.fn(),
  AUTOMOBILE_KINDS: ['combustion', 'electric', 'hybrid'],
}));
vi.mock('../../src/services/assets/asset-edit.js', () => ({ editAsset: vi.fn() }));
vi.mock('../../src/services/assets/asset-retire.js', () => ({ retireAsset: vi.fn(), undoAssetRetirement: vi.fn() }));
vi.mock('../../src/services/assets/asset-restore.js', () => ({ restoreDisposedAsset: vi.fn() }));
vi.mock('../../src/services/assets/asset-dispose.js', () => ({ disposeAsset: vi.fn() }));
vi.mock('../../src/services/assets/asset-sale-cfdi.js', () => ({ applySaleCfdi: vi.fn() }));
vi.mock('../../src/services/assets/asset-book-diff.js', () => ({ assetBookDiff: vi.fn() }));
vi.mock('../../src/services/fiscal/investment-deduction-schedule.js', () => ({ investmentDeductionSchedule: vi.fn() }));
vi.mock('../../src/services/assets/asset-register.js', () => ({
  ASSET_STATUSES: ['active', 'inactive', 'disposed', 'fully_depreciated'],
  listAssets: vi.fn(),
  showAsset: vi.fn(),
}));
vi.mock('../../src/services/assets/asset-reconcile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/assets/asset-reconcile.js')>()),
  reconcileAssetRegister: vi.fn(),
}));
vi.mock('../../src/services/assets/asset-class-create.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/assets/asset-class-create.js')>()),
  createAssetClass: vi.fn(),
}));
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({ question: vi.fn(async () => 'quizá'), close: vi.fn() })),
}));

import { exigirDimension, noClassLabel, registerDepreciationCommand } from '../../src/cli/depreciation-command.js';
import { registerAssetCommand } from '../../src/cli/asset-command.js';
import { ExitCode, type CliError } from '../../src/cli/kernel/index.js';
import { riskOf, resetDeclarations } from '../../src/cli/kernel/risk.js';
import * as planModule from '../../src/services/assets/depreciation-plan.js';
import * as engine from '../../src/services/assets/depreciation.js';
import * as store from '../../src/services/idempotency/idempotency-store.js';
import { editAsset } from '../../src/services/assets/asset-edit.js';
import { retireAsset, undoAssetRetirement } from '../../src/services/assets/asset-retire.js';
import { restoreDisposedAsset } from '../../src/services/assets/asset-restore.js';
import { disposeAsset } from '../../src/services/assets/asset-dispose.js';
import { applySaleCfdi } from '../../src/services/assets/asset-sale-cfdi.js';
import { assetBookDiff, type BookDiff } from '../../src/services/assets/asset-book-diff.js';
import { investmentDeductionSchedule, type InvestmentDeduction } from '../../src/services/fiscal/investment-deduction-schedule.js';
import { createAssetClass } from '../../src/services/assets/asset-class-create.js';
import { crearActivo } from '../../src/services/assets/asset-service.js';
import { listAssets, showAsset, type AssetCard } from '../../src/services/assets/asset-register.js';
import { reconcileAssetRegister, type RegisterTie } from '../../src/services/assets/asset-reconcile.js';
import { t } from '../../src/i18n/index.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import type { PlanDeDepreciacion } from '../../src/services/assets/depreciation-plan.js';

const PALETTE = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

function testPlan(partial: Partial<PlanDeDepreciacion> = {}): PlanDeDepreciacion {
  return {
    entity_id: 'ent-1',
    fiscal_period_id: 'p8',
    periodo: 'Periodo 8/2026',
    inicio: '2026-08-01',
    fin: '2026-08-31',
    fecha_del_asiento: '2026-08-31',
    base: 'vida_util_nif',
    base_definida: true,
    convencion: 'mes_completo',
    convencion_definida: false,
    tipo_calendario: 'book',
    renglones: [
      {
        asset_id: 'a1', asset_number: 'AF-2026-00001', asset_name: 'Servidor', categoria: 'Equipo de Cómputo',
        metodo: 'straight_line', indice: 4, periodos: 48, base_inicial: '96000.0000', depreciacion: '2000.0000',
        acumulada: '10000.0000', valor_en_libros: '86000.0000', cuenta_gasto: '6140', cuenta_gasto_id: 'c1',
        cuenta_acumulada: '1290', cuenta_acumulada_id: 'c2',
      },
    ],
    omitidos: [
      {
        asset_id: 'a9', asset_number: 'AF-2026-00009', asset_name: 'Torno', categoria: '',
        motivo: 'unidades_de_produccion', detalle: 'no production captured', pendiente: true,
      },
    ],
    total: '2000.0000',
    pendientes: 1,
    faltante_al_cierre: { politica: 'avisar', definida: true },
    huella: '0123456789abcdef',
    ...partial,
  } as PlanDeDepreciacion;
}

async function cli(args: string[], confirm?: (q: string) => Promise<boolean>) {
  resetDeclarations();
  let code: number | undefined;
  const errs: unknown[] = [];
  const program = new Command('mnemosine').exitOverride();
  const deps = {
    palette: PALETTE,
    shutdown: (c: number) => { code = c; },
    reportError: (e: unknown) => { errs.push(e); },
    home: '/tmp/mnemosine-tests-no-home',
    ...(confirm ? { confirm } : {}),
  };
  registerDepreciationCommand(program, deps);
  registerAssetCommand(program, deps);
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', ...args]);
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, out, err, errs, program };
}

const RUN = ['depreciation', 'run', '--entity', 'ent-1', '--period', '2026-08'];
const POST = ['depreciation', 'post', '--entity', 'ent-1', '--period', '2026-08'];

beforeEach(() => {
  vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(testPlan());
  vi.mocked(planModule.diferenciasContraPlan).mockReturnValue([]);
  vi.mocked(engine.runMonthlyDepreciation).mockResolvedValue({ processed: 1, errors: [], skipped: [], unposted: { written: 0, errors: [] } });
});
afterEach(() => resetLanguage());

describe('I8.5 · the usage errors of depreciation', () => {
  it('an unknown --by names the four dimensions, in both languages', () => {
    let e: CliError | undefined;
    try { exigirDimension('cost-center'); } catch (x) { e = x as CliError; }
    expect(e!.message).toContain('--by "cost-center" does not exist. The four dimensions are: asset, class, account, method');
    expect(e!.localized('es')).toContain('--by «cost-center» no existe. Las cuatro dimensiones son: asset, class, account, method');
  });

  it('a run without --period says the month is not guessed', async () => {
    const r = await cli(['depreciation', 'run', '--entity', 'ent-1']);
    expect((r.errs[0] as CliError).message).toContain('--period is missing. Depreciation belongs to one specific month');
  });
});

describe('I8.5 · depreciation run speaks by key', () => {
  it('the header, the criteria, the default warning, the skipped heading and the missing-row warning', async () => {
    const r = await cli(RUN);
    expect(r.err).toContain(
      'Periodo 8/2026 (2026-08-01..2026-08-31) · book book · entries dated 2026-08-31 · fingerprint 0123456789ab\n'
    );
    expect(r.err).toContain('base vida_util_nif · convention mes_completo (default) · 1 asset enters, 1 is skipped, total 2000.0000\n');
    expect(r.err).toContain('  ⚠ At least one declared default governs here, not a choice of the firm.');
    expect(r.err).toContain('\nSkipped (1):\n');
    expect(r.err).toContain(
      '  ⚠ 1 asset is left without a row for Periodo 8/2026, and the month should recognise it. ' +
        'The policy `depreciacion_faltante_al_cierre` is "avisar".\n'
    );
  });

  // MNE-001-846 (#1370): the reason after the code is a key, or prose when the error had none.
  it('why an asset is skipped reads in the language of the session', async () => {
    const [press] = testPlan().omitidos;
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(testPlan({ omitidos: [
      press,
      { ...press, asset_number: 'AF-2026-00010', motivo: 'vida_terminada', pendiente: false,
        detalle: { key: 'assets.depreciation.skip.life_ended', params: { month: 13, life: 12 } } },
    ] }));
    const r = await cli(RUN);
    expect(r.err).toContain('  · AF-2026-00009 Torno: unidades_de_produccion — no production captured\n');
    expect(r.err).toContain('  · AF-2026-00010 Torno: vida_terminada — month 13 of a life of 12 months\n');
    setLanguage('es');
    expect((await cli(RUN)).err).toContain('  · AF-2026-00010 Torno: vida_terminada — mes 13 de una vida de 12 mes(es)\n');
  });

  it('the same run in Spanish, with its plurals and its declared default', async () => {
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ pendientes: 2, faltante_al_cierre: { politica: 'avisar', definida: false } })
    );
    setLanguage('es');
    const r = await cli(RUN);
    expect(r.err).toContain('libro book · asientos con fecha 2026-08-31 · huella 0123456789ab');
    expect(r.err).toContain('convención mes_completo (defecto) · 1 activo entra, 1 se omite, total 2000.0000');
    expect(r.err).toContain('\nOmitidos (1):\n');
    expect(r.err).toContain('2 activos se quedan sin renglón de Periodo 8/2026 y el mes debería reconocerlo.');
    expect(r.err).toContain('vale «avisar» (defecto declarado).');
  });

  it('--by class labels the classless group in the table, in both languages', async () => {
    const english = await cli([...RUN, '--by', 'class']);
    expect(english.out).toContain('(no class)');
    setLanguage('es');
    const spanish = await cli([...RUN, '--by', 'class']);
    expect(spanish.out).toContain('(sin clase)');
    expect(spanish.out).not.toContain('(no class)');
  });

  it('--json keeps the English group under es-MX', async () => {
    setLanguage('es');
    const r = await cli([...RUN, '--by', 'class', '--json']);
    expect(r.out).toContain('(no class)');
    expect(r.out).not.toContain('(sin clase)');
  });

  it('the label of the group passes any other value through', () => {
    expect(noClassLabel('Equipo de Cómputo')).toBe('Equipo de Cómputo');
    setLanguage('es');
    expect(noClassLabel('(no class)')).toBe('(sin clase)');
  });

  it('--strict turns the warning into a block, and names why', async () => {
    const r = await cli([...RUN, '--strict']);
    expect((r.errs[0] as CliError).message).toBe(
      '1 asset without a row for Periodo 8/2026. --strict turns the warning into a block. ' +
        '`depreciation post` will refuse to post until they are resolved.'
    );
  });

  it('the policy blocks the run without --strict, in both languages', async () => {
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ pendientes: 2, faltante_al_cierre: { politica: 'bloquear', definida: true } })
    );
    const r = await cli(RUN);
    const e = r.errs[0] as CliError;
    expect(e.message).toContain('2 assets without a row for Periodo 8/2026. The policy `depreciacion_faltante_al_cierre` is set to "bloquear".');
    expect(e.localized('es')).toContain('2 activos sin renglón de Periodo 8/2026. La política `depreciacion_faltante_al_cierre` está en «bloquear».');
  });

  it('an empty plan has nothing to post with this book', async () => {
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ renglones: [], omitidos: [], pendientes: 0, total: '0.0000' })
    );
    const r = await cli(RUN);
    expect(r.err).toContain('Nothing to post in this period with this book.\n');
  });
});

describe('I8.5 · depreciation post speaks by key', () => {
  it('an empty plan leaves the ledger untouched', async () => {
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ renglones: [], omitidos: [], pendientes: 0, total: '0.0000' })
    );
    const r = await cli(POST);
    expect(r.err).toContain('Nothing to post in Periodo 8/2026: the ledger was not touched.\n');
  });

  it('a plan that moved since its approval is a conflict, in both languages', async () => {
    const file = join(tmpdir(), 'mne-222-approved-plan.json');
    writeFileSync(file, '[]');
    vi.mocked(planModule.diferenciasContraPlan).mockReturnValue([
      { key: 'assets.depreciation.plan_diff.amount', params: { asset: 'A-1', approved: '2000.0000', now: '2083.3333' } },
      { key: 'assets.depreciation.plan_diff.gone', params: { asset: 'A-2' } },
    ]);
    const r = await cli([...POST, '--file', file]);
    const e = r.errs[0] as CliError;
    expect(e.message).toBe(
      `The plan approved in ${file} no longer matches what the run would do today, so nothing is posted: ` +
        'A-1: the plan said 2000.0000 and it is now 2083.3333; A-2 was in the approved plan and is no longer in the run. ' +
        'Run `depreciation run` again, review the new plan and post against that one.'
    );
    // The --json envelope reads `params`: the list in English there, whoever reads (MNE-001-846).
    expect(e.params.differences).toBe(
      'A-1: the plan said 2000.0000 and it is now 2083.3333; A-2 was in the approved plan and is no longer in the run'
    );
    const spanish = e.localized('es');
    expect(spanish).toContain('ya no corresponde a lo que la corrida haría hoy');
    expect(spanish).toContain(
      'A-1: el plan decía 2000.0000 y ahora sale 2083.3333; A-2 estaba en el plan aprobado y ya no entra en la corrida.'
    );
  });

  it('the policy refuses to post while an asset owes its row', async () => {
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ faltante_al_cierre: { politica: 'bloquear', definida: true } })
    );
    const r = await cli(POST);
    const e = r.errs[0] as CliError;
    expect(e.message).toContain(
      'Nothing is posted: 1 asset is left without a row for Periodo 8/2026 and the policy ' +
        '`depreciacion_faltante_al_cierre` is set to "bloquear". Resolve them'
    );
    expect(e.localized('es')).toContain('No se contabiliza: 1 activo se queda sin renglón de Periodo 8/2026');
  });

  it('the dry run says how many entries and reversals, and that the ledger was not touched', async () => {
    const r = await cli([...POST, '--dry-run']);
    expect(r.err).toContain('1 two-line entry, one per asset, not a single one for the run. Reversing this run takes 1 reversal.\n');
    expect(r.err).toContain('Dry run: the ledger was not touched and no row was written.\n');
  });

  it('the dry run in Spanish, with two assets', async () => {
    const plan = testPlan();
    vi.mocked(planModule.planDeDepreciacion).mockResolvedValue(
      testPlan({ renglones: [plan.renglones[0], { ...plan.renglones[0], asset_id: 'a2', asset_number: 'AF-2026-00002' }] })
    );
    setLanguage('es');
    const r = await cli([...POST, '--dry-run']);
    expect(r.err).toContain('2 pólizas de dos líneas, una por activo, no una sola de la corrida. Reversar esta corrida son 2 reversas.');
    expect(r.err).toContain('Ensayo: el mayor no se tocó y no se escribió ningún renglón.');
  });

  it('asks with the total, the entries, the book and the period, in both languages', async () => {
    const asked: string[] = [];
    await cli(POST, async (q) => { asked.push(q); return true; });
    setLanguage('es');
    await cli(POST, async (q) => { asked.push(q); return true; });
    expect(asked).toEqual([
      'Post 2000.0000 in 1 entry of the book book for Periodo 8/2026? The ledger does not allow undoing it.',
      '¿Contabilizar 2000.0000 en 1 póliza del libro book de Periodo 8/2026? El mayor no admite deshacer.',
    ]);
  });

  it('a refusal without a terminal names -y for this leaf', async () => {
    const r = await cli(POST, async () => false);
    expect((r.errs[0] as CliError).message).toBe(
      'No changes: there is no terminal to confirm at. Add -y so `depreciation post` runs without asking, ' +
        'or --dry-run to see the full effect without writing anything.'
    );
  });

  it('on a terminal, an answer it cannot read is taken as a no, and the ledger is untouched', async () => {
    const tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      const r = await cli(POST);
      expect(r.err).toContain('; I take it as a no.\n');
      expect((r.errs[0] as CliError).message).toBe('No changes: the ledger was not touched.');
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    }
  });

  it('a run that differs from its plan says so, and the done line counts the entries', async () => {
    vi.mocked(engine.runMonthlyDepreciation).mockResolvedValue({ processed: 3, errors: [], skipped: [], unposted: { written: 0, errors: [] } });
    const r = await cli([...POST, '--yes']);
    expect(r.err).toContain('  ⚠ The plan showed 1 entry and the run made 3. The plan and the engine did not agree');
    expect(r.err).toContain('✔ 3 entries posted in Periodo 8/2026 (book book).\n');
    setLanguage('es');
    const spanish = await cli([...POST, '--yes']);
    expect(spanish.err).toContain('✔ 3 pólizas contabilizadas en Periodo 8/2026 (libro book).');
  });

  it('one entry posted is singular', async () => {
    const r = await cli([...POST, '--yes']);
    expect(r.err).toContain('✔ 1 entry posted in Periodo 8/2026 (book book).\n');
    expect(r.err).not.toContain('The plan showed');
  });

  // MNE-001-881 (#1069): an asset by units of production is skipped by the
  // run, never in silence, and it is not an error: the leaf exits 0.
  it('an asset the run skipped by units of production is named, in both languages', async () => {
    const skipped = [{ asset_number: 'AF-2026-00009', asset_name: 'Torno', reason: 'unidades_de_produccion' as const }];
    vi.mocked(engine.runMonthlyDepreciation).mockResolvedValue({ processed: 1, errors: [], skipped, unposted: { written: 0, errors: [] } });
    const r = await cli([...POST, '--yes']);
    expect(r.err).toContain(
      '  ⚠ AF-2026-00009 Torno was skipped and nothing was posted for it: it depreciates by units of production, ' +
        'and the production of Periodo 8/2026 cannot be captured yet. Book its charge by hand (mnemosine entry ' +
        'create), or give it another method (mnemosine asset edit --method); the close counts it under ' +
        '`depreciacion_faltante_al_cierre`.\n'
    );
    expect(r.code).toBe(0);
    setLanguage('es');
    const spanish = await cli([...POST, '--yes']);
    expect(spanish.err).toContain(
      '  ⚠ AF-2026-00009 Torno se omitió y no se contabilizó nada por él: se deprecia por unidades de producción, ' +
        'y la producción de Periodo 8/2026 todavía no se puede capturar. Registra su cargo a mano (mnemosine ' +
        'entry create), o dale otro método (mnemosine asset edit --method); el cierre lo cuenta según ' +
        '`depreciacion_faltante_al_cierre`.\n'
    );
  });

  // MNE-001-885 (#1069): the other base's rows are written and never posted,
  // and the leaf says so; one it could not compute is named and fails nothing.
  it('the rows of the other book are counted, and one not written is named, in both languages', async () => {
    vi.mocked(engine.runMonthlyDepreciation).mockResolvedValue({
      processed: 1,
      errors: [],
      skipped: [],
      unposted: { written: 4, errors: [
        { key: 'assets.depreciation.asset_failed', params: { asset: 'AF-2026-00003', reason: 'no MACRS class' } },
      ] },
    });
    const r = await cli([...POST, '--yes']);
    expect(r.err).toContain(
      '  4 rows of the tax book written without posting: the base the panel did not choose, kept beside the ' +
        'posted one. It never reaches the ledger.\n'
    );
    expect(r.err).toContain(
      '  ⚠ The tax book was not written for Asset AF-2026-00003: no MACRS class. Nothing posted depends on it.\n'
    );
    expect(r.code).toBe(0);
    setLanguage('es');
    const spanish = await cli([...POST, '--yes']);
    expect(spanish.err).toContain(
      '  4 renglones del libro tax escritos sin contabilizar: la base que el panel no eligió, guardada junto a la ' +
        'contabilizada. Nunca llega al mayor.\n'
    );
    expect(spanish.err).toContain('Activo AF-2026-00003: no MACRS class');
  });

  // MNE-001-847 (#1370): the errors per asset are keys; a result recorded
  // under an idempotency key before that holds prose, and is replayed as it was stored.
  it('an asset the run could not depreciate is named in the language of the session', async () => {
    vi.mocked(engine.runMonthlyDepreciation).mockResolvedValue({
      processed: 0,
      errors: [
        { key: 'assets.depreciation.asset_failed', params: { asset: 'AF-2026-00003', reason: 'deadlock detected' } },
        'Activo AF-2026-00004: as it was stored',
      ],
      skipped: [],
      unposted: { written: 0, errors: [] },
    });
    const r = await cli([...POST, '--yes']);
    expect(r.err).toContain('  ⚠ Asset AF-2026-00003: deadlock detected\n  ⚠ Activo AF-2026-00004: as it was stored\n');
    expect(r.code).toBe(ExitCode.VALIDATION);
    setLanguage('es');
    expect((await cli([...POST, '--yes'])).err).toContain('  ⚠ Activo AF-2026-00003: deadlock detected\n');
  });

  it('a spent key returns the recorded result', async () => {
    vi.mocked(store.conLlave).mockResolvedValueOnce({ repetido: true, resultado: { processed: 1, errors: [] } } as never);
    const r = await cli([...POST, '--yes', '--idempotency-key', 'k1']);
    expect(r.err).toContain('Idempotency key already spent: the recorded result is returned and nothing was posted again.\n');
  });

  it('says in English what it writes, for the audit trail', async () => {
    const r = await cli(['depreciation', 'run', '--entity', 'ent-1', '--period', '2026-08']);
    const post = r.program.commands.find((c) => c.name() === 'depreciation')!.commands.find((c) => c.name() === 'post')!;
    expect(riskOf(post)!.writes).toBe('journal_entries + journal_entry_lines (one entry per asset), depreciation_schedules, fixed_assets');
  });
});

describe('I8.5 · asset create speaks by key', () => {
  // MNE-001-881: the help offers the five methods a registration takes.
  it('the help of --method and --tax-method does not offer units of production', async () => {
    const { program } = await cli(RUN);
    const create = program.commands.find((c) => c.name() === 'asset')!.commands.find((c) => c.name() === 'create')!;
    const five = 'straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs';
    const help = (flag: string) => create.options.find((o) => o.long === flag)!.description;
    expect(help('--method')).toBe(`BOOK depreciation method: ${five}`);
    expect(help('--tax-method')).toBe(`TAX depreciation method: ${five}`);
  });

  it('the dry run says the transaction was rolled back, in both languages', async () => {
    const args = ['asset', 'create', 'Servidor', '--entity', 'ent-1', '--category', 'Equipo de Cómputo',
      '--cost', '100000', '--acquired', '2026-03-20', '--capitalized', 'yes', '--dry-run'];
    const r = await cli(args);
    expect(r.errs).toEqual([]);
    expect(r.err).toContain('Dry run: the transaction was rolled back. No asset was created.\n');
    setLanguage('es');
    const spanish = await cli(args);
    expect(spanish.err).toContain('Ensayo: la transacción se deshizo. No se creó ningún activo.');
  });

  // MNE-001-846 (#1370): the warnings the registration returns are keys.
  it('a warning of the registration reads in the language of the session', async () => {
    const card = await vi.mocked(crearActivo)('ent-1', {} as never, 'u-1');
    const warned = { ...card, avisos: [{ key: 'assets.asset.create.base_undecided', params: { base: 'vida_util_nif' } }] } as const;
    vi.mocked(crearActivo).mockResolvedValueOnce(warned as never).mockResolvedValueOnce(warned as never);
    const args = ['asset', 'create', 'Servidor', '--entity', 'ent-1', '--category', 'Equipo de Cómputo',
      '--cost', '100000', '--acquired', '2026-03-20', '--capitalized', 'yes', '--dry-run'];
    expect((await cli(args)).err).toContain(
      '  ⚠ Depreciation runs on vida_util_nif because nobody has answered `base_depreciacion`: it is the declared default, not a choice of the firm.\n'
    );
    setLanguage('es');
    expect((await cli(args)).err).toContain(
      '  ⚠ Rige la depreciación vida_util_nif porque nadie ha contestado `base_depreciacion`: es el defecto declarado, no una elección del despacho.\n'
    );
  });
});

// MNE-001-880 (#1069), part 1. Texts written by hand, before the code.
describe('MNE-001-880 · asset edit speaks by key', () => {
  const EDIT = ['asset', 'edit', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'Cost mistyped'];
  const edited = (changes: Array<{ field: string; before: string; after: string }>, startRederived = false) =>
    ({ id: 'fa-7', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', changes, startRederived }) as never;
  const leaf = async () =>
    (await cli(RUN)).program.commands.find((c) => c.name() === 'asset')!.commands.find((c) => c.name() === 'edit')!;

  it('hands the service what was typed and nothing else, with the reason and the person', async () => {
    vi.mocked(editAsset).mockResolvedValue(edited([{ field: 'acquisition_cost', before: '4890000.0000', after: '489000.0000' }]));
    const r = await cli([...EDIT, '--cost', '489,000.00', '--json']);
    expect(r.errs).toEqual([]);
    const [entity, asset, changes, reason, user, opts] = vi.mocked(editAsset).mock.calls.at(-1)!;
    expect([entity, asset, reason, user, opts]).toEqual(['ent-1', 'AF-2026-00007', 'Cost mistyped', 'u-1', { client: undefined }]);
    expect(JSON.parse(JSON.stringify(changes))).toEqual({ acquisition_cost: '489000.0000' });
    expect(r.out).toContain('"before": "4890000.0000"');
    expect(r.out).toContain('"after": "489000.0000"');
  });

  it('the dry run goes through the real path on a transaction it rolls back, and a start that moved is named, in both languages', async () => {
    vi.mocked(editAsset).mockResolvedValue(edited([
      { field: 'acquisition_date', before: '2026-01-08', after: '2026-03-20' },
      { field: 'depreciation_start_date', before: '2026-01-01', after: '2026-03-01' },
    ], true));
    const args = [...EDIT, '--acquired', '2026-03-20', '--dry-run'];
    const r = await cli(args);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(editAsset).mock.calls.at(-1)![5]).toEqual({ client: {} });
    expect(r.err).toContain(
      'The start of depreciation moved from 2026-01-01 to 2026-03-01: it follows the acquisition date, by ' +
        '`convencion_primer_mes` on the panel, unless --in-service is given.'
    );
    expect(r.err).toContain('Dry run: it really was written, and then rolled back.');
    setLanguage('es');
    const spanish = await cli(args);
    expect(spanish.err).toContain(
      'El inicio de la depreciación pasó de 2026-01-01 a 2026-03-01: sigue a la fecha de adquisición, según ' +
        '`convencion_primer_mes` del panel, salvo que se dé --in-service.'
    );
  });

  it('the refusal of an asset with posted months names the reversal and asset dispose, in both languages', () => {
    const key = 'error.VALIDATION_ERROR.asset.edit_has_posted_months';
    expect(t(key, { asset: 'AF-2026-00007', months: 1, entries: 'DEP-0003', more: 0 }, 'en')).toBe(
      'AF-2026-00007 cannot be edited: it has depreciation posted in 1 month (DEP-0003), computed from the values ' +
        'you want to change. Reverse those entries first (mnemosine entry reverse <number> --reason "..."): a reversed ' +
        'month is owed again, and the next run posts it from the corrected values. To take the asset off the ' +
        'books instead: mnemosine asset dispose. Nothing was changed.'
    );
    expect(t(key, { asset: 'AF-2026-00007', months: 8, entries: 'DEP-0003, DEP-0009', more: 6 }, 'es')).toBe(
      'AF-2026-00007 no se puede editar: tiene depreciación contabilizada en 8 meses (DEP-0003, DEP-0009 y 6 más), ' +
        'calculada con los valores que quieres cambiar. Reversa primero esas pólizas (mnemosine entry reverse <numero> ' +
        '--reason "..."): un mes reversado vuelve a deberse, y la siguiente corrida lo contabiliza con los valores ' +
        'corregidos. Para sacar el activo de los libros: mnemosine asset dispose. No se cambió nada.'
    );
  });

  it('asks for a reason, offers the five methods of registration, and keeps the agent out', async () => {
    const calls = vi.mocked(editAsset).mock.calls.length;
    await expect(cli(['asset', 'edit', 'AF-2026-00007', '--entity', 'ent-1', '--cost', '1'])).rejects.toThrow(/--reason <text>/);
    const blank = await cli(['asset', 'edit', 'AF-2026-00007', '--entity', 'ent-1', '--cost', '1', '--reason', '  ']);
    expect((blank.errs[0] as CliError).message).toBe("error: required option '--reason <text>' not specified");
    const typo = await cli([...EDIT, '--method', 'units_of_production_x']);
    expect((typo.errs[0] as CliError).message).toContain('--method "units_of_production_x" does not exist');
    expect(vi.mocked(editAsset).mock.calls.length).toBe(calls);

    const edit = await leaf();
    expect(edit.options.find((o) => o.long === '--method')!.description).toBe(
      'BOOK depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs'
    );
    expect(riskOf(edit)).toMatchObject({ risk: 'escritura', agentAllowed: false });
    expect(riskOf(edit)!.writes).toBe(
      'fixed_assets (the columns given, only while no depreciation row is live) + audit_log; no journal entry'
    );
  });
});

// MNE-001-880 (#1069), part 2. Texts written by hand, before the code.
describe('MNE-001-880 · asset retire speaks by key', () => {
  const RETIRE = ['asset', 'retire', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'Engine seized'];
  const retired = (months: string[]) =>
    ({ id: 'fa-7', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', from: 'active', to: 'inactive', effective: '2026-08-20', months }) as never;
  const back = (months: string[]) =>
    ({ id: 'fa-7', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', from: 'inactive', to: 'active', effective: '2026-08-20', months }) as never;

  it('retires as of the day given, and names the months already posted, which stand, in both languages', async () => {
    vi.mocked(retireAsset).mockResolvedValue(retired(['Periodo 8/2026 (JE-000031)', 'Periodo 9/2026 (JE-000044)']));
    const args = [...RETIRE, '--effective', '2026-08-20'];
    const r = await cli(args);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(retireAsset).mock.calls.at(-1)).toEqual(['ent-1', 'AF-2026-00007', '2026-08-20', 'Engine seized', 'u-1', { client: undefined }]);
    expect(r.err).toBe(
      'AF-2026-00007 is retired as of 2026-08-20: the monthly run no longer takes it, and its card keeps what was posted. ' +
        'To bring it back: mnemosine asset retire AF-2026-00007 --undo --reason "...".\n' +
        '  ⚠ 2 months already posted on or after that date stand: Periodo 8/2026 (JE-000031), Periodo 9/2026 (JE-000044). ' +
        'Nothing already posted is changed: reverse by hand what should not have been posted ' +
        '(mnemosine entry reverse <number> --reason "...").\n'
    );
    setLanguage('es');
    vi.mocked(retireAsset).mockResolvedValue(retired(['Periodo 8/2026 (JE-000031)']));
    expect((await cli(args)).err).toBe(
      'AF-2026-00007 queda retirado desde el 2026-08-20: la corrida mensual ya no lo toma, y su ficha conserva lo ' +
        'contabilizado. Para devolverlo al uso: mnemosine asset retire AF-2026-00007 --undo --reason "...".\n' +
        '  ⚠ 1 mes ya contabilizado en esa fecha o después se queda como está: Periodo 8/2026 (JE-000031). ' +
        'Lo ya contabilizado no se cambia: reversa a mano lo que no debió contabilizarse ' +
        '(mnemosine entry reverse <numero> --reason "...").\n'
    );
  });

  it('--undo brings it back on the real path, posts nothing for the months skipped and names them, in both languages', async () => {
    vi.mocked(undoAssetRetirement).mockResolvedValue(back(['Periodo 9/2026', 'Periodo 10/2026']));
    const args = [...RETIRE, '--undo', '--dry-run'];
    const r = await cli(args);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(undoAssetRetirement).mock.calls.at(-1)).toEqual(['ent-1', 'AF-2026-00007', 'Engine seized', 'u-1', { client: {} }]);
    expect(r.err).toBe(
      'AF-2026-00007 is in use again (it was retired as of 2026-08-20): the monthly run takes it from the next month it ' +
        'runs. Nothing was posted for the months it skipped.\n' +
        '  ⚠ 2 months have no depreciation for it: Periodo 9/2026, Periodo 10/2026. Catching them up is yours: run each one ' +
        '(mnemosine depreciation post --period <month>).\n' +
        'Dry run: it really was written, and then rolled back.\n'
    );
    setLanguage('es');
    vi.mocked(undoAssetRetirement).mockResolvedValue(back([]));
    expect((await cli([...RETIRE, '--undo'])).err).toBe(
      'AF-2026-00007 vuelve al uso (estaba retirado desde el 2026-08-20): la corrida mensual lo toma desde el siguiente ' +
        'mes que corra. No se contabilizó nada por los meses que se saltó.\n'
    );
  });

  it('asks for one of --effective or --undo, a real day and a reason, before any connection', async () => {
    const before = [vi.mocked(retireAsset).mock.calls.length, vi.mocked(undoAssetRetirement).mock.calls.length];
    for (const args of [RETIRE, [...RETIRE, '--effective', '2026-08-20', '--undo']]) {
      const e = (await cli(args)).errs[0] as CliError;
      expect(e.message).toBe(
        'Say which: --effective <date> retires the asset, --undo brings back one that was retired. Not both, and not neither.'
      );
      expect(e.localized('es')).toBe(
        'Di cuál: --effective <fecha> retira el activo, --undo devuelve al uso uno que fue retirado. No los dos, y no ninguno.'
      );
    }
    expect(((await cli([...RETIRE, '--effective', '2026-02-30'])).errs[0] as CliError).message).toContain('--effective');
    await expect(cli(['asset', 'retire', 'AF-2026-00007', '--entity', 'ent-1', '--undo'])).rejects.toThrow(/--reason <text>/);
    expect([vi.mocked(retireAsset).mock.calls.length, vi.mocked(undoAssetRetirement).mock.calls.length]).toEqual(before);
  });

  it('the refusals read as written, in both languages', () => {
    expect(t('error.VALIDATION_ERROR.asset.retire_effective_future', { effective: '2026-09-01', today: '2026-08-20' }, 'en')).toBe(
      "The retirement cannot take effect on 2026-09-01: today is 2026-08-20 in the entity's time zone, and a retired asset " +
        'stops depreciating at once. Run this command on that day. Nothing was changed.'
    );
    expect(t('error.VALIDATION_ERROR.asset.retire_not_active', { asset: 'AF-2026-00007', status: 'inactive' }, 'es')).toBe(
      'AF-2026-00007 está en estado inactive, no activo: no hay nada que retirar. Para devolverlo al uso: mnemosine asset ' +
        'retire AF-2026-00007 --undo --reason "...". No se cambió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.retire_not_active', { asset: 'AF-2026-00007', status: 'disposed' }, 'en')).toBe(
      'AF-2026-00007 is disposed, not active: there is nothing to retire. Nothing was changed.'
    );
    expect(t('error.VALIDATION_ERROR.asset.retire_undo_not_retired', { asset: 'AF-2026-00007', status: 'inactive' }, 'en')).toBe(
      'AF-2026-00007 is inactive and the last change of its state is not an `asset retire`: there is nothing to undo. ' +
        'Nothing was changed.'
    );
    expect(
      t('error.VALIDATION_ERROR.asset.retire_effective_before_service', { asset: 'AF-2026-00007', effective: '2025-12-31', start: '2026-01-01' }, 'es')
    ).toBe(
      'AF-2026-00007 no se puede retirar con fecha 2025-12-31: su depreciación empieza el 2026-01-01. Un activo que nunca ' +
        'estuvo en servicio se corrige con `asset edit`. No se cambió nada.'
    );
  });
});

describe('MNE-001-879 part 2 · asset restore speaks by key', () => {
  const RESTORE = ['asset', 'restore', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'Repaired by the insurer'];
  const restored = (status: string, owed: string[]) =>
    ({
      asset_number: 'AF-2026-00007', asset_name: 'Camioneta', status, disposal_entry: 'JE-000052',
      reversal_entry: 'JE-000061', reversal_id: 'je-61', date: '2026-07-10', owed, proceeds: '0.00',
    }) as never;

  it('rehearses, asks, then undoes the disposal on the real path, and names the months the run owes, in both languages', async () => {
    vi.mocked(restoreDisposedAsset).mockResolvedValue(restored('active', ['Periodo 6/2026', 'Periodo 7/2026']));
    const asked: string[] = [];
    const r = await cli([...RESTORE, '--date', '2026-07-10'], async (q) => { asked.push(q); return true; });
    expect(r.errs).toEqual([]);
    expect(vi.mocked(restoreDisposedAsset).mock.calls.slice(-2)).toEqual([
      ['ent-1', 'AF-2026-00007', 'Repaired by the insurer', 'u-1', { date: '2026-07-10', client: {} }],
      ['ent-1', 'AF-2026-00007', 'Repaired by the insurer', 'u-1', { date: '2026-07-10', client: undefined }],
    ]);
    expect(asked).toEqual([
      'Undo the disposal of AF-2026-00007 in Demo Activos SA: entry JE-000052 is reversed on 2026-07-10 and the asset goes back to active?',
    ]);
    expect(r.err).toBe(
      'The disposal of AF-2026-00007 is undone: entry JE-000052 is reversed by JE-000061 on 2026-07-10, its cost and its ' +
        'accumulated depreciation are back on the books, and it is active again.\n' +
        '  ⚠ 2 months of its life have no depreciation since the disposal: Periodo 6/2026, Periodo 7/2026. The monthly run ' +
        'takes them again: run each one (mnemosine depreciation post --period <month>).\n'
    );
    setLanguage('es');
    vi.mocked(restoreDisposedAsset).mockResolvedValue(restored('inactive', []));
    expect((await cli([...RESTORE, '--yes'])).err).toBe(
      'Se deshizo la baja de AF-2026-00007: la póliza JE-000052 queda reversada por JE-000061 el 2026-07-10, su costo y ' +
        'su depreciación acumulada vuelven a los libros, y vuelve a estar en estado inactive.\n'
    );
    expect(vi.mocked(restoreDisposedAsset).mock.calls.at(-1)).toEqual([
      'ent-1', 'AF-2026-00007', 'Repaired by the insurer', 'u-1', { date: undefined, client: undefined },
    ]);
  });

  it('--dry-run is the rehearsal alone; a «no» writes nothing; with no terminal it needs --yes', async () => {
    vi.mocked(restoreDisposedAsset).mockResolvedValue(restored('active', []));
    const before = vi.mocked(restoreDisposedAsset).mock.calls.length;
    const dry = await cli([...RESTORE, '--dry-run']);
    expect(dry.errs).toEqual([]);
    expect(dry.err).toContain('Dry run: it really was written, and then rolled back.');
    expect(vi.mocked(restoreDisposedAsset).mock.calls.length - before).toBe(1);
    expect(vi.mocked(restoreDisposedAsset).mock.calls.at(-1)?.[4]).toEqual({ date: undefined, client: {} });

    const no = await cli(RESTORE, async () => false);
    expect(no.code).toBe(ExitCode.ABORTED);
    expect(vi.mocked(restoreDisposedAsset).mock.calls.length - before).toBe(2);

    const stdinTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      const blind = await cli(RESTORE);
      expect(blind.code).toBe(ExitCode.ABORTED);
      expect((blind.errs[0] as CliError).message).toMatch(/there is no terminal to ask on\. Re-run with --yes/);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: stdinTTY, configurable: true });
    }
    expect(vi.mocked(restoreDisposedAsset).mock.calls.length - before).toBe(3);
  });

  it('asks for a real day and a reason before any connection', async () => {
    const before = vi.mocked(restoreDisposedAsset).mock.calls.length;
    expect(((await cli([...RESTORE, '--date', '2026-02-30', '--yes'])).errs[0] as CliError).message).toContain('--date');
    await expect(cli(['asset', 'restore', 'AF-2026-00007', '--entity', 'ent-1', '--yes'])).rejects.toThrow(/--reason <text>/);
    expect(vi.mocked(restoreDisposedAsset).mock.calls.length).toBe(before);
  });

  it('the refusals read as written, in both languages', () => {
    expect(t('error.VALIDATION_ERROR.asset.restore_not_disposed', { asset: 'AF-2026-00007', status: 'active' }, 'en')).toBe(
      'AF-2026-00007 is active: no approved disposal of it stands, so there is nothing to undo. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.restore_not_disposed', { asset: 'AF-2026-00007', status: 'active' }, 'es')).toBe(
      'AF-2026-00007 está en estado active: no hay una baja aprobada que siga en pie, así que no hay nada que deshacer. No se escribió nada.'
    );
    const date = { asset: 'AF-2026-00007', date: '2026-06-14', disposed: '2026-06-15', today: '2026-07-20' };
    expect(t('error.VALIDATION_ERROR.asset.restore_date', date, 'en')).toBe(
      'The disposal of AF-2026-00007 cannot be undone on 2026-06-14: the reversal is dated between the disposal, ' +
        "2026-06-15, and today, 2026-07-20, in the entity's time zone. Nothing was written."
    );
    expect(t('error.VALIDATION_ERROR.asset.restore_date', date, 'es')).toBe(
      'La baja de AF-2026-00007 no se puede deshacer el 2026-06-14: la reversa se fecha entre la baja, el 2026-06-15, y ' +
        'hoy, 2026-07-20, en la zona horaria de la entidad. No se escribió nada.'
    );
    const closed = { asset: 'AF-2026-00007', periods: 'Periodo 6/2026 (hard_close)' };
    expect(t('error.VALIDATION_ERROR.asset.restore_period_closed', closed, 'en')).toBe(
      'The disposal of AF-2026-00007 cannot be undone: Periodo 6/2026 (hard_close) is closed, and the reversal posts there or ' +
        'the monthly run would have to depreciate the asset there again. Reopen it first, or date the undo in an open ' +
        'month. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.restore_period_closed', closed, 'es')).toBe(
      'La baja de AF-2026-00007 no se puede deshacer: Periodo 6/2026 (hard_close) está cerrado, y ahí se contabiliza la ' +
        'reversa o la corrida mensual tendría que volver a depreciar el activo. Reábrelo primero, o fecha el deshacer en ' +
        'un mes abierto. No se escribió nada.'
    );
  });

  it('the refusal of a plain reversal now names the door that undoes a disposal, in both languages', () => {
    const p = { entry: 'JE-000052', asset: 'AF-2026-00007' };
    expect(t('error.ASSET_DISPOSAL_NOT_REVERSIBLE', p, 'en')).toBe(
      'Entry JE-000052 disposed of asset AF-2026-00007: reversing or voiding it alone would put the cost back on the books ' +
        'while the asset stays disposed and the monthly run skips it. Undo the disposal with mnemosine asset restore ' +
        'AF-2026-00007 --reason "...": it reverses this entry and gives the asset back its state in one step. Nothing was written.'
    );
    expect(t('error.ASSET_DISPOSAL_NOT_REVERSIBLE', p, 'es')).toBe(
      'La póliza JE-000052 dio de baja el activo AF-2026-00007: reversarla o anularla sola devolvería el costo a los ' +
        'libros con el activo dado de baja y la corrida mensual saltándolo. Deshaz la baja con mnemosine asset restore ' +
        'AF-2026-00007 --reason "...": reversa esta póliza y le devuelve al activo su estado en un solo paso. No se escribió nada.'
    );
  });
});

describe('MNE-001-879 part 3 · asset dispose --proceeds speaks by key', () => {
  const DISPOSE = ['asset', 'dispose', 'AF-2026-00007', '--entity', 'ent-1', '--date', '2026-07-20', '--reason', 'Sold to a dealer'];
  const SALE = [...DISPOSE, '--proceeds', '400,000.00', '--proceeds-account', '1111'];
  const draft = (proceeds: string, account: string | null, gainLoss: string) =>
    ({
      draft_id: 'dr-9', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', date: '2026-07-20', through: '2026-06-30',
      cost: '489000.00', accumulated: '61125.00', book_value: '427875.00', proceeds, proceeds_account: account,
      vat: '0.00', vat_account: null, cfdi: null, gain_loss: gainLoss, unposted: [],
    }) as never;

  it('passes the sale to the service at the cent, and says the loss, in both languages', async () => {
    vi.mocked(disposeAsset).mockResolvedValue(draft('400000.00', '1111', '-27875.00'));
    const r = await cli(SALE);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(disposeAsset).mock.calls.at(-1)).toEqual([
      'ent-1', 'AF-2026-00007', '2026-07-20', 'Sold to a dealer', 'u-1',
      { client: undefined, proceeds: '400000.0000', proceedsAccount: '1111' },
    ]);
    expect(r.err).toBe(
      'The sale of AF-2026-00007 waits in mnemosine review (draft dr-9): it cancels 489000.00 of cost and 61125.00 of ' +
        'accumulated depreciation, depreciated through 2026-06-30, charges the 400000.00 received to 1111, and books ' +
        '27875.00 of loss. The VAT of the sale is not in it. Nothing is posted, and the asset keeps depreciating, until a ' +
        'person approves it.\n'
    );
    setLanguage('es');
    vi.mocked(disposeAsset).mockResolvedValue(draft('457875.00', '1111', '30000.00'));
    expect((await cli(SALE)).err).toBe(
      'La venta de AF-2026-00007 espera en mnemosine review (borrador dr-9): cancela 489000.00 de costo y 61125.00 de ' +
        'depreciación acumulada, depreciado hasta el 2026-06-30, carga los 457875.00 recibidos a 1111, y lleva 30000.00 a ' +
        'utilidad. El IVA de la venta no va en ella. No se contabiliza nada, y el activo se sigue depreciando, hasta que ' +
        'una persona la apruebe.\n'
    );
  });

  it('with no proceeds it is the disposal of part 1, and the service gets no sale', async () => {
    vi.mocked(disposeAsset).mockResolvedValue(draft('0.00', null, '-427875.00'));
    const r = await cli(DISPOSE);
    expect(vi.mocked(disposeAsset).mock.calls.at(-1)?.[5]).toEqual({ client: undefined });
    expect(r.err).toMatch(/^The disposal of AF-2026-00007 waits in mnemosine review \(draft dr-9\)/);
  });

  it('asks for both flags, and for an amount, before any connection', async () => {
    const before = vi.mocked(disposeAsset).mock.calls.length;
    expect(((await cli([...DISPOSE, '--proceeds', '400000'])).errs[0] as CliError).message).toContain('--proceeds-account <code>');
    expect(((await cli([...DISPOSE, '--proceeds-account', '1111'])).errs[0] as CliError).message).toContain('--proceeds <amount>');
    expect(((await cli([...DISPOSE, '--proceeds', 'cuatro', '--proceeds-account', '1111'])).errs[0] as CliError).message).toContain('--proceeds');
    expect(vi.mocked(disposeAsset).mock.calls.length).toBe(before);
  });

  it('asset restore says a sale was taken back whole', async () => {
    vi.mocked(restoreDisposedAsset).mockResolvedValue({
      asset_number: 'AF-2026-00007', asset_name: 'Camioneta', status: 'active', disposal_entry: 'JE-000052',
      reversal_entry: 'JE-000061', reversal_id: 'je-61', date: '2026-07-10', owed: [], proceeds: '180000.00',
    } as never);
    const r = await cli(['asset', 'restore', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'Backed out', '--yes']);
    expect(r.err).toContain('  It was a sale: the reversal also takes back the 180000.00 charged for it and its gain or loss.\n');
    expect(t('assets.asset.restore.sale', { proceeds: '180000.00' }, 'es')).toBe(
      'Fue una venta: la reversa también deshace los 180000.00 cargados por ella y su utilidad o pérdida.'
    );
  });

  it('the refusals read as written, in both languages', () => {
    const p = { asset: 'AF-2026-00007', account: '1120' };
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_account_receivables', p, 'en')).toBe(
      'The proceeds of AF-2026-00007 cannot be charged to 1120: it is the receivables control account, whose balance ' +
        'must match the open invoices, and a line there with no invoice would stop the close. Charge them to the bank ' +
        'they were paid into, or to another receivable. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_account_receivables', p, 'es')).toBe(
      'El importe de la venta de AF-2026-00007 no se puede cargar a 1120: es la cuenta de control de clientes, cuyo ' +
        'saldo debe casar con las facturas abiertas, y un renglón ahí sin factura detendría el cierre. Cárgalo al banco ' +
        'donde se cobró, o a otra cuenta por cobrar. No se escribió nada.'
    );
    const invalid = { asset: 'AF-2026-00007', account: '1230' };
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_account_invalid', invalid, 'en')).toBe(
      'The proceeds of AF-2026-00007 cannot be charged to 1230: it must be an active detail asset account of this ' +
        "entity that takes manual entries, a bank or a receivable, and not the asset's own account. Nothing was written."
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_account_invalid', invalid, 'es')).toBe(
      'El importe de la venta de AF-2026-00007 no se puede cargar a 1230: debe ser una cuenta de activo de detalle, ' +
        'activa, de esta entidad y que acepte pólizas manuales, un banco o una cuenta por cobrar, y no la cuenta del ' +
        'propio activo. No se escribió nada.'
    );
    const amount = { asset: 'AF-2026-00007', proceeds: '100000.005' };
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_invalid', amount, 'en')).toBe(
      'The proceeds of AF-2026-00007 must be more than zero and at the cent; got 100000.005. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_invalid', amount, 'es')).toBe(
      'El importe de la venta de AF-2026-00007 debe ser mayor que cero y al centavo; se recibió 100000.005. No se escribió nada.'
    );
    const role = { asset: 'AF-2026-00007', role: 'utilidad_venta_activo' };
    expect(t('error.VALIDATION_ERROR.asset.dispose_no_gain_account', role, 'en')).toBe(
      'No account is mapped to the role utilidad_venta_activo, where the gain on the sale of AF-2026-00007 would go. ' +
        'Seed it with mnemosine account role seed. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_no_gain_account', role, 'es')).toBe(
      'Ninguna cuenta tiene el rol utilidad_venta_activo, a donde iría la utilidad en la venta de AF-2026-00007. ' +
        'Siémbralo con mnemosine account role seed. No se escribió nada.'
    );
    const changed = { asset: 'AF-2026-00007', proceeds: '400000.00', account: '1111' };
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_changed', changed, 'en')).toBe(
      'The approved lines of the sale of AF-2026-00007 do not charge its proceeds, 400000.00, to 1111: a correction ' +
        'may move the gain or the loss, not what was received. Approve it as proposed, or reject it and run asset ' +
        'dispose again. Nothing was posted.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_proceeds_changed', changed, 'es')).toBe(
      'Los renglones aprobados de la venta de AF-2026-00007 no cargan su importe, 400000.00, a 1111: una corrección ' +
        'puede mover la utilidad o la pérdida, no lo recibido. Apruébala como se propuso, o recházala y vuelve a correr ' +
        'asset dispose. No se contabilizó nada.'
    );
  });
});

describe('MNE-001-1028 part 1 · asset dispose --cfdi-uuid speaks by key', () => {
  const UUID = '0B6C9F2E-1D3A-4E5F-8A7B-9C0D1E2F3A4B';
  const DISPOSE = ['asset', 'dispose', 'AF-2026-00007', '--entity', 'ent-1', '--date', '2026-06-15', '--reason', 'Sold to a dealer'];
  const SALE = [...DISPOSE, '--cfdi-uuid', UUID, '--proceeds-account', '1111'];
  const draft = {
    draft_id: 'dr-9', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', date: '2026-06-15', through: '2026-05-31',
    cost: '300000.00', accumulated: '150000.00', book_value: '150000.00', proceeds: '180000.00', proceeds_account: '1111',
    vat: '28800.00', vat_account: '2120', cfdi: UUID, gain_loss: '30000.00', unposted: [],
  } as never;

  it('passes the CFDI to the service, and says the total, the VAT and the gain, in both languages', async () => {
    vi.mocked(disposeAsset).mockResolvedValue(draft);
    const r = await cli(SALE);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(disposeAsset).mock.calls.at(-1)).toEqual([
      'ent-1', 'AF-2026-00007', '2026-06-15', 'Sold to a dealer', 'u-1', { client: undefined, cfdi: UUID, proceedsAccount: '1111' },
    ]);
    expect(r.err).toBe(
      `The sale of AF-2026-00007 with CFDI ${UUID} waits in mnemosine review (draft dr-9): it cancels 300000.00 of cost and ` +
        '150000.00 of accumulated depreciation, depreciated through 2026-05-31, charges the 208800.00 received to 1111, ' +
        'credits its 28800.00 of VAT to 2120, and books 30000.00 of gain on the price of 180000.00. The CFDI is linked to ' +
        'the draft, so cfdi post will not book it as a second sale. Nothing is posted, and the asset keeps depreciating, ' +
        'until a person approves it.\n'
    );
    setLanguage('es');
    expect((await cli(SALE)).err).toBe(
      `La venta de AF-2026-00007 con el CFDI ${UUID} espera en mnemosine review (borrador dr-9): cancela 300000.00 de ` +
        'costo y 150000.00 de depreciación acumulada, depreciado hasta el 2026-05-31, carga los 208800.00 recibidos a 1111, ' +
        'abona sus 28800.00 de IVA a 2120, y lleva 30000.00 a utilidad sobre el precio de 180000.00. El CFDI queda ligado ' +
        'al borrador, así que cfdi post no lo registrará como una segunda venta. No se contabiliza nada, y el activo se ' +
        'sigue depreciando, hasta que una persona la apruebe.\n'
    );
  });

  it('asks for the account of the proceeds before any connection, and lists the flag', async () => {
    const before = vi.mocked(disposeAsset).mock.calls.length;
    expect(((await cli([...DISPOSE, '--cfdi-uuid', UUID])).errs[0] as CliError).message).toContain('--proceeds-account <code>');
    expect(vi.mocked(disposeAsset).mock.calls.length).toBe(before);
    expect(t('help.asset.dispose.option.cfdi_uuid', {}, 'en')).toBe(
      'a sale with its CFDI: the UUID of the sale invoice this entity issued, whose price and VAT the draft takes; goes ' +
        'with --proceeds-account, instead of --proceeds'
    );
  });

  it('asset restore says the CFDI is open again', async () => {
    vi.mocked(restoreDisposedAsset).mockResolvedValue({
      asset_number: 'AF-2026-00007', asset_name: 'Camioneta', status: 'active', disposal_entry: 'JE-000052',
      reversal_entry: 'JE-000061', reversal_id: 'je-61', date: '2026-07-10', owed: [], proceeds: '180000.00', cfdi: UUID,
    } as never);
    const r = await cli(['asset', 'restore', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'Backed out', '--yes']);
    expect(r.err).toContain(`  Its CFDI ${UUID} is open again: link it to the next disposal with asset dispose --cfdi-uuid.\n`);
    expect(t('assets.asset.restore.cfdi', { cfdi: UUID }, 'es')).toBe(
      `Su CFDI ${UUID} vuelve a estar abierto: lígalo a la siguiente baja con asset dispose --cfdi-uuid.`
    );
  });

  it('the refusals and the review line read as written, in both languages', () => {
    const p = { asset: 'AF-2026-00007', cfdi: UUID };
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_with_proceeds', p, 'en')).toBe(
      `The sale of AF-2026-00007 takes its price from CFDI ${UUID}: give --cfdi-uuid or --proceeds, not both. Nothing was written.`
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_not_issued', p, 'es')).toBe(
      `El CFDI ${UUID} no es una factura de venta (Ingreso) emitida por esta entidad, así que no puede ser la venta de ` +
        'AF-2026-00007. No se escribió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_not_open', { ...p, status: 'completed', draft: 'none' }, 'en')).toBe(
      `CFDI ${UUID} cannot be the sale of AF-2026-00007: its pre-registration is completed, already posted as a customer ` +
        'invoice or as the sale of an asset. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_not_open', { ...p, status: 'draft', draft: 'dr-9' }, 'es')).toBe(
      `El CFDI ${UUID} no puede ser la venta de AF-2026-00007: el borrador dr-9 ya lo toma; apruébalo o recházalo con: ` +
        'mnemosine review. No se escribió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_unsupported', { ...p, reason: 'ppd', detail: 'PPD' }, 'en')).toBe(
      `CFDI ${UUID} cannot be the sale of AF-2026-00007 yet: it is PPD, and its VAT is owed only when it is collected ` +
        '(LIVA art. 1o.-B); a disposal has no invoice whose collection would release it. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_unsupported', { ...p, reason: 'taxes', detail: '189600.00' }, 'es')).toBe(
      `El CFDI ${UUID} todavía no puede ser la venta de AF-2026-00007: su total, 189600.00, no es su precio más su IVA: ` +
        'trae retenciones, IEPS o impuestos locales, que esta póliza no registra. No se escribió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_cfdi_unsupported', { ...p, reason: 'currency', detail: 'USD' }, 'en')).toBe(
      `CFDI ${UUID} cannot be the sale of AF-2026-00007 yet: it is in USD, not in the currency of the books, and a sale ` +
        'is not converted here. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_no_vat_account', { asset: 'AF-2026-00007', role: 'iva_trasladado' }, 'es')).toBe(
      'Ninguna cuenta tiene el rol iva_trasladado, a donde iría el IVA de la venta de AF-2026-00007. Siémbralo con ' +
        'mnemosine account role seed. No se escribió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.dispose_vat_changed', { asset: 'AF-2026-00007', vat: '28800.00', account: '2120' }, 'en')).toBe(
      'The approved lines of the sale of AF-2026-00007 do not credit the VAT of its CFDI, 28800.00, to 2120: a correction ' +
        'may move the gain or the loss, not the VAT the CFDI transferred. Approve it as proposed, or reject it and run ' +
        'asset dispose again. Nothing was posted.'
    );
    const card = { uuid: UUID, customer: 'Synthetic buyer SA', rfc: 'SIN060101AB1', method: 'PUE', total: '208,800.00' };
    expect(t('review.draft.asset_sale_cfdi', card, 'en')).toBe(
      `Approving creates no customer invoice: issued CFDI ${UUID} is the sale of an asset, and closes as this sale · ` +
        'customer Synthetic buyer SA (SIN060101AB1) · method PUE · total 208,800.00'
    );
  });
});

describe('Decision review #1505 · asset dispose --proceeds --vat-treatment speaks by key', () => {
  const SALE = [
    'asset', 'dispose', 'AF-2026-00007', '--entity', 'ent-1', '--date', '2026-06-15', '--reason', 'Sold to a dealer',
    '--proceeds', '50000.00', '--proceeds-account', '1111', '--vat-treatment', 'cfdi_to_follow',
  ];
  const draft = {
    draft_id: 'dr-9', asset_number: 'AF-2026-00007', asset_name: 'Camioneta', date: '2026-06-15', through: '2026-05-31',
    cost: '300000.00', accumulated: '150000.00', book_value: '150000.00', proceeds: '50000.00', proceeds_account: '1111',
    vat: '0.00', vat_account: null, cfdi: null, vat_treatment: 'cfdi_to_follow', gain_loss: '-100000.00', unposted: [],
  } as never;

  it('passes the treatment to the service and says it after the sale, in both languages', async () => {
    vi.mocked(disposeAsset).mockResolvedValue(draft);
    const r = await cli(SALE);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(disposeAsset).mock.calls.at(-1)?.[5]).toEqual({
      client: undefined, proceeds: '50000.0000', proceedsAccount: '1111', vatTreatment: 'cfdi_to_follow',
    });
    expect(r.err.split('\n')[1]).toBe(
      '  VAT treatment: taxed, its CFDI still to come. The IVA workpaper of the month of the sale names it, with its VAT ' +
        'pending, until a CFDI is linked to this disposal.'
    );
    setLanguage('es');
    expect((await cli(SALE)).err.split('\n')[1]).toBe(
      '  Tratamiento de IVA: gravada, con su CFDI por llegar. El papel de trabajo del IVA del mes de la venta la nombra, ' +
        'con su IVA pendiente, hasta que se ligue un CFDI a esta baja.'
    );
  });

  it('the refusal with no treatment names LIVA art. 9o. fr. IV, in both languages', () => {
    const p = { asset: 'AF-2026-00007' };
    for (const language of ['en', 'es'] as const) {
      const said = t('error.VALIDATION_ERROR.asset.dispose_vat_treatment_required', p, language);
      expect(said).toContain('LIVA art. 9o. fr. IV');
      expect(said).toContain('--vat-treatment exempt_land');
      expect(said).toContain('cfdi_to_follow');
    }
    expect(t('error.VALIDATION_ERROR.asset.dispose_vat_treatment_unused', { ...p, treatment: 'exempt_land', reason: 'cfdi' }, 'en')).toBe(
      "--vat-treatment exempt_land does not apply to AF-2026-00007: with --cfdi-uuid the VAT of the sale is its CFDI's. " +
        'Leave it out. Nothing was written.'
    );
  });
});

describe('MNE-001-917 · asset tax-schedule export speaks by key', () => {
  const EXPORT = ['asset', 'tax-schedule', 'export', '--entity', 'ent-1', '--year', '2026'];
  const row = (partial: Partial<InvestmentDeduction> = {}): InvestmentDeduction => ({
    asset_id: 'fa-1', asset_number: 'AF-2026-00001', asset_name: 'Automóvil', acquired: '2025-12-10',
    deductible_investment: '175000.00', months: 12, use_from: '2026-01', use_through: '2026-12', deduction: '43750.00',
    complete_months: null, complete_months_deduction: null,
    oldest_month: '2025-12', oldest_index: '130.000000', latest_month: '2026-06', latest_index: '136.500000',
    index_base: '2018-Jul2=100', factor: '1.0500', factor_applied: '1.0500', updated_deduction: '45937.50',
    blocked: null, reason: null, ...partial,
  });
  const schedule = (rows: InvestmentDeduction[]) => ({
    year: 2026, rows, totals: { deduction: '43750.00', updated_deduction: '45937.50' },
    blocked: rows.filter((r) => r.blocked !== null).length,
  });

  it('prints the total in both languages, and the json keeps the figures as strings', async () => {
    vi.mocked(investmentDeductionSchedule).mockResolvedValue(schedule([row()]));
    const r = await cli(EXPORT);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(investmentDeductionSchedule).mock.calls.at(-1)).toEqual(['ten-1', 'ent-1', 2026, { base: undefined }]);
    expect(r.err).toBe('Deduction of investments of 2026, 1 asset: 43750.00, updated 45937.50. Nothing was posted.\n');
    setLanguage('es');
    expect((await cli(EXPORT)).err).toBe(
      'Deducción de inversiones de 2026, 1 activo: 43750.00, actualizada 45937.50. No se contabilizó nada.\n'
    );
    const { asset_id: _id, reason: _reason, ...figures } = row();
    expect((JSON.parse((await cli([...EXPORT, '--json'])).out) as { rows: unknown[] }).rows).toEqual([figures]);
  });

  it('MNE-001-1354: names an asset registered before the complete-months rule with both figures, and exits 0', async () => {
    vi.mocked(investmentDeductionSchedule).mockResolvedValue(schedule([
      row({ asset_number: 'AF-2026-00003', months: 10, deduction: '10000.00', complete_months: 9, complete_months_deduction: '9000.00' }),
    ]));
    const r = await cli(EXPORT);
    expect(r.code).toBe(ExitCode.OK);
    expect(r.err).toContain(
      '  ⚠ AF-2026-00003 was registered before the tax schedule counted only complete months of use (LISR art. 31): 2026 holds ' +
        '10000.00 over 10 months, and complete months give 9000.00 over 9 months. Its schedule was not moved.'
    );
    setLanguage('es');
    expect((await cli(EXPORT)).err).toContain(
      '2026 tiene 10000.00 en 10 meses, y con meses completos son 9000.00 en 9 meses. Su calendario no se movió.'
    );
  });

  it('names what is not updated and exits 4; a factor below 1 is said and exits 0', async () => {
    const none = { factor: null, factor_applied: null, updated_deduction: null };
    vi.mocked(investmentDeductionSchedule).mockResolvedValue(schedule([
      row(),
      row({
        asset_number: 'AF-2026-00002', ...none, blocked: 'months_missing',
        reason: { key: 'assets.tax_schedule.blocked.months_missing', params: { count: 2, months: '2026-11, 2026-12' } },
      }),
    ]));
    const r = await cli(EXPORT);
    expect(r.code).toBe(ExitCode.VALIDATION);
    expect(r.err).toContain(
      '  ⚠ AF-2026-00002 is not updated and is not in the total: its tax calendar has no row for 2026-11, 2026-12, so the ' +
        'deduction of the year is not complete. Run those months (mnemosine depreciation post)'
    );
    setLanguage('es');
    expect((await cli(EXPORT)).err).toContain('  ⚠ AF-2026-00002 no se actualiza y no está en el total: su calendario fiscal no tiene renglón de');

    vi.mocked(investmentDeductionSchedule).mockResolvedValue(schedule([row({ factor: '0.9933', factor_applied: '1.0000' })]));
    const below = await cli(EXPORT);
    expect(below.code).toBe(ExitCode.OK);
    expect(below.err).toContain('AF-2026-00001: el factor sale en 0.9933, menor que 1, así que se aplica 1 (CFF art. 17-A).');
  });

  it('a year that is not one is a usage error, before any read', async () => {
    const before = vi.mocked(investmentDeductionSchedule).mock.calls.length;
    expect((await cli([...EXPORT.slice(0, -1), '26'])).code).toBe(ExitCode.USAGE);
    expect(vi.mocked(investmentDeductionSchedule).mock.calls.length).toBe(before);
  });
});

describe('MNE-001-885 part 2 · asset book diff speaks by key', () => {
  const DIFF = ['asset', 'book', 'diff', '--entity', 'ent-1', '--as-of', '2026-12-31'];
  const diff = (partial: Partial<BookDiff> = {}): BookDiff => ({
    as_of: '2026-12-31',
    governing_book: 'book',
    base: 'vida_util_nif',
    base_defined: false,
    rows: [
      {
        asset_id: 'fa-1', asset_number: 'AF-2026-00001', asset_name: 'Equipo de cómputo', months: 12,
        book_amount: '15625.00', tax_amount: '18750.00', difference_amount: '3125.00', missing_months: [],
      },
    ],
    totals: { book_amount: '15625.00', tax_amount: '18750.00', difference_amount: '3125.00' },
    locked: [],
    ...partial,
  });

  it('prints the three figures per asset and the total, in both languages', async () => {
    vi.mocked(assetBookDiff).mockResolvedValue(diff());
    const r = await cli(DIFF);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(assetBookDiff).mock.calls.at(-1)).toEqual(['ten-1', 'ent-1', '2026-12-31']);
    expect(r.out).toContain('AF-2026-00001');
    expect(r.out).toMatch(/15,625\.00\s+18,750\.00\s+3,125\.00/);
    expect(r.err).toBe(
      'As of 2026-12-31 the book book is the one posted (base_depreciacion = vida_util_nif). ' +
        'Total: book 15625.00, tax 18750.00, difference (tax − book) 3125.00.\n'
    );
    setLanguage('es');
    expect((await cli(DIFF)).err).toBe(
      'Al 2026-12-31 el libro que se contabiliza es book (base_depreciacion = vida_util_nif). ' +
        'Total: contable 15625.00, fiscal 18750.00, diferencia (fiscal − contable) 3125.00.\n'
    );
  });

  it('names the months the other book is missing and the asset it does not compare, in both languages', async () => {
    const row = { ...diff().rows[0], missing_months: ['2026-01', '2026-02'] };
    vi.mocked(assetBookDiff).mockResolvedValue(diff({ rows: [row], locked: ['AF-2026-00009'] }));
    const r = await cli(DIFF);
    expect(r.err).toContain(
      '  ⚠ AF-2026-00001: the tax book has no row for 2026-01, 2026-02, which the book book posted, so its column ' +
        'leaves those months out. The next depreciation run writes them (mnemosine depreciation post, or the close).\n'
    );
    expect(r.err).toContain(
      '  ⚠ AF-2026-00009 is not compared: it posted rows on the tax book, which the panel does not post now ' +
        '(base_depreciacion = vida_util_nif). The monthly run refuses it for the same reason.\n'
    );
    setLanguage('es');
    const es = await cli(DIFF);
    expect(es.err).toContain('AF-2026-00001: el libro tax no tiene renglón de 2026-01, 2026-02, que el libro book sí contabilizó');
    expect(es.err).toContain('AF-2026-00009 no se compara: contabilizó renglones en el libro tax');
  });

  it('without --as-of the service takes the entity\'s day; a day that does not exist is a usage error', async () => {
    vi.mocked(assetBookDiff).mockResolvedValue(diff());
    await cli(['asset', 'book', 'diff', '--entity', 'ent-1']);
    expect(vi.mocked(assetBookDiff).mock.calls.at(-1)).toEqual(['ten-1', 'ent-1', undefined]);

    const before = vi.mocked(assetBookDiff).mock.calls.length;
    const r = await cli(['asset', 'book', 'diff', '--entity', 'ent-1', '--as-of', '2026-02-31']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(vi.mocked(assetBookDiff).mock.calls.length).toBe(before);
  });

  it('is a read the agent may call, and the json keeps the money as strings', async () => {
    vi.mocked(assetBookDiff).mockResolvedValue(diff());
    const r = await cli([...DIFF, '--json']);
    expect(riskOf(r.program.commands.find((c) => c.name() === 'asset')!.commands.find((c) => c.name() === 'book')!
      .commands.find((c) => c.name() === 'diff')!)).toMatchObject({ risk: 'lectura', agent: true });
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual([
      {
        asset_number: 'AF-2026-00001', asset_name: 'Equipo de cómputo', months: 12,
        book_amount: '15625.00', tax_amount: '18750.00', difference_amount: '3125.00',
      },
    ]);
  });
});

describe('MNE-001-1061 · asset sale apply speaks by key', () => {
  const UUID = '6B3A0C1D-2E4F-4A5B-8C6D-7E8F9A0B1C2D';
  const APPLY = ['asset', 'sale', 'apply', 'AF-2026-00007', '--entity', 'ent-1', '--cfdi-uuid', UUID, '--reason', 'The invoice was issued'];
  const linked = (vat: string, entry: string | null) =>
    ({
      asset_number: 'AF-2026-00007', asset_name: 'Camioneta', cfdi: UUID, date: '2026-06-15', disposal_entry: 'JE-000052',
      proceeds: '50000.00', proceeds_account: '1111', vat, vat_account: entry ? '2120' : null, vat_entry: entry,
      vat_entry_id: entry ? 'je-61' : null,
    }) as never;

  it('rehearses, asks, then links on the real path, and says the VAT posted, in both languages', async () => {
    vi.mocked(applySaleCfdi).mockResolvedValue(linked('8000.00', 'JE-000061'));
    const asked: string[] = [];
    const r = await cli(APPLY, async (q) => { asked.push(q); return true; });
    expect(r.errs).toEqual([]);
    expect(vi.mocked(applySaleCfdi).mock.calls.slice(-2)).toEqual([
      ['ent-1', 'AF-2026-00007', UUID, 'The invoice was issued', 'u-1', { client: {} }],
      ['ent-1', 'AF-2026-00007', UUID, 'The invoice was issued', 'u-1', { client: undefined }],
    ]);
    expect(asked).toEqual([
      `Link CFDI ${UUID} to the sale of AF-2026-00007 in Demo Activos SA, posting its 8000.00 of VAT on 2026-06-15 (DR 1111 · CR 2120)?`,
    ]);
    expect(r.err).toBe(
      `CFDI ${UUID} is the sale of AF-2026-00007 (entry JE-000052, 50000.00 charged to 1111): its 8000.00 of VAT is posted ` +
        'on 2026-06-15 by entry JE-000061, DR 1111 · CR 2120. cfdi post will not book it as a second sale, and the IVA ' +
        'workpaper counts it in the month of the sale.\n'
    );
    setLanguage('es');
    vi.mocked(applySaleCfdi).mockResolvedValue(linked('0.00', null));
    expect((await cli([...APPLY, '--yes'])).err).toBe(
      `El CFDI ${UUID} es la venta de AF-2026-00007 (póliza JE-000052, 50000.00 cargados a 1111): no traslada IVA, y no ` +
        'se contabiliza nada. cfdi post no la registrará como una segunda venta, y el papel de trabajo del IVA la cuenta ' +
        'en el mes de la venta.\n'
    );
  });

  it('--dry-run is the rehearsal alone; the CFDI and the reason come before any connection', async () => {
    vi.mocked(applySaleCfdi).mockResolvedValue(linked('8000.00', 'JE-000061'));
    const before = vi.mocked(applySaleCfdi).mock.calls.length;
    const dry = await cli([...APPLY, '--dry-run']);
    expect(dry.errs).toEqual([]);
    expect(dry.err).toContain('Dry run: it really was written, and then rolled back.');
    expect(vi.mocked(applySaleCfdi).mock.calls.length - before).toBe(1);
    await expect(cli(['asset', 'sale', 'apply', 'AF-2026-00007', '--entity', 'ent-1', '--reason', 'x', '--yes'])).rejects.toThrow(/--cfdi-uuid <uuid>/);
    expect(vi.mocked(applySaleCfdi).mock.calls.length - before).toBe(1);
  });

  it('posts, so it is irreversible and human-only', async () => {
    vi.mocked(applySaleCfdi).mockResolvedValue(linked('8000.00', 'JE-000061'));
    const { program } = await cli([...APPLY, '--dry-run']);
    const leaf = program.commands.find((c) => c.name() === 'asset')!.commands.find((c) => c.name() === 'sale')!
      .commands.find((c) => c.name() === 'apply')!;
    expect(riskOf(leaf)).toMatchObject({ risk: 'irreversible', agent: false });
    expect(leaf.aliases()).toEqual(['aplicar']);
  });

  it('the refusals read as written, in both languages', () => {
    const price = { asset: 'AF-2026-00007', cfdi: UUID, price: '45000.00', proceeds: '50000.00' };
    expect(t('error.VALIDATION_ERROR.asset.sale_apply_price_differs', price, 'en')).toBe(
      `CFDI ${UUID} cannot be the sale of AF-2026-00007: its price is 45000.00 and the sale was approved for 50000.00. A ` +
        'different price is undone with mnemosine asset restore AF-2026-00007 and disposed of again with --cfdi-uuid. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.sale_apply_price_differs', price, 'es')).toBe(
      `El CFDI ${UUID} no puede ser la venta de AF-2026-00007: su precio es 45000.00 y la venta se aprobó por 50000.00. Un ` +
        'precio distinto se deshace con mnemosine asset restore AF-2026-00007 y se da de baja otra vez con --cfdi-uuid. No se escribió nada.'
    );
    const exempt = { asset: 'AF-2026-00008', cfdi: UUID, treatment: 'exempt_land', vat: '8000.00' };
    expect(t('error.VALIDATION_ERROR.asset.sale_apply_treatment_differs', exempt, 'en')).toContain(
      'the sale was declared exempt_land, exempt, and the CFDI transfers 8000.00 of VAT'
    );
    expect(t('error.VALIDATION_ERROR.asset.sale_apply_treatment_differs', { ...exempt, treatment: 'cfdi_to_follow', vat: '0.00' }, 'es')).toContain(
      'la venta se declaró gravada, y el CFDI no traslada IVA'
    );
    expect(t('error.ISSUED_CFDI_NOT_OPEN.asset_disposal', { uuid: UUID, asset: 'AF-2026-00007' }, 'en')).toBe(
      `CFDI ${UUID} is not open: it is the sale of asset AF-2026-00007, whose disposal booked its price, so it is not revenue ` +
        'a second time. Nothing was posted.'
    );
  });
});

describe('MNE-001-887 · asset category create speaks by key', () => {
  const CREATE = [
    'asset', 'category', 'create', 'Licencias de software', '--entity', 'ent-1', '--life-months', '36',
    '--asset-account', '1320', '--accum-account', '1329', '--expense-account', '6150',
  ];
  const created = {
    id: 'cat-9', name: 'Licencias de software', life_years: 3, life_months: 36, method: 'straight_line' as never,
    max_tax_rate: null, legal_basis: null, macrs_class: null,
    accounts: { asset: '1320', accumulated: '1329', expense: '6150' }, without_lisr_rate: false, non_depreciable: false,
  };

  it('passes the class to the service and prints it with its three account codes', async () => {
    vi.mocked(createAssetClass).mockResolvedValue(created);
    const r = await cli([...CREATE, '--lisr-rate', 'deferred_expenses', '--json']);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(createAssetClass).mock.calls.at(-1)).toEqual([
      'ent-1',
      {
        name: 'Licencias de software', lifeYears: undefined, lifeMonths: 36, method: undefined,
        assetAccount: '1320', accumulatedAccount: '1329', expenseAccount: '6150',
        lisrRate: 'deferred_expenses', macrsClass: undefined,
      },
      'u-1',
    ]);
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual([{
      id: 'cat-9', name: 'Licencias de software', life_months: 36, method: 'straight_line', max_tax_rate: null,
      legal_basis: null, macrs_class: null, non_depreciable: false, asset_account: '1320', accum_account: '1329',
      expense_account: '6150',
    }]);
  });

  it('--non-depreciable (part 2) passes land to the service and prints it with no life', async () => {
    const land = ['asset', 'category', 'create', 'Terrenos', '--entity', 'ent-1', '--non-depreciable',
      '--asset-account', '1250', '--accum-account', '1290', '--expense-account', '6140', '--json'];
    vi.mocked(createAssetClass).mockResolvedValue({
      ...created, name: 'Terrenos', life_years: null, life_months: null, non_depreciable: true,
      accounts: { asset: '1250', accumulated: '1290', expense: '6140' },
    });
    const r = await cli(land);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(createAssetClass).mock.calls.at(-1)?.[1]).toMatchObject({ name: 'Terrenos', nonDepreciable: true, lifeMonths: undefined });
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toMatchObject([{ life_months: null, non_depreciable: true, asset_account: '1250' }]);
    expect(t('error.VALIDATION_ERROR.asset.class_non_depreciable_with_life', { fields: '--life-months' }, 'en')).toBe(
      'A class created with --non-depreciable is land, which is not depreciated: it takes no --life-months. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.non_depreciable_with_life', { name: 'Terrenos', fields: 'tax_rate' }, 'es')).toBe(
      '"Terrenos" no se deprecia (terrenos): no lleva tax_rate. No se escribió nada.'
    );
  });

  it('warns on Mexican books when the class carries no LISR rate, in both languages', async () => {
    vi.mocked(createAssetClass).mockResolvedValue({ ...created, without_lisr_rate: true });
    const r = await cli(CREATE);
    expect(r.err).toBe(
      '  ⚠ "Licencias de software" carries no LISR maximum rate: under base_depreciacion = tasa_lisr its assets deduct ' +
        'on their useful life, which can be faster than the law allows. If its assets fall under a fraction of LISR ' +
        'arts. 33, 34 or 35, create it with --lisr-rate.\n'
    );
    setLanguage('es');
    expect((await cli(CREATE)).err).toContain('"Licencias de software" no lleva tasa máxima de la LISR');
    vi.mocked(createAssetClass).mockResolvedValue(created);
    expect((await cli(CREATE)).err).toBe('');
  });

  it('asks for the three accounts before any connection', async () => {
    vi.mocked(createAssetClass).mockClear();
    const missing = await cli(['asset', 'category', 'create', 'Licencias', '--entity', 'ent-1', '--life-months', '36'])
      .catch((e: unknown) => e);
    expect(String((missing as Error).message)).toContain("required option '--asset-account <codeOrId>' not specified");
    expect(vi.mocked(createAssetClass)).not.toHaveBeenCalled();
  });

  it('an unknown --method is a usage error before the service', async () => {
    vi.mocked(createAssetClass).mockClear();
    const r = await cli([...CREATE, '--method', 'by_hours']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(vi.mocked(createAssetClass)).not.toHaveBeenCalled();
  });

  it('the refusals read as written, in both languages', () => {
    expect(t('error.VALIDATION_ERROR.asset.class_name_taken', { name: 'Licencias de software' }, 'en')).toBe(
      'This entity already has a class named "Licencias de software" (names are compared without case or outer ' +
        'spaces): `asset create` finds a class by its name, and two of one name would make it ambiguous. Choose ' +
        'another name. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.class_name_taken', { name: 'Licencias de software' }, 'es')).toBe(
      'Esta entidad ya tiene una clase llamada "Licencias de software" (los nombres se comparan sin mayúsculas ni ' +
        'espacios en los extremos): `asset create` encuentra la clase por su nombre, y dos con el mismo la volverían ' +
        'ambigua. Elige otro nombre. No se escribió nada.'
    );
    const account = { field: 'asset_account', value: '1300' };
    expect(t('error.VALIDATION_ERROR.asset.class_account_unknown', account, 'en')).toBe(
      'asset_account "1300" is not an active account of this entity\'s chart that takes postings (a code or an id; ' +
        'header accounts take none). Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.class_account_unknown', account, 'es')).toBe(
      'asset_account "1300" no es una cuenta activa del catálogo de esta entidad que acepte movimientos (un código o ' +
        'un id; las cuentas de encabezado no los aceptan). No se escribió nada.'
    );
    const rate = { value: 'royalties', known: 'deferred_charges, preoperative_expenses, deferred_expenses' };
    expect(t('error.VALIDATION_ERROR.asset.class_lisr_rate_unknown', rate, 'en')).toBe(
      '--lisr-rate "royalties" is not a fraction of LISR arts. 33, 34 and 35 the system has: deferred_charges, ' +
        'preoperative_expenses, deferred_expenses. `asset category create --help` says what each one covers. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.class_lisr_rate_not_mx', {}, 'es')).toBe(
      '--lisr-rate es una tasa máxima de los arts. 33 a 35 de la LISR, y esta entidad no lleva libros mexicanos. Quítala: una ' +
        'clase sin tasa corre sobre su vida útil. No se escribió nada.'
    );
    expect(t('error.VALIDATION_ERROR.asset.class_macrs_not_us', {}, 'en')).toBe(
      '--macrs-class is a MACRS class of IRS Pub. 946, and this entity is not a United States one. Leave it out. Nothing was written.'
    );
    expect(t('error.VALIDATION_ERROR.asset.class_life_missing', {}, 'es')).toBe(
      'La clase necesita su vida útil: da --life-months o --life-years. No se escribió nada.'
    );
  });
});

// MNE-001-886 (#1069), part 1. Texts written by hand, before the code.
describe('MNE-001-886 part 1 · the opening accumulated depreciation, asset list and asset show speak by key', () => {
  const LATHE: AssetCard = {
    id: 'fa-7', asset_number: 'AF-2026-00007', asset_name: 'Torno CNC', category: 'Maquinaria y Equipo', status: 'active',
    acquisition_date: '2024-01-01', depreciation_start_date: '2024-01-01', useful_life_months: 120,
    cost: '240000.00', salvage: '0.00', opening_accumulated: '72000.00', posted_accumulated: '2000.00',
    accumulated: '74000.00', book_value: '166000.00', last_depreciation_date: '2027-01-31',
  };

  it('asset create hands the opening to the service and says it was not posted, in both languages', async () => {
    const registered = {
      ...(await vi.mocked(crearActivo).getMockImplementation()!('ent-1', {} as never, 'u-1')),
      opening_accumulated_depreciation: '72000.0000', current_book_value: '168000.0000',
    };
    vi.mocked(crearActivo).mockResolvedValue(registered);
    const args = ['asset', 'create', 'Torno CNC', '--entity', 'ent-1', '--category', 'Maquinaria', '--cost', '240000.00',
      '--acquired', '2024-01-01', '--capitalized', 'yes', '--opening-accumulated', '72,000.00'];
    const r = await cli(args);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(crearActivo).mock.calls.at(-1)?.[1]).toMatchObject({ opening_accumulated_depreciation: '72000.0000' });
    expect(r.err).toContain(
      '  ⚠ The opening accumulated depreciation of 72000.00 is on the register only: nothing was posted. It must already ' +
        'be in the ledger, in the opening balance of the accumulated depreciation account; the book value starts at 168000.00.\n'
    );
    setLanguage('es');
    expect((await cli(args)).err).toContain(
      'La depreciación acumulada de apertura de 72000.00 queda sólo en el registro: no se contabilizó nada.'
    );
    vi.mocked(crearActivo).mockReset();
  });

  it('asset show prints cost, accumulated and book value, and the arithmetic, in both languages', async () => {
    vi.mocked(showAsset).mockResolvedValue(LATHE);
    const r = await cli(['asset', 'show', 'AF-2026-00007', '--entity', 'ent-1']);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(showAsset).mock.calls.at(-1)).toEqual(['ent-1', 'AF-2026-00007']);
    expect(r.out).toMatch(/240,000\.00\s+0\.00\s+72,000\.00\s+2,000\.00\s+74,000\.00\s+166,000\.00/);
    expect(r.err).toBe(
      'AF-2026-00007: cost 240000.00 − accumulated 74000.00 (opening 72000.00, posted by this system 2000.00) = book value 166000.00.\n'
    );
    setLanguage('es');
    expect((await cli(['asset', 'show', 'AF-2026-00007', '--entity', 'ent-1'])).err).toBe(
      'AF-2026-00007: costo 240000.00 − acumulada 74000.00 (de apertura 72000.00, contabilizada por este sistema 2000.00) = valor en libros 166000.00.\n'
    );
  });

  it('asset list prints the same three figures and passes the status', async () => {
    vi.mocked(listAssets).mockResolvedValue([LATHE]);
    const r = await cli(['asset', 'list', '--entity', 'ent-1', '--status', 'active']);
    expect(r.errs).toEqual([]);
    expect(vi.mocked(listAssets).mock.calls.at(-1)).toEqual(['ent-1', { status: 'active' }]);
    expect(r.out).toMatch(/AF-2026-00007\s+Torno CNC\s+Maquinaria y Equipo\s+active\s+240,000\.00\s+74,000\.00\s+166,000\.00/);
    await cli(['asset', 'list', '--entity', 'ent-1', '-s', 'disposed']);
    expect(vi.mocked(listAssets).mock.calls.at(-1)).toEqual(['ent-1', { status: 'disposed' }]);
    await cli(['asset', 'list', '--entity', 'ent-1']);
    expect(vi.mocked(listAssets).mock.calls.at(-1)).toEqual(['ent-1', { status: undefined }]);
  });

  it('a status outside the CHECK is a usage error before any read, in both languages', async () => {
    const before = vi.mocked(listAssets).mock.calls.length;
    const r = await cli(['asset', 'list', '--entity', 'ent-1', '--status', 'sold']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect((r.errs[0] as CliError).message).toBe('The status "sold" is not one of active, inactive, disposed, fully_depreciated.');
    expect(vi.mocked(listAssets).mock.calls.length).toBe(before);
    expect((r.errs[0] as CliError).localized('es'))
      .toBe('El estatus "sold" no es ninguno de active, inactive, disposed, fully_depreciated.');
  });
});

// MNE-001-886 (#1069), part 2. Texts written by hand, before the code.
describe('MNE-001-886 part 2 · asset reconcile speaks by key and exits 4 when an account differs', () => {
  const RECONCILE = ['asset', 'reconcile', '--entity', 'ent-1', '--as-of', '2027-01-31'];
  const tie = (difference: string): RegisterTie => ({
    as_of: '2027-01-31',
    rows: [
      { account_id: 'a1', code: '1260', name: 'Maquinaria y Equipo', role: 'cost', assets: 1,
        register: '240000.00', ledger: '240000.00', difference: '0.00' },
      { account_id: 'a2', code: '1290', name: 'Depreciación Acumulada', role: 'accumulated', assets: 1,
        register: difference === '0.00' ? '74000.00' : '2000.00', ledger: '74000.00', difference },
    ],
    balanced: difference === '0.00',
  });

  it('ties: both accounts, the line that says so, exit 0, in both languages', async () => {
    vi.mocked(reconcileAssetRegister).mockResolvedValue(tie('0.00'));
    const r = await cli(RECONCILE);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(reconcileAssetRegister).mock.calls.at(-1)).toEqual(['ten-1', 'ent-1', '2027-01-31']);
    expect(r.out).toMatch(/1260\s+Maquinaria y Equipo\s+cost\s+1\s+240,000\.00\s+240,000\.00\s+0\.00/);
    expect(r.out).toMatch(/1290\s+Depreciación Acumulada\s+accumulated\s+1\s+74,000\.00\s+74,000\.00\s+0\.00/);
    expect(r.err).toBe('As of 2027-01-31 the register agrees with its 2 control accounts.\n');
    setLanguage('es');
    expect((await cli(RECONCILE)).err).toBe('Al 2027-01-31 el registro casa con sus 2 cuentas de control.\n');
  });

  it('differs: names the account with the three figures and exits 4, in both languages', async () => {
    vi.mocked(reconcileAssetRegister).mockResolvedValue(tie('72000.00'));
    const r = await cli(RECONCILE);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(ExitCode.VALIDATION);
    expect(r.err).toBe(
      '  ✘ 1290 (accumulated depreciation): register 2000.00, ledger 74000.00, difference 72000.00.\n' +
        'As of 2027-01-31, 1 of 2 control accounts differ from the register (difference = ledger − register). ' +
        'An asset the register lacks is registered with asset create; a ledger figure the register explains is corrected with an entry.\n'
    );
    setLanguage('es');
    const es = await cli(RECONCILE);
    expect(es.code).toBe(ExitCode.VALIDATION);
    expect(es.err).toContain('  ✘ 1290 (depreciación acumulada): registro 2000.00, mayor 74000.00, diferencia 72000.00.\n');
    expect(es.err).toContain('Al 2027-01-31, 1 de 2 cuentas de control difieren del registro (diferencia = mayor − registro).');
  });

  it('nothing to tie is said, and exits 0', async () => {
    vi.mocked(reconcileAssetRegister).mockResolvedValue({ as_of: '2027-01-31', rows: [], balanced: true });
    const r = await cli(RECONCILE);
    expect(r.code).toBe(ExitCode.OK);
    expect(r.err).toContain('  ⚠ As of 2027-01-31 there is nothing to tie: no asset is registered and no asset class has accounts.\n');
  });

  it('without --as-of the service picks today; a date that is not one is refused before any read', async () => {
    vi.mocked(reconcileAssetRegister).mockResolvedValue(tie('0.00'));
    await cli(['asset', 'reconcile', '--entity', 'ent-1']);
    expect(vi.mocked(reconcileAssetRegister).mock.calls.at(-1)).toEqual(['ten-1', 'ent-1', undefined]);
    const before = vi.mocked(reconcileAssetRegister).mock.calls.length;
    const r = await cli(['asset', 'reconcile', '--entity', 'ent-1', '--as-of', '2027-02-30']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(vi.mocked(reconcileAssetRegister).mock.calls.length).toBe(before);
  });

  it('is a read the agent may call', async () => {
    vi.mocked(reconcileAssetRegister).mockResolvedValue(tie('0.00'));
    const reconcile = (await cli(RECONCILE)).program.commands.find((c) => c.name() === 'asset')!
      .commands.find((c) => c.name() === 'reconcile')!;
    expect(riskOf(reconcile)).toMatchObject({ risk: 'lectura', agentAllowed: true });
  });
});
