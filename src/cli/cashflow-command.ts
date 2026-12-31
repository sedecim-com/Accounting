import type { Command } from 'commander';
import { Decimal } from '../services/reporting/ledger-decimal.js';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import { withReadSnapshot } from '../database/connection.js';
import { comparedPeriodRange, resolvePeriodRange } from '../services/reporting/report-service.js';
import { compareBasisOf, withComparative } from '../services/reporting/comparative.js';
import {
  getCashFlowStatement,
  type CashFlowStatement,
  type LineaDeFlujo,
  type MetodoDeFlujo,
  type SeccionDeFlujo,
} from '../services/reporting/cash-flow-service.js';
import {
  movimientoRealDeEfectivo,
  type MovimientoRealDeEfectivo,
} from '../services/reporting/cash-flow-reconcile.js';
import {
  registerCashFlowReconcile,
  type ConstructorDeEstado,
} from './cashflow-reconcile-command.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  render,
  withContext,
  withOutput,
  withTime,
  resolveActiveEntity,
  checkExitCode,
  usageError,
  exitCodeFor,
  ExitCode,
  describeCommand,
  optionByKey,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';
import { t, type TranslationKey } from '../i18n/index.js';

// ============================================================
// mnemosine cashflow · flujo — EL ESTADO DE FLUJOS DE EFECTIVO EN EL BINARIO
//
// Las dos filas de fase 1 del catálogo, y nada más:
//
//   generate  — construye el estado (NIF B-2 / ASC 230)
//   reconcile — lo amarra contra el efectivo real e imprime el residuo
//
// Hasta hoy este informe NO TENÍA COMANDO. Era el único que no se había
// extraído a `src/services/reporting/`: vivía entero dentro de la ruta REST,
// así que la única forma de obtener un estado de flujos era una petición
// HTTP — ni el humano en la terminal ni el agente lo tenían. Y lo que servía
// esa ruta era su silueta: `method` se aceptaba y se devolvía sin cambiar el
// cálculo, el financiamiento era la cadena '0.0000', y las cuentas por
// cobrar se buscaban con `name ILIKE '%receivable%'` contra un catálogo
// sembrado en español.
//
// LOS NÚMEROS NO SE CALCULAN AQUÍ. Los dos motores son
// `cash-flow-service.ts` (construye) y `cash-flow-reconcile.ts` (amarra);
// este archivo es la PUERTA. Lo único aritmético que hace es una resta —el
// residuo— y la hace con el mismo minuendo y sustraendo que
// `conciliarFlujoDeEfectivo`, en el mismo orden (derivado − real), para que
// las dos hojas de esta familia no puedan enseñar el mismo descuadre con el
// signo cambiado.
//
// ── POR QUÉ `generate` NO CONSTRUYE SU PROPIO ESTADO PARA `reconcile` ──
//
// `registerCashFlowReconcile` recibe el constructor INYECTADO. La raíz lo
// tiene a mano y se lo pasa, así que las dos hojas emiten forzosamente la
// misma cifra: si cada una resolviera el estado por su cuenta habría dos
// estados de flujos, el que se firma y el que se concilia, que es el defecto
// exacto que esta familia vino a cerrar.
//
// ── LA SALIDA ES UN ESTADO FINANCIERO, NO UN VOLCADO ──
//
// Encabezado con entidad, moneda y periodo; el MÉTODO declarado y de dónde
// salió (un estado que no dice por qué método se armó no es un estado); las
// tres secciones con su neto; y el amarre visible en banda —efectivo al
// inicio, movimiento, efectivo al final y el residuo si lo hay—, etiquetado
// por la columna `line` igual que los subtotales del balance. El amarre va
// dentro de las filas y no en una nota porque es parte del documento: un
// estado de flujos sin la conciliación con el saldo de caja es medio
// documento, y ponerlo en stderr lo dejaría fuera del csv que alguien
// importa.
// ============================================================

export interface CashFlowCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface GenerateOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  period?: string;
  since?: string;
  until?: string;
  asOf?: string;
  dateBasis?: string;
  method?: string;
  gross?: boolean;
  /** `--compare [basis]` (MNE-001-872): true when given bare. */
  compare?: string | boolean;
}

/** Rango del estado, ya resuelto, con la frase que lo describe al lector. */
export interface RangoDeFlujo {
  startDate: string;
  endDate: string;
  scope: string;
}

/**
 * El rango que se informa.
 *
 * Un estado de flujos es un movimiento ENTRE DOS FECHAS, así que no hay
 * omisión razonable: sin rango se rehúsa en vez de inventar el mes en curso,
 * que es como alguien firma enero creyendo que firmó el ejercicio. Es la
 * misma negativa que `report income-statement show` y la misma que
 * `cashflow reconcile`; se exporta para que un día las tres la compartan en
 * vez de repetirla (hoy `cashflow-reconcile-command.ts` tiene la suya).
 */
export async function rangoDeFlujo(
  entityId: string,
  opts: Pick<GenerateOpts, 'period' | 'since' | 'until'>,
  note: (m: string) => void
): Promise<RangoDeFlujo> {
  if (opts.period) {
    const range = await resolvePeriodRange(entityId, opts.period);
    if (!range.matched_fiscal_period) {
      note(t('report.period.calendar_fallback', { period: opts.period, start: range.start_date, end: range.end_date }));
    }
    return {
      startDate: range.start_date,
      endDate: range.end_date,
      scope: `${range.start_date} → ${range.end_date}`,
    };
  }
  if (opts.since && opts.until) {
    return { startDate: opts.since, endDate: opts.until, scope: `${opts.since} → ${opts.until}` };
  }
  throw usageError({ key: 'report.period.required', params: { command: 'cashflow generate' } });
}

/**
 * `--method` del catálogo, en INGLÉS, traducido al vocabulario del motor.
 *
 * LA TRADUCCIÓN ES LO QUE IMPIDE QUE VUELVA EL DEFECTO. `comoMetodo` en el
 * servicio colapsa a «indirecto» todo lo que no sea la cadena 'directo', y
 * eso está bien para leer una política —el panel guarda español y un valor
 * corrupto no debe tumbar un informe— pero sería fatal para una bandera
 * explícita: `--method direct` se habría convertido en indirecto EN SILENCIO,
 * que es letra por letra lo que hacía la ruta REST. Aquí un valor que no
 * reconocemos es error de USO y nunca un valor por omisión.
 *
 * Se admiten las dos grafías porque el usuario ve las dos: el catálogo y el
 * `--help` dicen indirect|direct, y el panel de políticas guarda
 * indirecto|directo. Quien lea el panel y lo teclee tal cual tiene razón.
 */
export function metodoPedido(valor: string | undefined): MetodoDeFlujo | undefined {
  if (valor === undefined) return undefined;
  const v = valor.trim().toLowerCase();
  if (v === 'indirect' || v === 'indirecto') return 'indirecto';
  if (v === 'direct' || v === 'directo') return 'directo';
  throw usageError({ key: 'report.cashflow.method_unknown', params: { value: valor } });
}

/** Cómo se rotula el método en la salida, con su procedencia. */
export function rotuloDelMetodo(
  estado: Pick<CashFlowStatement, 'method' | 'policies'>,
  pedido: MetodoDeFlujo | undefined
): string {
  return t('report.cashflow.method_label', {
    method: estado.method, source: pedido ? 'flag' : 'policy', policy: 'flujo_efectivo_metodo', value: estado.policies.metodo,
  });
}

/**
 * THE LABEL OF A ROW IS STORED IN ENGLISH AND RENDERED IN THE READER'S LANGUAGE.
 *
 * csv, tsv, ndjson and json carry `name` as stored, so they answer the same
 * bytes in every language; only the human table (the kernel's `labelled` hook)
 * reads it back as its key. An account row has a code and passes through.
 */
const ROW_KEYS: readonly TranslationKey[] = [
  'report.net_income',
  'report.cashflow.row.non_cash_total',
  'report.cashflow.row.working_capital_total',
  'report.cashflow.row.operating_total',
  'report.cashflow.row.investing_total',
  'report.cashflow.row.financing_total',
  'report.cashflow.row.fx_effect_adjustment',
  'report.cashflow.row.fx_effect',
  'report.cashflow.row.net_change',
  'report.cashflow.row.unclassified_total',
  'report.cashflow.row.cash_opening',
  'report.cashflow.row.cash_movement',
  'report.cashflow.row.cash_closing',
  'report.cashflow.row.residue',
];
const stored = (key: TranslationKey): string => t(key, {}, 'en');

function rowLabel(value: string, row: Row): string {
  const key = row.code === '' ? ROW_KEYS.find((k) => stored(k) === value) : undefined;
  return key === undefined ? value : t(key);
}

/** Una línea del motor, ya como fila del estado. */
function filaDeLinea(section: string, l: LineaDeFlujo): Row {
  return { section, line: 'account', code: l.code, name: l.name, amount: l.amount };
}

function filasDeSeccion(section: string, s: SeccionDeFlujo, rotulo: string, tipo: string): Row[] {
  return [
    ...s.lines.map((l) => filaDeLinea(section, l)),
    { section, line: tipo, code: '', name: rotulo, amount: s.total },
  ];
}

/**
 * EL ESTADO, COMO FILAS.
 *
 * Los subtotales viajan EN BANDA y etiquetados por `line`, igual que en
 * `report balance-sheet show`: un estado de flujos son sus subtotales, y un
 * csv que sólo trajera las cuentas obligaría a sumarlas otra vez para tener
 * el documento — que es cómo dos lectores acaban con dos utilidades.
 *
 * `unclassified` se imprime cuando existe y NO entra en ningún total: son las
 * cuentas que el motor no supo clasificar, y son exactamente el residuo. Por
 * eso salen con nombre y apellido en vez de absorberse en un renglón.
 *
 * The effect of exchange-rate changes on cash (MNE-001-873) is printed when
 * there is one: operating takes it out in a named row, and its section comes
 * after the three activities and before the net change, which adds it. With
 * no revaluation of cash in the range neither row is printed, as with
 * `unclassified`.
 */
export function filasDelEstado(estado: CashFlowStatement): Row[] {
  const op = estado.operating_activities;
  const withEffect = estado.fx_effect_on_cash.lines.length > 0;
  const rows: Row[] = [
    { section: 'operating', line: 'account', code: '', name: stored('report.net_income'), amount: op.net_income },
    ...filasDeSeccion('operating', op.non_cash, stored('report.cashflow.row.non_cash_total'), 'subtotal'),
    ...filasDeSeccion('operating', op.working_capital, stored('report.cashflow.row.working_capital_total'), 'subtotal'),
    ...(withEffect
      ? [{ section: 'operating', line: 'adjustment', code: '', name: stored('report.cashflow.row.fx_effect_adjustment'), amount: op.fx_effect_adjustment }]
      : []),
    { section: 'operating', line: 'total', code: '', name: stored('report.cashflow.row.operating_total'), amount: op.total },
    ...filasDeSeccion('investing', estado.investing_activities, stored('report.cashflow.row.investing_total'), 'total'),
    ...filasDeSeccion('financing', estado.financing_activities, stored('report.cashflow.row.financing_total'), 'total'),
    ...(withEffect ? filasDeSeccion('fx_effect', estado.fx_effect_on_cash, stored('report.cashflow.row.fx_effect'), 'total') : []),
    { section: '', line: 'total', code: '', name: stored('report.cashflow.row.net_change'), amount: estado.net_change_in_cash },
  ];
  if (estado.unclassified.lines.length > 0) {
    rows.push(...filasDeSeccion('unclassified', estado.unclassified, stored('report.cashflow.row.unclassified_total'), 'subtotal'));
  }
  return rows;
}

/**
 * The statement's residue against the ledger: derived − actual, the same order
 * as `conciliarFlujoDeEfectivo`. The derived figure is the net change in cash,
 * the three activities plus the exchange-rate effect (MNE-001-873): the
 * revaluation of a dollar bank moved the ledger and is not a flow.
 */
export function residuoDe(estado: CashFlowStatement, efectivo: MovimientoRealDeEfectivo): string {
  return new Decimal(estado.net_change_in_cash).minus(new Decimal(efectivo.variacion)).toFixed(4);
}

/**
 * EL AMARRE VISIBLE: saldo inicial, movimiento, saldo final y el residuo.
 *
 * Las tres primeras son hechos del mayor y se imprimen SIEMPRE, incluso bajo
 * la política «silencio»: lo que esa política gobierna es si el residuo se
 * denuncia como hallazgo, no si el lector puede ver contra qué se compara.
 * Un estado de flujos cuyo lector no puede contrastar el saldo de caja es el
 * documento que nadie caza, y éste es el único estado financiero cuyo error
 * es comprobable desde fuera: cualquiera lo compara contra su banco.
 */
export function filasDelAmarre(
  estado: CashFlowStatement,
  efectivo: MovimientoRealDeEfectivo
): Row[] {
  const residuo = residuoDe(estado, efectivo);
  return [
    { section: 'cash', line: 'tie', code: '', name: stored('report.cashflow.row.cash_opening'), amount: efectivo.saldo_inicial },
    { section: 'cash', line: 'tie', code: '', name: stored('report.cashflow.row.cash_movement'), amount: efectivo.variacion },
    { section: 'cash', line: 'tie', code: '', name: stored('report.cashflow.row.cash_closing'), amount: efectivo.saldo_final },
    { section: 'cash', line: 'residue', code: '', name: stored('report.cashflow.row.residue'), amount: residuo },
  ];
}

/**
 * POR QUÉ `--gross` SE DECLARA Y SE REHÚSA, EN VEZ DE HACER OTRA COSA.
 *
 * `--gross` es la BASE DE PRESENTACIÓN de NIF B-2 §40 y ASC 230-10-45-7:
 * cobros brutos y pagos brutos, sin compensar entradas contra salidas. Con
 * estos libros no es construible, y por la misma razón por la que no lo es el
 * método directo — no por un hueco que arregle una consulta más lista:
 *
 *  · El motor publica UN NETO POR CUENTA. Partirlo en el cargo y el abono de
 *    esa cuenta no da los flujos brutos: la baja de un activo abona la cuenta
 *    a valor en libros, y el efectivo cobrado es otro importe —la diferencia
 *    es la utilidad o pérdida, que vive en resultados—. Presentar el abono
 *    como «cobro por venta de activo» sería afirmar un cobro que no ocurrió.
 *  · Lo bruto es de la OPERACIÓN, no de la cuenta: un mismo asiento puede
 *    traer entrada y salida, y ningún dato del mayor dice cuál de las
 *    contrapartidas cobró el dinero.
 *
 * Lo que SÍ se puede hacer —enseñar cada cuenta en vez del subtotal— ya lo
 * hace la salida por omisión, y rebautizarlo «bruto» sería la misma clase de
 * mentira que devolver el indirecto rotulado como directo: la que este
 * trabajo existe para borrar. Así que se rehúsa diciendo qué falta.
 *
 * Se DECLARA aunque se rehúse porque el catálogo la nombra: sin la bandera,
 * `--gross` respondería «unknown option» y no enseñaría nada.
 */
function rechazarGross(): never {
  throw usageError({ key: 'report.cashflow.gross_unavailable' });
}

export function registerCashFlowCommand(program: Command, deps: CashFlowCommandDeps): void {
  // Help by key (#314): help.cashflow.<leaf>.{description,option.<flag>}.
  const cashflow = describeCommand(program.command('cashflow').alias('flujo'), 'help.cashflow.description');

  const p = deps.palette;
  const note = (message: string) => process.stderr.write(p.dim(`${message}\n`));
  const warn = (message: string) => process.stderr.write(p.yellow(`${message}\n`));

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: GenerateOpts): Promise<AgentContext> => {
    // Inquilino PRIMERO, como en toda la casa: bajo RLS una conexión sin
    // app.current_tenant ve cero filas en legal_entities.
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home, warn });
    return ctx;
  };

  // ---- cashflow generate -------------------------------------------
  const generate = describeCommand(cashflow.command('generate').alias('generar'), 'help.cashflow.generate.description');
  withOutput(withTime(withContext(generate)));
  optionByKey(generate, '--method <indirect|direct>', 'help.cashflow.generate.option.method');
  optionByKey(generate, '--gross', 'help.cashflow.generate.option.gross');
  optionByKey(generate, '--compare [basis]', 'help.cashflow.generate.option.compare');
  declareRisk(generate, { risk: 'lectura', agent: true });

  generate.addHelpText(
    'after',
    `
Examples:
  # The statement for a closed month, with its tie-out to real cash. The method
  # comes from the \`flujo_efectivo_metodo\` policy unless you override it.
  mnemosine cashflow generate --period 2026-07
  # The direct method when the firm answered the panel the other way, or when a
  # working paper needs both presentations side by side.
  mnemosine cashflow generate --period 2026-07 --method direct --format csv -o flujo-julio.csv
`
  );
  generate.action((opts: GenerateOpts) =>
    run(async () => {
      // Las dos banderas se validan ANTES de tocar la base: un typo en
      // `--method` no debe costar una conexión, y `--gross` no va a poder
      // servirse con ninguna cifra que traigamos.
      const metodo = metodoPedido(opts.method);
      if (opts.gross) rechazarGross();
      const basis = compareBasisOf(opts.compare);
      if (basis === null) throw usageError({ key: 'report.compare.unknown', params: { value: String(opts.compare) } });

      const ctx = await entityOf(opts);
      const { startDate, endDate, scope } = await rangoDeFlujo(ctx.entityId, opts, note);

      const tied = async (range: { startDate: string; endDate: string }) => {
        const statement = await getCashFlowStatement(ctx.entityId, { ...range, metodo });
        return { statement, cash: await movimientoRealDeEfectivo(ctx.entityId, { ...range, basis: statement.cash_basis }) };
      };
      // One snapshot for the statement, its tie and the compared ones, read before anything is written:
      // an entry posted meanwhile is in both sides or in none.
      const { asked, compared, before } = await withReadSnapshot(async () => {
        const current = await tied({ startDate, endDate });
        const other = basis && (await comparedPeriodRange(ctx.entityId, basis, { startDate, endDate }));
        return { asked: current, compared: other, before: other && other.available ? await tied({ startDate: other.start_date!, endDate: other.end_date! }) : null };
      });
      const estado = asked.statement;

      // El movimiento real sale del MISMO módulo que usa `cashflow reconcile`
      // —una sola implementación del efectivo real— y sobre las mismas cuentas
      // que el estado. Sin esto el estado se publicaría sin nada contra qué
      // contrastarlo, que es como vivió este informe hasta hoy.
      const efectivo = asked.cash;

      // EL ENCABEZADO DE UN ESTADO FINANCIERO: quién, en qué moneda, de qué
      // periodo, y POR QUÉ MÉTODO. Va a stderr como toda nota, de modo que un
      // csv canalizado siga siendo importable.
      note(t('report.cashflow.heading', { entity: ctx.entityName, currency: ctx.currency, scope }));
      note(rotuloDelMetodo(estado, metodo));
      note(
        t('report.cashflow.cash_accounts', {
          accounts: estado.cash_accounts.map((c) => c.code).join(', ') || '—',
          criterion: estado.policies.cuentasDeEfectivo,
        })
      );
      // El aviso del cierre del ejercicio viaja con el estado por la misma
      // razón que en la balanza: la utilidad neta del primer renglón tiene
      // que poder atarse con la del estado de resultados.
      if (estado.closing) note(estado.closing.note);

      let rows = [...filasDelEstado(estado), ...filasDelAmarre(estado, efectivo)];
      // The comparative column (MNE-001-872): the same two engines over the
      // compared range, so the prior statement carries its own tie as well.
      if (basis && compared) {
        rows = withComparative(rows, before && [...filasDelEstado(before.statement), ...filasDelAmarre(before.statement, before.cash)]);
        const dates = `${compared.start_date} → ${compared.end_date}`;
        note(t(compared.available ? 'report.compare.scope' : 'report.compare.unavailable', { basis, dates }));
      }
      render(rows, { ...opts, idField: 'name', total: rows.length, numeric: basis ? ['amount', 'prior_amount', 'change_amount'] : ['amount'], labelled: { name: rowLabel } });

      // LAS OPERACIONES QUE NO MOVIERON EFECTIVO SE REVELAN, NO SE OMITEN.
      // NIF B-2 y ASC 230-10-50-3 las excluyen del cuerpo del estado y piden
      // revelarlas: el activo comprado a crédito no es una salida de efectivo,
      // y meterlo dentro inventaría una. Van como nota justamente porque no
      // son flujos — una fila suya se sumaría con las demás.
      if (estado.non_cash_transactions.length > 0) {
        note(
          t('report.cashflow.non_cash', {
            count: estado.non_cash_transactions.length,
            transactions: estado.non_cash_transactions.map((x) => `${x.entry_number} (${x.entry_date}) ${x.amount}`).join('; '),
          })
        );
      }

      // EL RESIDUO, Y QUIÉN DECIDE SU GRAVEDAD.
      //
      // El importe es siempre el mismo (derivado − real) y ya está impreso en
      // banda; lo que cambia con `flujo_efectivo_descuadre` es si además es un
      // hallazgo. «bloquear» ya hizo fallar al motor cuando el hueco eran
      // cuentas sin clasificar; llega aquí el caso en que el motor cuadra
      // consigo mismo y aun así el mayor dice otra cosa —una cuenta de
      // efectivo fuera del criterio, por ejemplo—, y bajo esa política eso
      // también impide emitir. «silencio» degrada a nota y LO DICE: apagar el
      // aviso no es lo mismo que no haber medido.
      const residuo = new Decimal(residuoDe(estado, efectivo));
      if (residuo.isZero()) {
        // CUADRAR EL NETO NO ES HABER CLASIFICADO TODO, y ésta era la última
        // superficie donde las dos cosas se decían con una sola frase. Dos
        // cuentas sin `fs_category` de +5 000 y −5 000 dejan el residuo en
        // cero, y esta hoja imprimía «Ties» y salía 0 mientras operación,
        // inversión y financiamiento estaban mal cada uno por su parte. Las
        // filas de esas cuentas ya salen en banda —`filasDelEstado` las
        // imprime—, así que lo que faltaba era el veredicto: un lector que
        // sólo mira la última línea de stderr se llevaba «amarra».
        const sinSeccion = estado.self_check && !estado.self_check.all_classified;
        if (sinSeccion) {
          warn(t('report.cashflow.ties_unclassified', { net: estado.net_change_in_cash, note: estado.self_check?.note ?? '' }));
          return checkExitCode({ blocking: 0, warning: 1 });
        }
        note(t('report.cashflow.ties'));
        return ExitCode.OK;
      }
      const frase = t('report.cashflow.untied', { net: estado.net_change_in_cash, movement: efectivo.variacion, residue: residuo.toFixed(4), entity: ctx.entityId, start: startDate, end: endDate, method: estado.method });
      const policy = { sentence: frase, policy: 'flujo_efectivo_descuadre', value: estado.policies.descuadre };
      switch (estado.policies.descuadre) {
        case 'bloquear':
          warn(t('report.cashflow.untied_blocking', policy));
          return checkExitCode({ blocking: 1, warning: 0 });
        case 'silencio':
          note(t('report.cashflow.untied_silent', policy));
          return ExitCode.OK;
        default:
          warn(frase);
          // Con «avisar» el residuo es advertencia y no veredicto: el
          // veredicto es de `cashflow reconcile`, que es la hoja que existe
          // para eso y la única de las dos que lleva --strict.
          return checkExitCode({ blocking: 0, warning: 1 });
      }
    })
  );

  // ---- cashflow reconcile ------------------------------------------
  //
  // La hoja del amarre vive en su propio archivo y se registra aquí con el
  // constructor de estado INYECTADO: es lo que hace imposible que `generate`
  // y `reconcile` publiquen dos cifras distintas del mismo periodo.
  const construirEstado: ConstructorDeEstado = (entityId, { startDate, endDate, method }) =>
    getCashFlowStatement(entityId, { startDate, endDate, metodo: method });
  registerCashFlowReconcile(cashflow, { ...deps, construirEstado, readMethod: metodoPedido });
}
