import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { apReconcile, itemIn } from '../services/ap/ap-controls.js';
import { AP_CHECK_NAMES, runApChecks } from '../services/ap/ap-checks.js';
import { getLanguage, t } from '../i18n/index.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  render,
  withContext,
  withOutput,
  withStrict,
  resolveActiveEntity,
  checkExitCode,
  exitCodeFor,
  usageError,
  describeCommand,
  optionByKey,
} from './kernel/index.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';

// ============================================================
// mnemosine ap · cxp
//
// El control de la deuda con proveedores. Dos hojas: `ap reconcile`, que
// responde la pregunta que un cierre de mes no puede saltarse —lo que el
// subdiario dice que se debe, ¿está en el mayor?—, y `ap check`, the named
// payables checks (MNE-001-432), whose first probe names each open bill whose
// received CFDI the SAT reports cancelled.
//
// Lectura pura y abierta al agente. Medir nunca es peligroso; lo peligroso es
// cerrar un mes sin haber medido.
//
// TRES DECISIONES QUE NO SON DE ESTILO.
//
// La primera, la RAMA DE SALIDA. `withOutput` declara `--format` con valor por
// defecto `'table'`, así que `opts.format` NUNCA es indefinido: la condición
// `if (opts.json || opts.output || opts.format)` que usaban varias familias
// entra siempre y deja su rama humana muerta. Aquí se compara contra
// `'table'`, como hacen `bill show` y `entry show`. Since MNE-001-676,
// tests/cli/format-truthiness-guard.spec.ts keeps that test out of src/cli.
//
// La segunda, el CÓDIGO DE SALIDA. Un descuadre con TODAS sus partidas
// nombradas no es lo mismo que un descuadre sin dueño: el primero es una lista
// de tareas —reversar un asiento, aprobar un gasto—, el segundo es un defecto
// que nadie sabe dónde buscar. Así que sólo el residuo sin explicar es
// bloqueante (4); las partidas nombradas son advertencia, y se vuelven
// bloqueantes con `--strict`, que es exactamente para lo que existe la
// bandera.
//
// La tercera, el IDIOMA. Since MNE-001-228 (I8.8) the labels and notes of the
// table come from the I8.8 block of the catalogue, in the user's language;
// --json keeps the service's field names. The `detalle` of each item comes
// from the service by key and is rendered here, in every format (MNE-001-733).
// ============================================================

export interface ApCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  check?: string | boolean;
  entity?: string;
  tenant?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  strict?: boolean;
  asOf?: string;
  explain?: boolean;
}

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Una bandera mal escrita es un error de USO (2), no una validación fallida
 * del dominio (4): confundirlos hace que un guion de CI trate un typo como si
 * los libros estuvieran mal. La comprobación de ida y vuelta rechaza los días
 * que no existen — JS acepta `2026-02-31` y lo desplaza al 3 de marzo.
 */
function exigirFecha(flag: string, valor: string): string {
  if (!FECHA_RE.test(valor) || !isRealCalendarDate(valor)) {
    throw usageError({ key: 'ap.reconcile.date_invalid', params: { flag, value: valor } });
  }
  return valor;
}

// ============================================================
// EJEMPLOS · invocaciones copiables
//
// `--as-of` corta LOS DOS lados de la conciliación a la misma fecha; sin ella
// es hoy. Prosa en inglés (idioma del nodo), datos mexicanos.
// ============================================================
const EJEMPLOS = `
Examples:
  # The vendor subledger against the cxp control account, as of today.
  mnemosine ap reconcile
  # At the close date, spelling out every reconciling item in prose.
  mnemosine ap reconcile --as-of 2026-07-31 --explain
  # Exit 4 on any delta, for CI.
  mnemosine ap reconcile --as-of 2026-07-31 --strict
`;

const CHECK_EXAMPLES = `
Examples:
  # Every named payables check, for the active entity.
  mnemosine ap check
  # The names of the checks, without touching the database.
  mnemosine ap check --check
  # One check, exit 4 on its warning too, for CI.
  mnemosine ap check --check cancelled-cfdi-open --strict
`;

export function registerApCommand(program: Command, deps: ApCommandDeps): void {
  // Help by key (#314): help.ap.<leaf>.{description,option.<flag>}.
  const ap = describeCommand(program.command('ap').alias('cxp'), 'help.ap.description');

  /**
   * El manejador DEVUELVE su código y `run` lo cierra una sola vez.
   *
   * La forma heredada —`await deps.shutdown(4)` dentro del manejador y otro
   * `shutdown(0)` al volver— sólo funciona porque el `shutdown` real llama a
   * `process.exit` y nunca regresa. Contra cualquier doble (una prueba, un
   * arnés) el segundo se ejecuta y el código de salida observado es 0: el
   * comando informa un descuadre y el guion que lo vigila lo lee como limpio.
   */
  const run = async (fn: () => Promise<number | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  // ---- ap reconcile ------------------------------------------------
  const reconcile = describeCommand(ap.command('reconcile').alias('conciliar'), 'help.ap.reconcile.description');
  withStrict(withOutput(withContext(reconcile)));
  // `--as-of` se declara suelta y no con `withTime()`: el grupo entero
  // arrastra `--period`, `--since`, `--until` y `--date-basis`, y un cuadre
  // no tiene rango ni base de fecha que elegir — tiene un corte. Declarar
  // cuatro banderas para rechazar tres es peor superficie que declarar una.
  // El diccionario gobierna la grafía y la forma corta (ninguna), no el grupo.
  optionByKey(reconcile, '--as-of <date>', 'help.ap.reconcile.option.as_of');
  optionByKey(reconcile, '--explain', 'help.ap.reconcile.option.explain');
  declareRisk(reconcile, { risk: 'lectura', agent: true });
  reconcile.addHelpText('after', EJEMPLOS);
  reconcile.action((opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const asOf = opts.asOf ? exigirFecha('--as-of', opts.asOf) : undefined;
      const r = await apReconcile(ctx.entityId, { asOf, explain: opts.explain === true });
      const p = deps.palette;
      const err = process.stderr;

      // Every surface shows the items in the reader's language, --json included.
      const items = r.partidas.map((x) => itemIn(x, getLanguage()));
      const nombradas = r.partidas.filter((x) => x.tipo !== 'residuo');
      // Lo bloqueante se pregunta por la PARTIDA de residuo, nunca recalculando
      // el umbral sobre `sinExplicar`.
      //
      // `sinExplicar` sale del servicio ya redondeado a dos decimales, y el
      // servicio decidió con el importe EXACTO. Medio centavo sin dueño no
      // llega a partida (0.005 < 0.01) pero se imprime como «-0.01», así que
      // comparar aquí contra 0.01 lo declaraba bloqueante: el comando escribía
      // «✔ Balanced.», no listaba una sola partida, y salía 4. Un guion de
      // cierre veía roja una conciliación que el propio comando llamaba limpia,
      // sin nada que perseguir. Dos copias del mismo umbral divergen en el
      // primer redondeo; ésta es la copia que sobraba.
      const bloqueantes = r.partidas.some((x) => x.tipo === 'residuo') ? 1 : 0;

      const format = opts.json ? 'json' : (opts.format ?? 'table');
      if (format !== 'table' || opts.quiet || opts.output) {
        // Una fila con el cuadre entero, `partidas` anidadas dentro: es el
        // mismo objeto que devuelve el servicio, para que la respuesta de la
        // máquina y la del agente no diverjan de la del humano.
        render([{ ...r, partidas: items }], {
          ...opts,
          idField: 'diferencia',
          numeric: ['subdiario', 'fxRevaluation', 'mayor', 'diferencia', 'explicado', 'sinExplicar'],
        });
      } else {
        const out = process.stdout;
        out.write(
          `\n${p.bold(t('ap.reconcile.title'))} ` +
            `${p.dim(t('ap.reconcile.header', { code: r.cuentaControl.code, name: r.cuentaControl.name, date: r.asOf }))}\n\n`
        );
        // MNE-001-228: the labels come from the catalogue, so they pad to the
        // longest one (28 at least, the English width) and the column lines up
        // in every language.
        const rows: Array<[string, string]> = [
          [t('ap.reconcile.row.subledger'), r.subdiario],
          ...r.foreignOpen.map((f): [string, string] => [
            `  ${t('ap.reconcile.row.foreign', { currency: f.currency, foreign: f.foreign })}`,
            f.book,
          ]),
          // MNE-001-112: between a close and its day-1 mirror the control holds the revaluation.
          ...(r.fxRevaluation !== '0.00'
            ? [[`  ${t('ap.reconcile.row.fx_revaluation')}`, r.fxRevaluation] as [string, string]]
            : []),
          [t('ap.reconcile.row.ledger'), r.mayor],
          [t('ap.reconcile.row.difference'), r.diferencia],
          [t('ap.reconcile.row.explained'), r.explicado],
          [t('ap.reconcile.row.unexplained'), r.sinExplicar],
        ];
        const width = Math.max(28, ...rows.map(([label]) => label.length + 1));
        for (const [label, value] of rows) {
          out.write(`  ${p.dim(label.padEnd(width))}${value.padStart(16)}\n`);
        }

        out.write(
          r.cuadra
            ? `\n${p.green('✔')} ${t('ap.reconcile.balanced')}\n`
            : `\n${p.red('✘')} ${t('ap.reconcile.unbalanced', {
                difference: p.bold(r.diferencia),
                owner: bloqueantes ? 'none' : 'all',
                explained: r.explicado,
                unexplained: p.bold(r.sinExplicar),
              })}\n`
        );

        if (r.partidas.length) {
          out.write(
            `\n${p.bold(t('ap.reconcile.items_title'))} ${p.dim(`(${r.partidas.length})`)}\n`
          );
          render(items, {
            format: 'table',
            idField: 'referencia',
            numeric: ['importe'],
            // Sin `--explain` la prosa larga rompería la tabla; el detalle
            // corto ya cabe en una celda. Pero lo que el USUARIO pida con
            // `--fields` manda sobre las dos: la bandera estaba declarada y
            // sólo se leía en json/csv, así que en la salida por omisión
            // —la que teclea una persona— se ignoraba en silencio. Una
            // bandera aceptada y no leída es una promesa incumplida.
            fields: opts.fields ?? (opts.explain ? 'tipo,referencia,fecha,importe' : undefined),
          });
          out.write(
            p.dim(
              `  ${t('ap.reconcile.items_note')}\n` +
                // Cada importe se redondea POR SEPARADO y Explained se redondea
                // una sola vez sobre la suma exacta, así que la columna puede
                // no cuadrar al centavo con Explained. Decirlo aquí es más
                // honesto que forzar el cuadre: forzarlo rompería
                // Explained + Unexplained = Difference, y Explained cubre
                // también las filas que el tope no llegó a enumerar.

                `  ${t('ap.reconcile.items_rounding')}\n`
            )
          );
        }

        if (opts.explain && r.partidas.length) {
          out.write(`\n${p.bold(t('ap.reconcile.why_title'))}\n\n`);
          for (const partida of items) escribirProsa(out, p, partida);
        }

        if (!r.partidas.length && r.cuadra) {
          out.write(p.dim(`\n  ${t('ap.reconcile.no_manual_entries')}\n`));
        }
      }

      // Las advertencias van a stderr SIEMPRE, también en formato máquina.
      // MNE-001-650: a past cut no longer warns of today's balances; it reads
      // what each bill owed that day (`balance_basis`).
      if (r.omitidas > 0) {
        err.write(p.yellow(`\n${t('ap.reconcile.capped', { count: r.omitidas })}\n`));
      }

      return checkExitCode(
        { blocking: bloqueantes, warning: nombradas.length },
        { strict: opts.strict === true }
      );
    })
  );

  // ---- ap check ----------------------------------------------------
  // MNE-001-432 (#643). The shape of `ar check`: named probes, `--check` bare
  // lists them without touching the database, a blocking finding exits 4 and
  // a warning only with --strict. Every bill a probe finds is printed.
  const check = describeCommand(ap.command('check').alias('verificar'), 'help.ap.check.description');
  withStrict(withOutput(withContext(check)));
  optionByKey(check, '--check [names]', 'help.ap.check.option.check');
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', CHECK_EXAMPLES);
  check.action((opts: CommonOpts) =>
    run(async () => {
      if (opts.check === true) {
        render(AP_CHECK_NAMES.map((name) => ({ check: name })), { ...opts, idField: 'check', total: AP_CHECK_NAMES.length });
        return 0;
      }
      const ctx = await entityOf(opts);
      const checks = typeof opts.check === 'string'
        ? opts.check.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const { results, blocking, warnings } = await runApChecks(ctx.entityId, { checks });
      const p = deps.palette;

      const format = opts.json ? 'json' : (opts.format ?? 'table');
      if (format !== 'table' || opts.quiet || opts.output) {
        render(
          results.map((r) => ({
            check: r.name, level: r.level, count: r.count, detail: t(r.detailKey), bills: r.bills,
          })),
          { ...opts, idField: 'check', total: results.length }
        );
      } else {
        const out = process.stdout;
        out.write(`\n${p.bold(t('ap.check.title'))} ${p.dim(`· ${ctx.entityName}`)}\n\n`);
        for (const r of results) {
          const icon = r.level === 'clean' ? p.green('✔') : r.level === 'warning' ? p.yellow('▲') : p.red('✘');
          out.write(`  ${icon} ${r.name.padEnd(24)} ${p.dim(t(r.detailKey))}\n`);
          for (const b of r.bills) {
            if ('match' in b) {
              // MNE-001-953: a repeated bill prints its id, what repeats and the bills it repeats.
              out.write(`      · ${t('ap.check.duplicate_bill_line', {
                bill: b.bill_number, id: b.bill_id, vendor: b.vendor, match: b.match, key: b.key,
                total: b.total, currency: b.currency, others: b.others,
              })}\n`);
              continue;
            }
            if ('why' in b) {
              // MNE-001-1329: a linked payment prints its REP and why it would wait today.
              out.write(`      · ${t('ap.check.rep_linked_line', {
                payment: b.payment_number, vendor: b.vendor, date: b.paid_on, amount: b.amount,
                currency: b.currency, rep: b.rep_uuid, why: b.why, what: b.what,
              })}\n`);
              continue;
            }
            // MNE-001-610: a paid bill prints what was paid, an open one what it owes.
            const params = {
              bill: b.bill_number, vendor: b.vendor, uuid: b.cfdi_uuid,
              amount: 'amount_paid' in b ? b.amount_paid : b.amount_due, currency: b.currency, noted: b.noted_on,
            };
            out.write(`      · ${t('amount_paid' in b ? 'ap.check.paid_bill_line' : 'ap.check.bill_line', params)}\n`);
          }
        }
        out.write(`\n${t('ap.check.summary', { blocking, warnings })}\n`);
      }

      return checkExitCode({ blocking, warning: warnings }, { strict: opts.strict === true });
    })
  );
}

/** Un párrafo por partida, envuelto para que un terminal de 80 columnas lo lea. */
function escribirProsa(
  out: NodeJS.WriteStream,
  p: Palette,
  partida: ReturnType<typeof itemIn>
): void {
  const cabecera = `${partida.tipo} · ${partida.referencia}` + (partida.fecha ? ` · ${partida.fecha}` : '');
  out.write(`  ${p.bold(cabecera)} ${p.dim(partida.importe)}\n`);
  for (const linea of envolver(partida.detalle, 76)) out.write(`    ${linea}\n`);
  out.write('\n');
}

function envolver(texto: string, ancho: number): string[] {
  const lineas: string[] = [];
  let actual = '';
  for (const palabra of texto.split(/\s+/)) {
    if (actual && actual.length + 1 + palabra.length > ancho) {
      lineas.push(actual);
      actual = palabra;
    } else {
      actual = actual ? `${actual} ${palabra}` : palabra;
    }
  }
  if (actual) lineas.push(actual);
  return lineas;
}
