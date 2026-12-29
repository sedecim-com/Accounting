import * as readline from 'node:readline/promises';
import Decimal from 'decimal.js';
import { InvalidArgumentError, type Command } from 'commander';
import type { PoolClient } from 'pg';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { withTransaction } from '../database/connection.js';
import { DepreciationMethod } from '../types/index.js';
import { MACRS_CLASSES } from '../services/assets/depreciation-math.js';
import { createAssetClass } from '../services/assets/asset-class-create.js';
import {
  AUTOMOBILE_KINDS,
  crearActivo,
  sembrarCategoriasDeActivo,
  type AutomobileKind,
  type ContabilizacionDelAlta,
  type DatosDeAlta,
  type ResultadoDeAlta,
} from '../services/assets/asset-service.js';
import { editAsset, type AssetChanges } from '../services/assets/asset-edit.js';
import { retireAsset, undoAssetRetirement } from '../services/assets/asset-retire.js';
import { disposeAsset } from '../services/assets/asset-dispose.js';
import { restoreDisposedAsset } from '../services/assets/asset-restore.js';
import { applySaleCfdi } from '../services/assets/asset-sale-cfdi.js';
import { assetBookDiff } from '../services/assets/asset-book-diff.js';
import { ASSET_STATUSES, listAssets, showAsset, type AssetCard, type AssetStatusName } from '../services/assets/asset-register.js';
import { reconcileAssetRegister, tieParams } from '../services/assets/asset-reconcile.js';
import { assetImport } from '../services/assets/asset-import.js';
import {
  exigirLibroDelPanel,
  libroQueRige,
  resolverCategoriaDeActivo,
} from '../services/assets/asset-lookup.js';
import { investmentDeductionSchedule } from '../services/fiscal/investment-deduction-schedule.js';
import type { Palette } from './palette.js';
import { addRecordImportLeaf } from './record-import-command.js';
import {
  ExitCode,
  abortedByUser,
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  withContext,
  withLimit,
  withNote,
  withOutput,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';
import { confirmarConReintento, yesNoPrompt } from './kernel/confirmacion.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import { t } from '../i18n/index.js';

// ============================================================
// mnemosine asset · activo
//
// `asset create` opens the module: before it there was not a single
// `INSERT INTO fixed_assets` in the repository. `asset category seed` (#322)
// is the second leaf, for entities born before `entity create` seeded the
// classes. `asset edit` (MNE-001-880) corrects an asset that has no live
// depreciation row, and `asset retire` stops one that must not depreciate
// any more. `asset dispose` (MNE-001-879) takes one off the books as a
// draft, and `asset restore` undoes an approved disposal; `asset sale apply`
// (MNE-001-1061) links the CFDI that came after a sale was approved. `asset book diff`
// (MNE-001-885) compares the posted book with the one kept unposted,
// `asset tax-schedule export` (MNE-001-917) updates the year's deduction, and
// `asset category create` (MNE-001-887) gives a class the seed does not have.
// `asset list` and `asset show` (MNE-001-886) read the register: cost,
// accumulated depreciation (the opening one and what was posted) and book
// value; `asset reconcile` (MNE-001-886, part 2) ties it to its control
// accounts at a date; `asset import` (MNE-001-1269) registers those of a CSV
// file, all or none, if they agree with the opening balance. The rest of the
// family —the other `category` verbs— is phase 2 and is not registered here:
// surface the catalog puts in another phase is worse than none.
//
// CUATRO DECISIONES QUE NO SON DE ESTILO.
//
// LA PRIMERA · EL ALTA NO POSTEA, Y POR ESO NO ES IRREVERSIBLE. El catálogo
// promete que deja «el asiento de capitalización como borrador en `mnemosine
// review`»; el servicio se niega a producirlo y tiene razón: cuando el costo
// viene de un CFDI capitalizado YA ESTÁ CARGADO a la cuenta de activo
// (cfdi-posting-plan.ts manda el rol `activo_fijo` a la 1210), de modo que un
// segundo asiento lo duplicaría; y cuando no está contabilizado, el CARGO se
// conoce pero el ABONO no —banco, cuentas por pagar o capital si fue
// aportación—, y eso el alta no lo puede adivinar. Así que `--capitalized`
// obliga a decir cuál de los dos casos es, y en el segundo el comando lo grita
// en amarillo con el importe exacto que falta llevar al mayor.
//
// LA SEGUNDA · IA ✗ AUNQUE EL CATÁLOGO DIGA ✓. Es escritura de dato maestro
// directa: `fixed_assets` no es una cola de revisión, y `declareRisk` sólo
// admite `escritura` + agente con `draftOnly`, que aquí sería mentira. Es la
// misma resolución que ya tomaron `customer create` y `invoice create` (ver
// sus cabeceras): la columna IA del catálogo es anterior a la regla del
// núcleo. El agente lee el padrón; una persona lo da de alta.
//
// LA TERCERA · `--dry-run` ENSAYA EL CAMINO REAL Y LO DESHACE. No describe a
// mano lo que pasaría: llama a `crearActivo` dentro de una transacción y la
// aborta, así que lo que se imprime sale del MISMO código que va a escribir —
// incluidas la resolución de las tres cuentas contra el catálogo de la
// entidad, la unicidad del folio y las dos políticas del panel. La alternativa
// —componer la vista previa desde las banderas— es una segunda implementación
// del alta viviendo en la capa de presentación. El folio no se quema: la serie
// es un UPSERT sobre `entity_sequences` y la reversa lo deshace, a diferencia
// de un `nextval`.
//
// LA CUARTA · `--book` DECLARA, NO ELIGE. Ver `exigirLibroDelPanel`: cuál de
// las dos depreciaciones llega al mayor es la política `base_depreciacion`, y
// una bandera que la sobreescribiera dejaría que cada orden pusiera un
// criterio contable distinto sin que nadie lo viera.
// ============================================================

export interface AssetCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Answers the question of an irreversible leaf; tests inject it. */
  confirm?: (question: string) => Promise<boolean>;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

interface CreateOpts extends CommonOpts {
  category: string;
  cost: string;
  acquired: string;
  inService?: string;
  book?: string;
  capitalized: string;
  sourceEntry?: string;
  salvage?: string;
  lifeYears?: number;
  lifeMonths?: number;
  method?: string;
  taxMethod?: string;
  macrsClass?: string;
  automobile?: string;
  assetAccount?: string;
  accumAccount?: string;
  expenseAccount?: string;
  number?: string;
  description?: string;
  vendor?: string;
  serial?: string;
  location?: string;
  note?: string;
  openingAccumulated?: string;
  dryRun?: boolean;
}

interface EditOpts extends CommonOpts {
  cost?: string;
  salvage?: string;
  lifeYears?: number;
  lifeMonths?: number;
  method?: string;
  taxMethod?: string;
  macrsClass?: string;
  acquired?: string;
  inService?: string;
  assetAccount?: string;
  accumAccount?: string;
  expenseAccount?: string;
  reason: string;
  dryRun?: boolean;
}

interface DisposeOpts extends CommonOpts {
  date: string;
  reason: string;
  proceeds?: string;
  proceedsAccount?: string;
  cfdiUuid?: string;
  vatTreatment?: string;
  dryRun?: boolean;
}

interface RestoreOpts extends CommonOpts {
  date?: string;
  reason: string;
  keepMatch?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  idempotencyKey?: string;
}

interface SaleApplyOpts extends CommonOpts {
  cfdiUuid: string;
  reason: string;
  dryRun?: boolean;
  yes?: boolean;
  idempotencyKey?: string;
}

interface CategoryCreateOpts extends CommonOpts {
  lifeYears?: number;
  lifeMonths?: number;
  method?: string;
  assetAccount: string;
  accumAccount: string;
  expenseAccount: string;
  lisrRate?: string;
  macrsClass?: string;
  nonDepreciable?: boolean;
  dryRun?: boolean;
}

interface RetireOpts extends CommonOpts {
  effective?: string;
  undo?: boolean;
  reason: string;
  dryRun?: boolean;
}

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMPORTE_RE = /^\d+(\.\d+)?$/;

/**
 * Una bandera mal escrita es error de USO (2), no una validación de dominio
 * fallida (4). La comprobación de ida y vuelta rechaza los días que no
 * existen: JavaScript acepta `2026-02-31` y lo corre al 3 de marzo, que es
 * como un activo acaba con una fecha de adquisición que nadie tecleó.
 */
export function exigirFecha(flag: string, valor: string): string {
  if (!FECHA_RE.test(valor) || !isRealCalendarDate(valor)) {
    throw usageError({ key: 'bank.parse.date_invalid', params: { flag, value: valor } });
  }
  return valor;
}

/**
 * El dinero entra y sale como CADENA, con los cuatro decimales que guarda
 * `DECIMAL(19,4)`. Aquí sólo se comprueba la forma; los CHECK del esquema
 * —costo mayor que cero, costo mayor que salvamento— los vuelve a exigir el
 * servicio, que es donde manda.
 */
export function exigirImporte(flag: string, valor: string): string {
  const limpio = valor.trim().replace(/,/g, '');
  if (!IMPORTE_RE.test(limpio)) {
    throw usageError({ key: 'assets.asset.amount_invalid', params: { flag, value: valor } });
  }
  // Con Decimal y no con Number: un importe de nueve cifras con cuatro
  // decimales pierde precisión al pasar por un flotante, y lo que se pierde es
  // justo lo que la columna guarda. MNE-001-1043: never fewer decimals than
  // typed, so the service refuses a fraction instead of this door cutting it.
  const amount = new Decimal(limpio);
  return amount.toFixed(Math.max(4, amount.decimalPlaces()));
}

function enteroPositivo(nombre: string) {
  return (valor: string): number => {
    const n = Number(valor);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new InvalidArgumentError(t('cli.flag.error_not_whole_from_one', { name: nombre, value: valor }));
    }
    return n;
  };
}

const METODOS = Object.values(DepreciationMethod);

/**
 * El método, del vocabulario que la 056 puso en el CHECK. Se valida aquí para
 * que un typo salga como uso y no como un error de Postgres nombrando una
 * restricción.
 */
export function exigirMetodo(flag: string, valor: string): DepreciationMethod {
  const m = valor.trim().toLowerCase();
  if (!(METODOS as string[]).includes(m)) {
    throw usageError({
      key: 'assets.asset.method_unknown',
      params: { flag, value: valor, methods: METODOS.join(', ') },
    });
  }
  return m as DepreciationMethod;
}

/**
 * DÓNDE ESTÁ YA EL COSTO. Sin valor por omisión a propósito: suponerlo
 * duplica el activo en el mayor o lo deja fuera de él, y las dos cosas se
 * descubren meses después.
 */
export function exigirContabilizacion(valor: string): ContabilizacionDelAlta {
  const v = valor.trim().toLowerCase();
  if (v === 'yes' || v === 'y' || v === 'si' || v === 'sí') return 'ya_contabilizado';
  if (v === 'no' || v === 'n') return 'sin_contabilizar';
  throw usageError({ key: 'assets.asset.capitalized_unknown', params: { value: valor } });
}

/** The rehearsed act: thrown to abort the transaction of the rehearsal. */
class Rehearsal<T> extends Error {
  constructor(readonly result: T) {
    super('asset rehearsal finished');
    this.name = 'Rehearsal';
  }
}

/**
 * THE REAL PATH, UNDONE. What is printed comes from the same code that would
 * write; the transaction is aborted with a sentinel so nothing stays: not
 * the row, not the folio, not the audit trail.
 */
async function rehearse<T>(act: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTransaction(async (client) => {
      throw new Rehearsal(await act(client));
    });
  } catch (err) {
    if (!(err instanceof Rehearsal)) throw err;
    return (err as Rehearsal<T>).result;
  }
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// La clase se nombra por el nombre que la siembra escribió —«Equipo de
// Transporte», «Equipo de Cómputo»— y no por un uuid: `asset_categories` no
// tiene código (la 003 no se lo puso) y `resolverCategoriaDeActivo` acepta un
// trozo del nombre que case con UNA sola. De la clase salen la vida útil de la
// LISR y las tres cuentas por omisión.
//
// `--capitalized` NO tiene valor por omisión y va en los tres ejemplos: es la
// única pregunta que el alta no puede deducir, y suponerla duplica el activo
// (si el CFDI ya se capitalizó a la 1210) o lo deja fuera del mayor.
//
// Prosa en inglés (idioma del nodo); los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  create: `
Examples:
  # Rehearse the REAL path and undo it: the three accounts get resolved against
  # this entity's chart, the folio series is checked and the panel policies are
  # read, then the transaction is rolled back. Nothing is left behind.
  mnemosine asset create "Camioneta Nissan NP300 2026" --category "Equipo de Transporte" --cost 489000.00 --acquired 2026-07-08 --capitalized yes --dry-run
  # The cost is ALREADY charged to the asset account, because the CFDI was
  # capitalised: --capitalized yes, and the entry it sits in when it is known.
  # No journal entry is written here — a second one would double the asset.
  mnemosine asset create "Camioneta Nissan NP300 2026" --category "Equipo de Transporte" --cost 489000.00 --acquired 2026-07-08 --capitalized yes --source-entry 3c9a71e8-52d4-4f0b-9c17-8ab6d2540f31 --serial 3N6AD33A9SK812004
  # Not in the ledger yet: the register takes the asset and says in yellow the
  # exact amount still to be posted, because the credit side (bank, payables or
  # capital) is not something the register can guess.
  mnemosine asset create "Servidor Dell PowerEdge T360" --category "Equipo de Cómputo" --cost 62500.00 --acquired 2026-07-15 --capitalized no --life-years 4 --salvage 6250.00
  # Bought before this system: its opening balance already carries 72,000.00 of
  # accumulated depreciation. Recorded, not posted; the run depreciates the rest.
  mnemosine asset create "Torno CNC" --category "Maquinaria y Equipo" --cost 240000.00 --acquired 2024-01-15 --capitalized yes --opening-accumulated 72000.00
`,
  categorySeed: `
Examples:
  # An entity created before the seeding existed: give it the six classes.
  # Running it again creates nothing and overwrites no class you adjusted.
  mnemosine asset category seed --entity "Comercializadora del Bajío"
`,
} as const;

export function registerAssetCommand(program: Command, deps: AssetCommandDeps): void {
  const asset = describeCommand(program.command('asset').alias('activo'), 'help.asset.description');

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  /** Una escritura no adivina la entidad: la nombra o la tiene fijada. */
  const entityForWrite = async (opts: CommonOpts) => {
    // Inquilino PRIMERO: la resolución de entidad va acotada por RLS, así que
    // un --tenant aplicado después no resuelve nada.
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  /** The question of an irreversible leaf; with no terminal to ask on, --yes says it. */
  const confirmOrAbort = async (question: string): Promise<void> => {
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) throw abortedByUser({ key: 'ap.payment.confirm.no_terminal', params: { question } });
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const said = await confirmarConReintento((p) => rl.question(p).catch(() => null), yesNoPrompt(question));
      if (!said.si) throw abortedByUser();
    } finally {
      rl.close();
    }
  };

  // ---- asset create --------------------------------------------------
  const create = describeCommand(asset.command('create').alias('crear'), 'help.asset.create.description');
  argumentByKey(create, '<name>', 'help.asset.create.argument.name');
  withContext(create);
  withOutput(create);
  withNote(create);
  // MNE-001-881: the help offers what a registration takes. Units of
  // production stays in the vocabulary (assets already registered carry it)
  // and `crearActivo` refuses it by key, saying why.
  const methods = {
    methods: METODOS.filter((m) => m !== DepreciationMethod.UNITS_OF_PRODUCTION).join(', '),
  };
  // MNE-001-989: the classes of IRS Pub. 946 Table A-1; the service refuses the rest by key.
  const macrsClasses = { classes: MACRS_CLASSES.join(', ') };
  optionByKey(create, '--category <idOrName>', 'help.asset.create.option.category');
  optionByKey(create, '--cost <amount>', 'help.asset.create.option.cost');
  optionByKey(create, '--acquired <date>', 'help.asset.create.option.acquired');
  optionByKey(create, '--in-service <date>', 'help.asset.create.option.in_service');
  optionByKey(create, '--book <book|tax>', 'help.asset.create.option.book');
  optionByKey(create, '--capitalized <yes|no>', 'help.asset.create.option.capitalized');
  optionByKey(create, '--source-entry <id>', 'help.asset.create.option.source_entry');
  optionByKey(create, '--salvage <amount>', 'help.asset.create.option.salvage');
  optionByKey(create, '--opening-accumulated <amount>', 'help.asset.create.option.opening_accumulated');
  optionByKey(create, '--life-years <n>', 'help.asset.create.option.life_years', { parser: enteroPositivo('--life-years') });
  optionByKey(create, '--life-months <n>', 'help.asset.create.option.life_months', { parser: enteroPositivo('--life-months') });
  optionByKey(create, '--method <method>', 'help.asset.create.option.method', { params: methods });
  optionByKey(create, '--tax-method <method>', 'help.asset.create.option.tax_method', { params: methods });
  optionByKey(create, '--macrs-class <class>', 'help.asset.create.option.macrs_class', { params: macrsClasses });
  // MNE-001-916: LISR art. 36 fr. II; the service refuses an unknown kind by key.
  optionByKey(create, '--automobile <kind>', 'help.asset.create.option.automobile', {
    params: { kinds: AUTOMOBILE_KINDS.join(', ') },
  });
  optionByKey(create, '--asset-account <id>', 'help.asset.create.option.asset_account');
  optionByKey(create, '--accum-account <id>', 'help.asset.create.option.accum_account');
  optionByKey(create, '--expense-account <id>', 'help.asset.create.option.expense_account');
  optionByKey(create, '--number <folio>', 'help.asset.create.option.number');
  optionByKey(create, '--description <text>', 'help.asset.create.option.description');
  optionByKey(create, '--vendor <id>', 'help.asset.create.option.vendor');
  optionByKey(create, '--serial <text>', 'help.asset.create.option.serial');
  optionByKey(create, '--location <text>', 'help.asset.create.option.location');
  optionByKey(create, '--dry-run', 'help.asset.create.option.dry_run');
  // ESCRITURA de dato maestro, y el agente NO puede llamarla. El catálogo la
  // marca IA ✓, pero `fixed_assets` no es una cola de revisión y `declareRisk`
  // sólo admite escritura + agente con `draftOnly`, que aquí sería mentira.
  // Misma resolución que `customer create` e `invoice create`.
  declareRisk(create, {
    risk: 'escritura',
    agent: false,
    writes: 'fixed_assets (record) + entity_sequences (number) + audit_log; no journal entry',
  });
  create.addHelpText('after', EJEMPLOS.create);
  create.action((nombre: string, opts: CreateOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);

      // Las tres obligatorias se comprueban ANTES de gastar una conexión, y se
      // nombran las tres juntas: pedirlas de una en una obliga a tres viajes.
      const faltantes = [
        opts.category ? null : '--category',
        opts.cost ? null : '--cost',
        opts.acquired ? null : '--acquired',
        opts.capitalized ? null : '--capitalized',
      ].filter((f): f is string => f !== null);
      if (faltantes.length > 0) {
        throw usageError({ key: 'assets.asset.create_missing', params: { missing: faltantes.join(', ') } });
      }

      const contabilizacion = exigirContabilizacion(opts.capitalized);
      const adquisicion = exigirFecha('--acquired', opts.acquired);
      const enServicio =
        opts.inService === undefined ? undefined : exigirFecha('--in-service', opts.inService);
      const costo = exigirImporte('--cost', opts.cost);
      const salvamento = opts.salvage === undefined ? undefined : exigirImporte('--salvage', opts.salvage);
      const opening =
        opts.openingAccumulated === undefined ? undefined : exigirImporte('--opening-accumulated', opts.openingAccumulated);
      const metodoContable = opts.method === undefined ? undefined : exigirMetodo('--method', opts.method);
      const metodoFiscal =
        opts.taxMethod === undefined ? undefined : exigirMetodo('--tax-method', opts.taxMethod);

      if (opts.sourceEntry !== undefined && contabilizacion === 'sin_contabilizar') {
        throw usageError({ key: 'assets.asset.source_entry_contradiction' });
      }

      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

      // El libro que rige sale del panel; la bandera sólo puede coincidir.
      const vigente = await libroQueRige(ctx.tenantId, ctx.entityId);
      const libro = exigirLibroDelPanel(opts.book, vigente);

      const categoria = await resolverCategoriaDeActivo(ctx.entityId, opts.category);

      const datos: DatosDeAlta = {
        asset_name: nombre,
        category_id: categoria.id,
        acquisition_date: adquisicion,
        acquisition_cost: costo,
        contabilizacion,
        asset_number: opts.number,
        description: opts.description ?? null,
        salvage_value: salvamento,
        useful_life_years: opts.lifeYears,
        useful_life_months: opts.lifeMonths,
        depreciation_start_date: enServicio,
        book_depreciation_method: metodoContable,
        tax_depreciation_method: metodoFiscal,
        macrs_class: opts.macrsClass,
        automobile: opts.automobile as AutomobileKind | undefined,
        asset_account_id: opts.assetAccount,
        accumulated_depreciation_account_id: opts.accumAccount,
        depreciation_expense_account_id: opts.expenseAccount,
        vendor_id: opts.vendor ?? null,
        serial_number: opts.serial ?? null,
        location: opts.location ?? null,
        notes: opts.note ?? null,
        asiento_de_origen_id: opts.sourceEntry ?? null,
        opening_accumulated_depreciation: opening,
      };

      const alta: ResultadoDeAlta = dryRun
        ? await rehearse((client) => crearActivo(ctx.entityId, datos, reviewer.userId, { client }))
        : await crearActivo(ctx.entityId, datos, reviewer.userId);

      const fila: Row = {
        id: alta.id,
        asset_number: alta.asset_number,
        asset_name: alta.asset_name,
        categoria: categoria.name,
        acquisition_cost: alta.acquisition_cost,
        ...(opening === undefined ? {} : { opening_accumulated_depreciation: alta.opening_accumulated_depreciation }),
        current_book_value: alta.current_book_value,
        useful_life_months: alta.useful_life_months,
        metodo: alta.depreciation_method,
        ...(alta.macrs_class === null ? {} : { macrs_class: alta.macrs_class }),
        ...(alta.non_depreciable ? { non_depreciable: true } : {}),
        ...(alta.tax_base ? { tax_base: alta.tax_base } : {}),
        libro,
        depreciation_start_date: alta.depreciation_start_date,
        ...(alta.tax_start_date ? { tax_start_date: alta.tax_start_date } : {}),
        base_depreciacion: alta.politicas.base_depreciacion,
        convencion_primer_mes: alta.politicas.convencion_primer_mes,
        contabilizacion,
      };
      // `--fields` se honra en la salida por omisión y no sólo en --json: es
      // `render` quien lo aplica, y por eso la ficha va por aquí en vez de
      // imprimirse a mano.
      render([fila], { ...opts, idField: 'id', numeric: ['acquisition_cost', 'opening_accumulated_depreciation', 'current_book_value', 'tax_base'] });

      const err = process.stderr;
      if (dryRun) {
        err.write(deps.palette.dim(`${t('dry_run_no_asset_created')}\n`));
      }
      // MNE-001-886 · Recorded, not posted: said, with the figure the ledger must already hold.
      if (opening !== undefined && new Decimal(alta.opening_accumulated_depreciation).greaterThan(0)) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.create.opening_not_posted', {
          opening: new Decimal(alta.opening_accumulated_depreciation).toFixed(2),
          book: new Decimal(alta.current_book_value).toFixed(2),
        })}\n`));
      }
      for (const aviso of alta.avisos) {
        err.write(deps.palette.yellow(`  ⚠ ${t(aviso.key, aviso.params ?? {})}\n`));
      }
      return ExitCode.OK;
    })
  );

  // ---- asset import (MNE-001-1269) -------------------------------------
  addRecordImportLeaf(asset, deps, assetImport, {
    command: 'asset import',
    description: 'help.asset.import.description',
    file: 'help.asset.import.option.file',
    footer: 'help.asset.import.footer',
    table: 'fixed_assets (record) + entity_sequences (number)',
  });

  // ---- asset edit (MNE-001-880) ---------------------------------------
  // The values registration takes, on an asset with no live depreciation
  // row; `editAsset` refuses the rest by key. Human-only, as `asset
  // create`: master data, not a review queue. The five help texts that say
  // the same in both leaves are registration's keys.
  const edit = describeCommand(asset.command('edit').alias('editar'), 'help.asset.edit.description');
  argumentByKey(edit, '<asset>', 'help.asset.edit.argument.asset');
  withContext(edit);
  withOutput(edit);
  optionByKey(edit, '--cost <amount>', 'help.asset.create.option.cost');
  optionByKey(edit, '--salvage <amount>', 'help.asset.edit.option.salvage');
  optionByKey(edit, '--life-years <n>', 'help.asset.create.option.life_years', { parser: enteroPositivo('--life-years') });
  optionByKey(edit, '--life-months <n>', 'help.asset.create.option.life_months', { parser: enteroPositivo('--life-months') });
  optionByKey(edit, '--method <method>', 'help.asset.create.option.method', { params: methods });
  optionByKey(edit, '--tax-method <method>', 'help.asset.create.option.tax_method', { params: methods });
  optionByKey(edit, '--macrs-class <class>', 'help.asset.create.option.macrs_class', { params: macrsClasses });
  optionByKey(edit, '--acquired <date>', 'help.asset.edit.option.acquired');
  optionByKey(edit, '--in-service <date>', 'help.asset.edit.option.in_service');
  optionByKey(edit, '--asset-account <id>', 'help.asset.edit.option.asset_account');
  optionByKey(edit, '--accum-account <id>', 'help.asset.edit.option.accum_account');
  optionByKey(edit, '--expense-account <id>', 'help.asset.edit.option.expense_account');
  optionByKey(edit, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  optionByKey(edit, '--dry-run', 'cli.flag.dry_run');
  declareRisk(edit, {
    risk: 'escritura',
    agent: false,
    writes: 'fixed_assets (the columns given, only while no depreciation row is live) + audit_log; no journal entry',
  });
  edit.addHelpText('after', () => `\n${t('help.asset.edit.footer')}\n`);
  edit.action((reference: string, opts: EditOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (opts.reason.trim() === '') {
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags: '--reason <text>' } });
      }
      // The shape here, as usage; the rules are registration's, in the service.
      const given = <T>(value: string | undefined, read: (v: string) => T): T | undefined =>
        value === undefined ? undefined : read(value);
      const changes: AssetChanges = {
        acquisition_cost: given(opts.cost, (v) => exigirImporte('--cost', v)),
        salvage_value: given(opts.salvage, (v) => exigirImporte('--salvage', v)),
        useful_life_years: opts.lifeYears,
        useful_life_months: opts.lifeMonths,
        book_depreciation_method: given(opts.method, (v) => exigirMetodo('--method', v)),
        tax_depreciation_method: given(opts.taxMethod, (v) => exigirMetodo('--tax-method', v)),
        macrs_class: opts.macrsClass,
        acquisition_date: given(opts.acquired, (v) => exigirFecha('--acquired', v)),
        depreciation_start_date: given(opts.inService, (v) => exigirFecha('--in-service', v)),
        asset_account_id: opts.assetAccount,
        accumulated_depreciation_account_id: opts.accumAccount,
        depreciation_expense_account_id: opts.expenseAccount,
      };

      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) =>
        editAsset(ctx.entityId, reference, changes, opts.reason, reviewer.userId, { client });
      const r = dryRun ? await rehearse(act) : await act();

      render(
        r.changes.map((c) => ({ asset_number: r.asset_number, asset_name: r.asset_name, ...c })),
        { ...opts }
      );
      const err = process.stderr;
      const start = r.changes.find((c) => c.field === 'depreciation_start_date');
      if (r.startRederived && start) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.edit_start_rederived', { before: start.before, after: start.after })}\n`));
      }
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset retire (MNE-001-880, part 2) ------------------------------
  // The asset is left `inactive`, which is what the run reads; `--undo`
  // brings back one this command retired. Neither posts. Human-only, as the
  // rest of the register.
  const retire = describeCommand(asset.command('retire').alias('retirar'), 'help.asset.retire.description');
  argumentByKey(retire, '<asset>', 'help.asset.edit.argument.asset');
  withContext(retire);
  withOutput(retire);
  optionByKey(retire, '--effective <date>', 'help.asset.retire.option.effective');
  optionByKey(retire, '--undo', 'help.asset.retire.option.undo');
  optionByKey(retire, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  optionByKey(retire, '--dry-run', 'cli.flag.dry_run');
  declareRisk(retire, {
    risk: 'escritura',
    agent: false,
    writes: 'fixed_assets.status (active ↔ inactive) + audit_log (close / reopen, with the effective date); no journal entry',
  });
  retire.addHelpText('after', () => `\n${t('help.asset.retire.footer')}\n`);
  retire.action((reference: string, opts: RetireOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (opts.reason.trim() === '') {
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags: '--reason <text>' } });
      }
      if ((opts.effective === undefined) === (opts.undo !== true)) {
        throw usageError({ key: 'assets.asset.retire.effective_or_undo' });
      }
      const effective = opts.effective === undefined ? undefined : exigirFecha('--effective', opts.effective);

      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) =>
        effective === undefined
          ? undoAssetRetirement(ctx.entityId, reference, opts.reason, reviewer.userId, { client })
          : retireAsset(ctx.entityId, reference, effective, opts.reason, reviewer.userId, { client });
      const r = dryRun ? await rehearse(act) : await act();

      render(
        [{ asset_number: r.asset_number, asset_name: r.asset_name, from: r.from, to: r.to, effective: r.effective, months: r.months.join(', ') }],
        { ...opts }
      );
      const err = process.stderr;
      const said = { asset: r.asset_number, effective: r.effective, count: r.months.length, months: r.months.join(', ') };
      err.write(`${t(r.to === 'inactive' ? 'assets.asset.retire.done' : 'assets.asset.retire.undone', said)}\n`);
      if (r.months.length > 0) {
        err.write(deps.palette.yellow(`  ⚠ ${t(r.to === 'inactive' ? 'assets.asset.retire.standing' : 'assets.asset.retire.unposted', said)}\n`));
      }
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset dispose (MNE-001-879, parts 1 and 3; MNE-001-1028) ---------
  // Leaves a draft in `mnemosine review` that takes the asset off the books,
  // with no proceeds or sold (`--proceeds`, or `--cfdi-uuid` with its VAT, with
  // `--proceeds-account`); the approval leaves it `disposed`. Posts nothing.
  // Decision review #1505: on Mexican books `--proceeds` declares its
  // `--vat-treatment` (LIVA art. 9o.); the service judges it.
  // Human-only, as the rest of the register.
  const dispose = describeCommand(asset.command('dispose').alias('dar-de-baja'), 'help.asset.dispose.description');
  argumentByKey(dispose, '<asset>', 'help.asset.edit.argument.asset');
  withContext(dispose);
  withOutput(dispose);
  optionByKey(dispose, '--date <date>', 'help.asset.dispose.option.date', { mandatory: true });
  optionByKey(dispose, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  optionByKey(dispose, '--proceeds <amount>', 'help.asset.dispose.option.proceeds');
  optionByKey(dispose, '--proceeds-account <code>', 'help.asset.dispose.option.proceeds_account');
  optionByKey(dispose, '--cfdi-uuid <uuid>', 'help.asset.dispose.option.cfdi_uuid');
  optionByKey(dispose, '--vat-treatment <treatment>', 'help.asset.dispose.option.vat_treatment');
  optionByKey(dispose, '--dry-run', 'cli.flag.dry_run');
  declareRisk(dispose, {
    risk: 'escritura',
    agent: false,
    writes: 'ai_drafts (one journal entry draft for mnemosine review); fixed_assets.status → disposed only when a person approves it',
  });
  dispose.addHelpText('after', () => `\n${t('help.asset.dispose.footer')}\n`);
  dispose.action((reference: string, opts: DisposeOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (opts.reason.trim() === '') {
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags: '--reason <text>' } });
      }
      const date = exigirFecha('--date', opts.date);
      // The account goes with a price: --proceeds, or the CFDI's (MNE-001-1028). Both at once is the service's refusal.
      const priced = opts.proceeds !== undefined || opts.cfdiUuid !== undefined;
      if (priced !== (opts.proceedsAccount !== undefined)) {
        const flags = priced ? '--proceeds-account <code>' : '--proceeds <amount>';
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags } });
      }
      const sale = {
        ...(opts.proceeds === undefined ? {} : { proceeds: exigirImporte('--proceeds', opts.proceeds) }),
        ...(opts.cfdiUuid === undefined ? {} : { cfdi: opts.cfdiUuid }),
        ...(opts.proceedsAccount === undefined ? {} : { proceedsAccount: opts.proceedsAccount }),
        ...(opts.vatTreatment === undefined ? {} : { vatTreatment: opts.vatTreatment }),
      };
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) => disposeAsset(ctx.entityId, reference, date, opts.reason, reviewer.userId, { client, ...sale });
      const r = dryRun ? await rehearse(act) : await act();

      const { unposted, proceeds_account: account, vat_account: vatAccount, cfdi, vat_treatment: treatment, ...shown } = r;
      render([{
        ...shown, proceeds_account: account ?? '', vat_account: vatAccount ?? '', cfdi: cfdi ?? '',
        vat_treatment: treatment ?? '', unposted: unposted.join(', '),
      }], { ...opts });
      const err = process.stderr;
      const said = { ...shown, asset: r.asset_number, draft: r.draft_id };
      const result = new Decimal(r.gain_loss);
      const sold = {
        ...said, account: account ?? '', result: result.abs().toFixed(2),
        kind: result.greaterThan(0) ? 'gain' : result.lessThan(0) ? 'loss' : 'even',
      };
      err.write(`${account === null
        ? t('assets.asset.dispose.done', said)
        : cfdi === null
          ? t('assets.asset.dispose.sold', sold)
          : t('assets.asset.dispose.sold_cfdi', {
            ...sold, cfdi, vat_account: vatAccount ?? '', total: new Decimal(r.proceeds).plus(r.vat).toFixed(2),
          })}\n`);
      if (treatment) err.write(`  ${t('assets.asset.dispose.vat_treatment', { treatment })}\n`);
      if (unposted.length > 0) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.dispose.unposted', { count: unposted.length, months: unposted.join(', ') })}\n`));
      }
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset restore (MNE-001-879, part 2) -------------------------------
  // Undoes an approved disposal: reverses its entry and gives the asset back
  // the state it had, in one transaction. It posts, so it is irreversible
  // and human-only; the rehearsal runs first, so a refusal comes before the
  // question. A retry finds the asset no longer disposed: the key adds nothing.
  const restore = describeCommand(asset.command('restore').alias('restaurar'), 'help.asset.restore.description');
  argumentByKey(restore, '<asset>', 'help.asset.edit.argument.asset');
  withContext(restore);
  withOutput(restore);
  optionByKey(restore, '--date <date>', 'help.asset.restore.option.date');
  optionByKey(restore, '--keep-match', 'help.asset.restore.option.keep_match');
  optionByKey(restore, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  declareRisk(restore, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('assets.asset.restore.key_unneeded') },
    writes: 'a reversing journal_entry of the disposal, posted + account_balances; fixed_assets back to the state it had before the disposal; audit_log',
  });
  restore.addHelpText('after', () => `\n${t('help.asset.restore.footer')}\n`);
  restore.action((reference: string, opts: RestoreOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (opts.reason.trim() === '') {
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags: '--reason <text>' } });
      }
      const date = opts.date === undefined ? undefined : exigirFecha('--date', opts.date);
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) => restoreDisposedAsset(ctx.entityId, reference, opts.reason, reviewer.userId, { date, keepMatch: opts.keepMatch, client });
      const preview = dryRun || !opts.yes ? await rehearse(act) : undefined;
      if (!dryRun && preview) {
        await confirmOrAbort(t('assets.asset.restore.question', {
          asset: preview.asset_number, entity: ctx.entityName, entry: preview.disposal_entry, date: preview.date, status: preview.status,
        }));
      }
      const r = dryRun && preview ? preview : await act();

      render(
        [{ asset_number: r.asset_number, asset_name: r.asset_name, status: r.status, disposal_entry: r.disposal_entry,
          reversal_entry: r.reversal_entry, date: r.date, owed: r.owed.join(', ') }],
        { ...opts }
      );
      const err = process.stderr;
      err.write(`${t('assets.asset.restore.done', {
        asset: r.asset_number, entry: r.disposal_entry, reversal: r.reversal_entry, date: r.date, status: r.status,
      })}\n`);
      if (r.owed.length > 0) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.restore.owed', { count: r.owed.length, months: r.owed.join(', ') })}\n`));
      }
      if (new Decimal(r.proceeds).greaterThan(0)) err.write(`  ${t('assets.asset.restore.sale', { proceeds: r.proceeds })}\n`);
      if (r.cfdi) err.write(`  ${t('assets.asset.restore.cfdi', { cfdi: r.cfdi })}\n`);
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      if (opts.idempotencyKey) err.write(deps.palette.dim(`  ${t('assets.asset.restore.key_unneeded')}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset sale apply (MNE-001-1061) ----------------------------------
  // Links the CFDI of a sale approved before it came: books its VAT on the
  // day of the sale and closes the CFDI as that sale. It posts, so it is
  // irreversible and human-only, rehearsed before the question, as restore.
  // A retry finds the sale already linked: the key adds nothing.
  const sale = describeCommand(asset.command('sale').alias('venta'), 'help.asset.sale.description');
  const saleApply = describeCommand(sale.command('apply').alias('aplicar'), 'help.asset.sale.apply.description');
  argumentByKey(saleApply, '<asset>', 'help.asset.edit.argument.asset');
  withContext(saleApply);
  withOutput(saleApply);
  optionByKey(saleApply, '--cfdi-uuid <uuid>', 'help.asset.sale.apply.option.cfdi_uuid', { mandatory: true });
  optionByKey(saleApply, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  declareRisk(saleApply, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('assets.asset.sale_apply.key_unneeded') },
    remote: 'server',
    writes: 'a journal_entry with the VAT of the sale, posted + account_balances; ai_drafts.pre_registration_id; pre_registrations and xml_documents closed as the sale; audit_log',
  });
  saleApply.addHelpText('after', () => `\n${t('help.asset.sale.apply.footer')}\n`);
  saleApply.action((reference: string, opts: SaleApplyOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (opts.reason.trim() === '') {
        throw usageError({ key: 'cli.error.missing_mandatory_option', params: { flags: '--reason <text>' } });
      }
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (client?: PoolClient) => applySaleCfdi(ctx.entityId, reference, opts.cfdiUuid, opts.reason, reviewer.userId, { client });
      const preview = dryRun || !opts.yes ? await rehearse(act) : undefined;
      const said = (r: Awaited<ReturnType<typeof act>>) => ({
        asset: r.asset_number, cfdi: r.cfdi, entry: r.disposal_entry, proceeds: r.proceeds, account: r.proceeds_account,
        vat: r.vat, vat_account: r.vat_account ?? '', vat_entry: r.vat_entry ?? '', date: r.date, booked: r.vat_entry ? 'yes' : 'no',
      });
      if (!dryRun && preview) await confirmOrAbort(t('assets.asset.sale_apply.question', { ...said(preview), entity: ctx.entityName }));
      const r = dryRun && preview ? preview : await act();

      render(
        [{ asset_number: r.asset_number, asset_name: r.asset_name, cfdi: r.cfdi, disposal_entry: r.disposal_entry, date: r.date,
          proceeds: r.proceeds, vat: r.vat, vat_entry: r.vat_entry ?? '' }],
        { ...opts }
      );
      const err = process.stderr;
      err.write(`${t('assets.asset.sale_apply.done', said(r))}\n`);
      if (dryRun) err.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      if (opts.idempotencyKey) err.write(deps.palette.dim(`  ${t('assets.asset.sale_apply.key_unneeded')}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset list · asset show (MNE-001-886, part 1) ---------------------
  // Reads: the register as the ledger holds it, the opening accumulated
  // depreciation counted with the live rows. The agent may call them.
  const readEntity = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    return (await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    )).ctx;
  };
  const MONEY = ['cost_amount', 'opening_accumulated_amount', 'posted_accumulated_amount', 'accumulated_amount', 'book_value_amount'];
  const money = (a: AssetCard): Row => ({
    cost_amount: a.cost,
    accumulated_amount: a.accumulated,
    book_value_amount: a.book_value,
  });

  const list = describeCommand(asset.command('list').alias('listar'), 'help.asset.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '-s, --status <status>', 'help.asset.list.option.status', { params: { statuses: ASSET_STATUSES.join(', ') } });
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.asset.list.footer')}\n`);
  list.action((opts: CommonOpts & { status?: string; limit?: number }) =>
    run(async () => {
      const status = opts.status?.trim().toLowerCase();
      if (status !== undefined && !(ASSET_STATUSES as readonly string[]).includes(status)) {
        throw usageError({ key: 'assets.asset.list.status_unknown', params: { value: opts.status ?? '', statuses: ASSET_STATUSES.join(', ') } });
      }
      const ctx = await readEntity(opts);
      const assets = await listAssets(ctx.entityId, { status: status as AssetStatusName | undefined });
      render(
        assets
          .slice(0, opts.limit ?? assets.length)
          .map((a) => ({ asset_number: a.asset_number, asset_name: a.asset_name, category: a.category, status: a.status, ...money(a) })),
        { ...opts, idField: 'asset_number', numeric: MONEY, total: assets.length }
      );
      return ExitCode.OK;
    })
  );

  const show = describeCommand(asset.command('show').alias('ver'), 'help.asset.show.description');
  argumentByKey(show, '<asset>', 'help.asset.show.argument.asset');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.asset.show.footer')}\n`);
  show.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await readEntity(opts);
      const a = await showAsset(ctx.entityId, ref);
      render(
        [{
          asset_number: a.asset_number, asset_name: a.asset_name, category: a.category, status: a.status,
          in_service: a.depreciation_start_date, life_months: a.useful_life_months,
          cost_amount: a.cost, salvage_amount: a.salvage,
          opening_accumulated_amount: a.opening_accumulated, posted_accumulated_amount: a.posted_accumulated,
          accumulated_amount: a.accumulated, book_value_amount: a.book_value,
        }],
        { ...opts, idField: 'asset_number', numeric: [...MONEY, 'salvage_amount', 'life_months'] }
      );
      process.stderr.write(deps.palette.dim(`${t('assets.asset.show.summary', {
        asset: a.asset_number, cost: a.cost, accumulated: a.accumulated, opening: a.opening_accumulated,
        posted: a.posted_accumulated, book: a.book_value,
      })}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset reconcile (MNE-001-886, part 2) ---------------------------
  // A read: per control account, the register's figure at the date beside
  // the ledger's, and the difference. Exits 4 when any account differs, like
  // a check that found something; the close box reads the same service and
  // only warns. The agent may call it.
  const reconcile = describeCommand(asset.command('reconcile').alias('conciliar'), 'help.asset.reconcile.description');
  withOutput(withContext(reconcile));
  optionByKey(reconcile, '--as-of <date>', 'help.asset.reconcile.option.as_of');
  declareRisk(reconcile, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  reconcile.addHelpText('after', () => `\n${t('help.asset.reconcile.footer')}\n`);
  reconcile.action((opts: CommonOpts & { asOf?: string }) =>
    run(async () => {
      const asOf = opts.asOf === undefined ? undefined : exigirFecha('--as-of', opts.asOf);
      const ctx = await readEntity(opts);
      const tie = await reconcileAssetRegister(ctx.tenantId, ctx.entityId, asOf);
      render(
        tie.rows.map((r) => ({
          account: r.code, name: r.name, role: r.role, assets: r.assets,
          register_amount: r.register, ledger_amount: r.ledger, difference_amount: r.difference,
        })),
        { ...opts, idField: 'account', numeric: ['assets', 'register_amount', 'ledger_amount', 'difference_amount'] }
      );
      const err = process.stderr;
      const apart = tie.rows.filter((r) => !new Decimal(r.difference).isZero());
      if (tie.rows.length === 0) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.reconcile.no_accounts', { date: tie.as_of })}\n`));
      } else if (apart.length === 0) {
        err.write(deps.palette.green(`${t('assets.asset.reconcile.balanced', { date: tie.as_of, count: tie.rows.length })}\n`));
      } else {
        for (const r of apart) {
          err.write(deps.palette.red(`  ✘ ${t('assets.asset.reconcile.differs', tieParams(r))}\n`));
        }
        err.write(deps.palette.dim(`${t('assets.asset.reconcile.summary', { date: tie.as_of, count: apart.length, total: tie.rows.length })}\n`));
      }
      return apart.length === 0 ? ExitCode.OK : ExitCode.VALIDATION;
    })
  );

  // ---- asset book diff (MNE-001-885, part 2) ---------------------------
  // A read: the book the panel posts beside the one each run writes without
  // posting, per asset, and the temporary difference (NIF D-4). The agent may
  // call it. `--vs` and `--by-class` of the catalogue row wait for a third
  // book and for classes on the row; two books exist today.
  const book = describeCommand(asset.command('book').alias('libro'), 'help.asset.book.description');
  const bookDiff = describeCommand(book.command('diff').alias('comparar'), 'help.asset.book.diff.description');
  withOutput(withContext(bookDiff));
  optionByKey(bookDiff, '--as-of <date>', 'help.asset.book.diff.option.as_of');
  declareRisk(bookDiff, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  bookDiff.addHelpText('after', () => `\n${t('help.asset.book.diff.footer')}\n`);
  bookDiff.action((opts: CommonOpts & { asOf?: string }) =>
    run(async () => {
      const asOf = opts.asOf === undefined ? undefined : exigirFecha('--as-of', opts.asOf);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const diff = await assetBookDiff(ctx.tenantId, ctx.entityId, asOf);
      render(
        diff.rows.map((r) => ({
          asset_number: r.asset_number,
          asset_name: r.asset_name,
          months: r.months,
          book_amount: r.book_amount,
          tax_amount: r.tax_amount,
          difference_amount: r.difference_amount,
        })),
        { ...opts, idField: 'asset_number', numeric: ['months', 'book_amount', 'tax_amount', 'difference_amount'] }
      );
      const err = process.stderr;
      const other = diff.governing_book === 'book' ? 'tax' : 'book';
      err.write(deps.palette.dim(`${t('assets.book_diff.summary', {
        date: diff.as_of, book: diff.governing_book, base: diff.base,
        bookAmount: diff.totals.book_amount, taxAmount: diff.totals.tax_amount, difference: diff.totals.difference_amount,
      })}\n`));
      for (const r of diff.rows.filter((x) => x.missing_months.length > 0)) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.book_diff.missing', {
          asset: r.asset_number, book: other, governing: diff.governing_book,
          count: r.missing_months.length, months: r.missing_months.join(', '),
        })}\n`));
      }
      for (const number of diff.locked) {
        err.write(deps.palette.yellow(`  ⚠ ${t('assets.book_diff.locked', { asset: number, book: other, base: diff.base })}\n`));
      }
      return ExitCode.OK;
    })
  );

  // ---- asset tax-schedule export (MNE-001-917) -------------------------
  // A read: the year's deduction of investments updated by the INPC (LISR
  // art. 31), per asset. `--book` of the catalogue row is left out: the
  // deduction is the tax calendar's, whichever book the panel posts.
  const taxSchedule = describeCommand(asset.command('tax-schedule').alias('cedula-fiscal'), 'help.asset.tax_schedule.description');
  const taxExport = describeCommand(taxSchedule.command('export').alias('exportar'), 'help.asset.tax_schedule.export.description');
  withOutput(withContext(taxExport));
  optionByKey(taxExport, '--year <yyyy>', 'help.asset.tax_schedule.export.option.year', { mandatory: true });
  optionByKey(taxExport, '--base <base>', 'help.asset.tax_schedule.export.option.base');
  declareRisk(taxExport, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  taxExport.addHelpText('after', () => `\n${t('help.asset.tax_schedule.export.footer')}\n`);
  taxExport.action((opts: CommonOpts & { year: string; base?: string }) =>
    run(async () => {
      if (!/^(19|20)\d{2}$/.test(opts.year)) {
        throw usageError({ key: 'assets.tax_schedule.year_invalid', params: { value: opts.year } });
      }
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const schedule = await investmentDeductionSchedule(ctx.tenantId, ctx.entityId, Number(opts.year), { base: opts.base });
      render(
        schedule.rows.map(({ asset_id: _id, reason: _reason, ...figures }) => figures),
        {
          ...opts,
          idField: 'asset_number',
          numeric: ['deductible_investment', 'months', 'deduction', 'complete_months', 'complete_months_deduction', 'oldest_index', 'latest_index', 'factor', 'factor_applied', 'updated_deduction'],
        }
      );
      const err = process.stderr;
      err.write(deps.palette.dim(`${t('assets.tax_schedule.summary', {
        year: schedule.year, count: schedule.rows.length - schedule.blocked,
        deduction: schedule.totals.deduction, updated: schedule.totals.updated_deduction,
      })}\n`));
      for (const r of schedule.rows) {
        if (r.complete_months !== null) {
          err.write(deps.palette.yellow(`  ⚠ ${t('assets.tax_schedule.not_moved', {
            asset: r.asset_number, year: schedule.year, months: r.months, deduction: r.deduction,
            completeMonths: r.complete_months, completeDeduction: r.complete_months_deduction ?? '',
          })}\n`));
        }
        if (r.reason) {
          err.write(deps.palette.yellow(`  ⚠ ${t('assets.tax_schedule.not_updated', {
            asset: r.asset_number, reason: t(r.reason.key, r.reason.params),
          })}\n`));
        } else if (r.factor !== r.factor_applied) {
          err.write(deps.palette.dim(`  ${t('assets.tax_schedule.factor_below_one', { asset: r.asset_number, factor: r.factor ?? '' })}\n`));
        }
      }
      return schedule.blocked > 0 ? ExitCode.VALIDATION : ExitCode.OK;
    })
  );

  // ---- asset category seed --------------------------------------------
  // ACT-1 (#322): `entity create` seeds the classes now; this leaf is for the
  // entities born before that. Same seeder, so both paths give the same rows,
  // and it only ever adds what is missing. Human-only for the reason `asset
  // create` gives: master data, not a review queue.
  const category = describeCommand(asset.command('category').alias('categoria'), 'help.asset.category.description');
  const categorySeed = describeCommand(category.command('seed').alias('sembrar'), 'help.asset.category.seed.description');
  withContext(categorySeed);
  withOutput(categorySeed);
  declareRisk(categorySeed, {
    risk: 'escritura',
    agent: false,
    writes: 'asset_categories (only the missing ones)',
  });
  categorySeed.addHelpText('after', EJEMPLOS.categorySeed);
  categorySeed.action((opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityForWrite(opts);
      const r = await sembrarCategoriasDeActivo(ctx.entityId);
      const rows: Row[] = [
        ...r.creadas.map((c) => ({ categoria: c, estado: 'created' })),
        ...r.yaExistian.map((c) => ({ categoria: c, estado: 'already_there' })),
      ];
      render(rows, { ...opts });
      const warnings = [
        ...r.sinCuentaDeActivo.map((c) => t('assets.asset.category_seed.no_asset_account', { category: c })),
        ...r.cuentasFaltantes.map((c) => t('assets.asset.category_seed.account_missing', { code: c })),
      ];
      for (const w of warnings) process.stderr.write(deps.palette.yellow(`  ⚠ ${w}\n`));
      return ExitCode.OK;
    })
  );

  // ---- asset category create (MNE-001-887) ------------------------------
  // A class the seed does not have: an intangible, an improvement. Master
  // data, human-only for the reason `asset create` gives. `--dry-run`
  // rehearses the real path and undoes it.
  const categoryCreate = describeCommand(category.command('create').alias('crear'), 'help.asset.category.create.description');
  argumentByKey(categoryCreate, '<name>', 'help.asset.category.create.argument.name');
  withContext(categoryCreate);
  withOutput(categoryCreate);
  optionByKey(categoryCreate, '--life-years <n>', 'help.asset.create.option.life_years', { parser: enteroPositivo('--life-years') });
  optionByKey(categoryCreate, '--life-months <n>', 'help.asset.create.option.life_months', { parser: enteroPositivo('--life-months') });
  optionByKey(categoryCreate, '--method <method>', 'help.asset.create.option.method', { params: methods });
  optionByKey(categoryCreate, '--asset-account <codeOrId>', 'help.asset.category.create.option.asset_account', { mandatory: true });
  optionByKey(categoryCreate, '--accum-account <codeOrId>', 'help.asset.category.create.option.accum_account', { mandatory: true });
  optionByKey(categoryCreate, '--expense-account <codeOrId>', 'help.asset.category.create.option.expense_account', { mandatory: true });
  optionByKey(categoryCreate, '--lisr-rate <fraction>', 'help.asset.category.create.option.lisr_rate');
  optionByKey(categoryCreate, '--macrs-class <class>', 'help.asset.category.create.option.macrs_class', { params: macrsClasses });
  optionByKey(categoryCreate, '--non-depreciable', 'help.asset.category.create.option.non_depreciable');
  optionByKey(categoryCreate, '--dry-run', 'cli.flag.dry_run');
  declareRisk(categoryCreate, {
    risk: 'escritura',
    agent: false,
    writes: 'asset_categories (one class) + audit_log; no journal entry',
    remote: 'server',
    fileOutputs: ['output'],
  });
  categoryCreate.addHelpText('after', () => `\n${t('help.asset.category.create.footer')}\n\n${t('help.asset.category.create.lisr_fractions')}\n`);
  categoryCreate.action((name: string, opts: CategoryCreateOpts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const method = opts.method === undefined ? undefined : exigirMetodo('--method', opts.method);
      const ctx = await entityForWrite(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const input = {
        name,
        lifeYears: opts.lifeYears,
        lifeMonths: opts.lifeMonths,
        method,
        assetAccount: opts.assetAccount,
        accumulatedAccount: opts.accumAccount,
        expenseAccount: opts.expenseAccount,
        lisrRate: opts.lisrRate,
        macrsClass: opts.macrsClass,
        nonDepreciable: opts.nonDepreciable,
      };
      const created = dryRun
        ? await rehearse((client) => createAssetClass(ctx.entityId, input, reviewer.userId, { client }))
        : await createAssetClass(ctx.entityId, input, reviewer.userId);
      render(
        [{
          id: created.id,
          name: created.name,
          life_months: created.life_months,
          method: created.method,
          max_tax_rate: created.max_tax_rate,
          legal_basis: created.legal_basis,
          macrs_class: created.macrs_class,
          non_depreciable: created.non_depreciable,
          asset_account: created.accounts.asset,
          accum_account: created.accounts.accumulated,
          expense_account: created.accounts.expense,
        }],
        { ...opts, idField: 'id', numeric: ['life_months'] }
      );
      if (created.without_lisr_rate) {
        process.stderr.write(deps.palette.yellow(`  ⚠ ${t('assets.asset.category_create.without_lisr_rate', { name: created.name })}\n`));
      }
      if (dryRun) process.stderr.write(deps.palette.dim(`${t('dry_run_rolled_back')}\n`));
      return ExitCode.OK;
    })
  );
}
