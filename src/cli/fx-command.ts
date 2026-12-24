import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant } from '../ai/context.js';
import { currentTenant } from '../database/connection.js';
import { resolveReviewer } from '../ai/draft-service.js';
import {
  FUENTES_DE_TIPO,
  FUENTE_DE_LA_POLITICA,
  TIPOS_DE_TASA,
  exigirFuente,
  exigirPar,
  exigirTipoDeTasa,
  fijarTipo,
  listarTipos,
  verTipo,
  type FuenteDeTipo,
  type RenglonTipoDeCambio,
} from '../services/fx/rate-service.js';
import { getPolicy } from '../services/policy/policy-service.js';
import type { AppError } from '../utils/errors.js';
import { isUnknownPolicyValue } from '../services/policy/policy-hint.js';
import { t, type TranslationKey } from '../i18n/index.js';
import { translateDomainError } from './entry-command.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  argumentByKey,
  blockedByState,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  notFound,
  optionByKey,
  render,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
  withSelection,
  type ExitCodeValue,
} from './kernel/index.js';

// ============================================================
// mnemosine fx rate · cambio tipo   (R4, fase 1 del subgrupo Multimoneda)
//
// Cuatro hojas del catálogo: list·listar, show·ver, set·fijar y
// download·descargar. A rate belongs to the firm that recorded it (MNE-001-656):
// `set` records it for the firm of the active entity, and `list` and `show`
// answer with the ones that firm reads. `set` and `download` are closed to the
// agent and need a resolved user, who stays as created_by.
//
// `show` resuelve con el fallback de la 001 (directo → inverso → cruzado por
// USD) y DICE EN VOZ ALTA cuando arrastra un tipo de una fecha anterior: el
// catálogo señala ese arrastre silencioso como el defecto de la función SQL,
// y la superficie no lo repite.
// ============================================================

export interface FxCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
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
  limit?: number;
  offset?: number;
  status?: string[];
  all?: boolean;
}

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

function exigirFecha(nombre: string, valor: string): string {
  if (!FECHA_RE.test(valor) || Number.isNaN(new Date(`${valor}T00:00:00Z`).getTime())) {
    throw usageError({ key: 'cli.flag.error_not_date', params: { name: nombre, value: valor } });
  }
  return valor;
}

/**
 * DECIMAL(19,10) enseñado con sus DIEZ decimales, siempre. `rate::text` ya
 * los trae, pero `get_exchange_rate()` puede devolver un derivado con otra
 * escala; normalizar aquí hace que la superficie nunca recorte en silencio
 * la precisión que la columna promete.
 */
function aDiezDecimales(valor: string): string {
  return new Decimal(valor).toFixed(10);
}

/** Columnas de `fx rate list`, en el orden fijo que `--fields` documenta. */
const COLUMNAS_TIPO = ['pair', 'date', 'rate', 'rate_type', 'source', 'policy', 'until', 'id'];

function renglonASalida(r: RenglonTipoDeCambio, fuenteDeLaPolitica?: FuenteDeTipo): Record<string, unknown> {
  return {
    pair: `${r.from_currency}/${r.to_currency}`,
    date: r.effective_date,
    rate: r.rate,
    rate_type: r.rate_type,
    source: r.source,
    // La marca de la política: cuál de las fuentes que conviven por fecha es
    // la que ESTE despacho usa para convertir (`fuente_tipo_cambio`).
    policy: fuenteDeLaPolitica !== undefined && r.source === fuenteDeLaPolitica ? '✓' : '',
    until: r.effective_until ?? '',
    id: r.id,
  };
}

/** Cede la salida escrita a mano en cuanto el usuario pide otra forma. */
function legible(opts: CommonOpts): boolean {
  return (
    !opts.json &&
    (opts.format ?? 'table') === 'table' &&
    !opts.quiet &&
    opts.output === undefined &&
    opts.fields === undefined
  );
}

/**
 * The entity whose firm reads, or null when none is active: a reading still
 * answers then, with the firm already set (`--tenant`, MNEMOSINE_TENANT) or,
 * with none, with the shared rates alone.
 */
async function readerOf(
  opts: CommonOpts,
  deps: FxCommandDeps
): Promise<{ tenantId: string | null; entityId: string | null }> {
  bootstrapTenant(opts.tenant);
  try {
    const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home, warn: () => undefined });
    return { tenantId: ctx.tenantId, entityId: ctx.entityId };
  } catch (err) {
    // An entity asked for by name decides whose rates these are: not finding it is an answer of its own.
    if (opts.entity) throw err;
    return { tenantId: currentTenant() ?? null, entityId: null };
  }
}

function makeRunner(deps: FxCommandDeps) {
  return async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? ExitCode.OK);
    } catch (err) {
      const mapped = translateDomainError(err);
      deps.reportError(mapped);
      await deps.shutdown(exitCodeFor(mapped));
    }
  };
}

/**
 * Lo que `fx rate download` puede nombrar como fuente, tal cual la celda del
 * catálogo (`--source <dof|banxico-fix|fed|ecb>`), y a qué fuente del esquema
 * corresponde cada una.
 */
const FUENTES_DE_DESCARGA: Record<string, { fuente: FuenteDeTipo; editor: TranslationKey }> = {
  dof: { fuente: 'dof', editor: 'ledger.fx.publisher.dof' },
  'banxico-fix': { fuente: 'banco_mexico', editor: 'ledger.fx.publisher.banxico_fix' },
  fed: { fuente: 'fed', editor: 'ledger.fx.publisher.fed' },
  ecb: { fuente: 'ecb', editor: 'ledger.fx.publisher.ecb' },
};

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// El par se escribe como lo escribe una mesa de cambios —USD/MXN— y la FUENTE
// nunca se omite: desde la 057 el DOF y el FIX del mismo día son dos filas
// distintas, y son dos números distintos. El que tiene efecto fiscal en México
// es el del Diario Oficial (art. 20 CFF), que es también el defecto de la
// política `fuente_tipo_cambio`; la columna `policy` de `list` marca cuál usa
// ESTE despacho.
//
// Prosa en inglés (idioma del nodo); los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  rateList: `
Examples:
  # Every USD/MXN rate stored for July 2026, whoever published it. The policy
  # column marks the source this firm actually converts with.
  mnemosine fx rate list --pair USD/MXN --since 2026-07-01 --until 2026-07-31
  # Only what the DOF published, which is the rate art. 20 CFF gives legal effect to.
  mnemosine fx rate list --pair USD/MXN --source dof --rate-type spot
`,
  rateShow: `
Examples:
  # The rate a document dated 2026-07-08 converts at. Resolution is direct, then
  # inverse, then crossed through USD, and it says out loud when it had to carry
  # a rate forward from an earlier day.
  mnemosine fx rate show USD/MXN 2026-07-08
  # Another rate type, as JSON for a script.
  mnemosine fx rate show EUR/MXN 2026-07-08 --rate-type average --json
`,
  rateSet: `
Examples:
  # The DOF rate for the day. A vendor bill in USD dated 2026-07-08 converts at
  # this number, so it has to exist BEFORE the expense is captured: without the
  # rate of the source the policy names, the conversion stops instead of guessing.
  mnemosine fx rate set USD/MXN 2026-07-08 18.4231 --source dof
  # The Banxico FIX of the SAME day, which is a different number and lives beside
  # it. --dry-run says what would be recorded and writes nothing.
  mnemosine fx rate set USD/MXN 2026-07-08 18.3975 --source banco_mexico --dry-run
`,
  rateDownload: `
Examples:
  # What the download would fetch and where it would land. There is no connector
  # yet, so running it FAILS CLOSED instead of inventing a rate: today the honest
  # path is fx rate set with the number the publisher actually printed.
  mnemosine fx rate download --source dof --as-of 2026-07-08 --dry-run
  # A whole month of the Banxico FIX, which additionally needs a SIE token that
  # no credential store here governs yet.
  mnemosine fx rate download --source banxico-fix --since 2026-07-01 --until 2026-07-31 --dry-run
`,
} as const;

export function registerFxCommand(program: Command, deps: FxCommandDeps): void {
  const fx = describeCommand(program.command('fx').alias('cambio'), 'help.fx.description');

  const rate = describeCommand(fx.command('rate').alias('tipo'), 'help.fx.rate.description');

  const run = makeRunner(deps);

  // ---- fx rate list · cambio tipo listar ---------------------------
  const list = describeCommand(rate.command('list').alias('listar'), 'help.fx.rate.list.description');
  withOutput(withSelection(withContext(list)));
  optionByKey(list, '--pair <pair>', 'help.fx.rate.list.option.pair');
  // NOTE: same words as cli.flag.since/until, but the kernel's flags parse the
  // date and these do not, so they keep keys of their own (#314, answer 3).
  optionByKey(list, '--since <date>', 'help.fx.rate.list.option.since');
  optionByKey(list, '--until <date>', 'help.fx.rate.list.option.until');
  optionByKey(list, `--rate-type <${TIPOS_DE_TASA.join('|')}>`, 'help.fx.rate.list.option.rate_type');
  optionByKey(list, `--source <${FUENTES_DE_TIPO.join('|')}>`, 'help.fx.rate.list.option.source');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.rateList);
  list.action(
    (opts: CommonOpts & { pair?: string; since?: string; until?: string; rateType?: string; source?: string }) =>
      run(async () => {
        // `-s` viene del grupo de selección y aquí no significa nada: un tipo
        // de cambio publicado no tiene ciclo de vida. Rechazarlo en voz alta
        // es más honesto que una bandera declarada que se ignora.
        if (opts.status !== undefined) {
          throw usageError({ key: 'ledger.fx.list.status_unsupported' });
        }
        const reader = await readerOf(opts, deps);
        const renglones = await listarTipos(reader.tenantId, {
          par: opts.pair ? exigirPar(opts.pair) : undefined,
          desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
          hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
          rateType: opts.rateType ? exigirTipoDeTasa(opts.rateType) : undefined,
          fuente: opts.source ? exigirFuente(opts.source) : undefined,
        });

        // ¿Cuál de las fuentes que conviven usa ESTE despacho? La política es
        // por inquilino/entidad; si no hay entidad activa, la lista sale igual y
        // la marca simplemente no se pinta — se avisa por stderr, nunca se calla.
        let fuentePolitica: FuenteDeTipo | undefined;
        // An answer the system cannot read stops a conversion, not this list: it
        // is said here, and no row is marked (MNE-001-1276).
        let unreadable: string | undefined;
        const politica =
          reader.tenantId && reader.entityId
            ? await getPolicy(
                { tenantId: reader.tenantId, entityId: reader.entityId },
                'fuente_tipo_cambio'
              ).catch((err: unknown) => {
                if (isUnknownPolicyValue(err)) unreadable = (err as AppError).localized();
                return undefined;
              })
            : undefined;
        if (unreadable !== undefined) {
          process.stderr.write(deps.palette.dim(`${unreadable}\n`));
        } else if (politica) {
          fuentePolitica = FUENTE_DE_LA_POLITICA[politica.value];
          process.stderr.write(
            deps.palette.dim(
              `${t('ledger.fx.list.policy', { value: politica.value, source: fuentePolitica ?? 'none' })}\n`
            )
          );
        } else {
          process.stderr.write(
            deps.palette.dim(`${t('ledger.fx.list.no_entity')}\n`)
          );
        }

        // El servicio no pagina: la tabla es pequeña, así que traer
        // todo y recortar aquí da un --limit/--offset que NO miente — el total
        // es exacto y `render` anuncia el truncado con él.
        const offset = opts.offset ?? 0;
        const tope = opts.all ? undefined : (opts.limit ?? 50);
        const visibles = renglones.slice(offset, tope === undefined ? undefined : offset + tope);

        render(visibles.map((r) => renglonASalida(r, fuentePolitica)), {
          ...opts,
          total: renglones.length,
          idField: 'id',
          fields: opts.fields ?? (visibles.length ? COLUMNAS_TIPO.join(',') : undefined),
        });
      })
  );

  // ---- fx rate show · cambio tipo ver ------------------------------
  const show = describeCommand(rate.command('show').alias('ver'), 'help.fx.rate.show.description');
  argumentByKey(show, '<pair>', 'help.fx.rate.show.argument.pair');
  argumentByKey(show, '<date>', 'help.fx.rate.show.argument.date');
  withOutput(withContext(show));
  optionByKey(show, `--rate-type <${TIPOS_DE_TASA.join('|')}>`, 'help.fx.rate.show.option.rate_type', {
    defaultValue: 'spot',
  });
  // Desde la 057 un par puede tener DOF y FIX del MISMO día. Sin esta bandera
  // la respuesta salía del orden físico de las filas —mudable con un VACUUM—;
  // desde la 084 el esquema se niega a elegir y esta bandera es cómo se le
  // dice cuál se quiere (T1, #88).
  optionByKey(show, `--source <${FUENTES_DE_TIPO.join('|')}>`, 'help.fx.rate.show.option.source');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.rateShow);
  show.action(
    (pairArg: string, dateArg: string, opts: CommonOpts & { rateType: string; source?: string }) =>
      run(async () => {
        const par = exigirPar(pairArg);
        const fecha = exigirFecha('<date>', dateArg);
        const tipo = exigirTipoDeTasa(opts.rateType);
        const publisher = opts.source ? exigirFuente(opts.source) : undefined;
        const { tenantId } = await readerOf(opts, deps);
        const resuelto = await verTipo(tenantId, par, fecha, tipo, publisher);

      if (resuelto.rate === null) {
        throw notFound({ key: 'ledger.fx.show.not_found', params: { from: par.de, to: par.a, type: tipo, date: fecha } });
      }

      // Los DIEZ decimales de DECIMAL(19,10), siempre — y el inverso: cuando
      // hay fila directa se enseña el `inverse_rate` GUARDADO (es parte del
      // hecho publicado), y cuando el tipo salió derivado se calcula 1/tasa
      // redondeado a la misma escala, dicho como derivado.
      const tasa = aDiezDecimales(resuelto.rate);
      const inverso = resuelto.renglon
        ? aDiezDecimales(resuelto.renglon.inverse_rate)
        : new Decimal(1).div(new Decimal(resuelto.rate)).toFixed(10);

      const salida = {
        pair: `${par.de}/${par.a}`,
        date: fecha,
        rate: tasa,
        inverse_pair: `${par.a}/${par.de}`,
        inverse_rate: inverso,
        rate_type: tipo,
        source: resuelto.renglon?.source ?? 'derived',
        carried_from: resuelto.arrastradoDe ?? '',
      };

      if (!legible(opts)) {
        render([salida], { ...opts, idField: 'pair' });
        return;
      }

      const p = deps.palette;
      process.stdout.write(
        `\n${p.bold(`${par.de}/${par.a}`)} ${fecha} = ${p.bold(tasa)} ` +
          p.dim(`(${tipo}${resuelto.renglon ? `, ${resuelto.renglon.source}` : t('ledger.fx.show.derived')})`) +
          '\n'
      );
      process.stdout.write(
        `  ${p.dim(
          t('ledger.fx.show.inverse', { pair: `${par.a}/${par.de}`, rate: inverso }) +
            (resuelto.renglon ? '' : t('ledger.fx.show.inverse_derived'))
        )}\n`
      );
      if (resuelto.arrastradoDe) {
        // El arrastre que get_exchange_rate() hace en silencio, dicho fuerte.
        process.stdout.write(
          p.yellow(`  ${t('ledger.fx.show.carried', { date: resuelto.arrastradoDe })}\n`)
        );
      }
      process.stdout.write('\n');
    })
  );

  // ---- fx rate set · cambio tipo fijar -----------------------------
  const set = describeCommand(rate.command('set').alias('fijar'), 'help.fx.rate.set.description');
  argumentByKey(set, '<pair>', 'help.fx.rate.set.argument.pair');
  argumentByKey(set, '<date>', 'help.fx.rate.set.argument.date');
  argumentByKey(set, '<rate>', 'help.fx.rate.set.argument.rate');
  withContext(set);
  optionByKey(set, `--source <${FUENTES_DE_TIPO.join('|')}>`, 'help.fx.rate.set.option.source');
  optionByKey(set, `--rate-type <${TIPOS_DE_TASA.join('|')}>`, 'help.fx.rate.set.option.rate_type', {
    defaultValue: 'spot',
  });
  optionByKey(set, '--until <date>', 'help.fx.rate.set.option.until');
  optionByKey(set, '--dry-run', 'help.fx.rate.set.option.dry_run');
  declareRisk(set, { risk: 'escritura', agent: false, writes: 'exchange_rates' });
  set.addHelpText('after', EJEMPLOS.rateSet);
  set.action(
    (
      pairArg: string,
      dateArg: string,
      rateArg: string,
      opts: CommonOpts & { source?: string; rateType: string; until?: string; dryRun?: boolean }
    ) =>
      run(async () => {
        bootstrapTenant(opts.tenant);
        const par = exigirPar(pairArg);
        const fecha = exigirFecha('<date>', dateArg);
        const tipo = exigirTipoDeTasa(opts.rateType);
        // Fijar exige la FUENTE explícita: desde la 057 DOF y FIX del mismo
        // día conviven como filas distintas, y un tipo sin fuente declarada
        // sería justo la ambigüedad que la migración existe para impedir.
        if (!opts.source) {
          throw usageError({ key: 'ledger.fx.set.source_required', params: { sources: FUENTES_DE_TIPO.join(', ') } });
        }
        const fuente = exigirFuente(opts.source);
        const hasta = opts.until ? exigirFecha('--until', opts.until) : undefined;
        const { dryRun } = gateMutation(set, opts as unknown as Record<string, unknown>);
        const untilNote = hasta ? t('ledger.fx.set.until', { date: hasta }) : '';

        if (dryRun) {
          process.stdout.write(
            `\n${deps.palette.bold(t('ledger.fx.set.would_set', { pair: `${par.de}/${par.a}`, date: fecha, rate: rateArg }))} ` +
              `${deps.palette.dim(`(${fuente}, ${tipo}${untilNote})`)}\n\n`
          );
          return;
        }

        // The rate belongs to the firm of whoever records it, and that person is
        // looked for in the firm of the active entity.
        const { ctx } = await resolveActiveEntity(
          { entity: opts.entity },
          { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
        );
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        // La confirmación ANTES de escribir: par, fecha, fuente y tipo, tal y
        // como se entendieron ("usd-mxn" ya normalizado a USD/MXN). Si la
        // escritura falla, esta línea es exactamente lo que se intentó.
        process.stdout.write(
          `${deps.palette.bold(`${par.de}/${par.a} ${fecha} = ${rateArg}`)} ` +
            `${deps.palette.dim(`(${fuente}, ${tipo}${untilNote})`)}\n`
        );
        const renglon = await fijarTipo({
          par,
          fecha,
          tasa: rateArg,
          fuente,
          rateType: tipo,
          hasta,
          creadoPor: reviewer.userId,
        });
        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ledger.fx.set.done', { rate: deps.palette.bold(aDiezDecimales(renglon.rate)) })} ` +
            `${deps.palette.dim(`· ${renglon.id}`)}\n`
        );
      })
  );

  // ---- fx rate download · cambio tipo descargar --------------------
  //
  // HONESTIDAD ANTES QUE CAPACIDAD. La celda del catálogo describe la
  // descarga del DOF o del FIX, pero también reconoce «la falta de cliente»:
  // en este proyecto no existe conector HTTP a terceros sin credencial
  // gobernada (el FIX exige token del SIE de Banxico, y el DOF no tiene API
  // oficial estable), y la regla de la casa —el cerrojo antisimulación de los
  // PAC— prohíbe fabricar el hecho externo que no se pudo obtener. Así que la
  // hoja existe con su superficie completa del catálogo, --dry-run enseña el
  // plan, y ejecutar FALLA CERRADO nombrando exactamente lo que falta y los
  // caminos honestos de hoy: fx rate set con el valor publicado, o el
  // fx rate import de fase 2.
  const download = describeCommand(rate.command('download').alias('descargar'), 'help.fx.rate.download.description');
  withContext(download);
  optionByKey(download, '--source <dof|banxico-fix|fed|ecb>', 'help.fx.rate.download.option.source');
  optionByKey(download, '--as-of <date>', 'help.fx.rate.download.option.as_of');
  optionByKey(download, '--since <date>', 'help.fx.rate.download.option.since');
  optionByKey(download, '--until <date>', 'help.fx.rate.download.option.until');
  // externo: el núcleo añade --dry-run, --yes, --idempotency-key y --live.
  // El riesgo declarado es el de la clase de efecto de esta hoja —hablar con
  // un tercero y escribir tipos de cambio—, que es también el de su fila del
  // catálogo; y `writes` dice la VERDAD de hoy: sin conector, ejecutar falla
  // cerrado y no escribe nada. Declararla más abajo (lectura/escritura) haría
  // que el día que el conector exista cambiara el permiso del agente y las
  // compuertas de la MISMA hoja, que es justo lo que una declaración fija.
  declareRisk(download, {
    risk: 'externo',
    llave: { sinLlave: { key: 'ledger.fx.download.retry_calls_again' } },
    agent: false,
    writes: 'exchange_rates — nothing today: it fails closed for lack of a connector',
  });
  download.addHelpText('after', EJEMPLOS.rateDownload);
  download.action(
    (opts: CommonOpts & { source?: string; asOf?: string; since?: string; until?: string; dryRun?: boolean; live?: boolean }) =>
      run(async () => {
        bootstrapTenant(opts.tenant);
        if (!opts.source) {
          throw usageError({
            key: 'ledger.fx.download.source_required',
            params: { sources: Object.keys(FUENTES_DE_DESCARGA).join(', ') },
          });
        }
        const elegida = FUENTES_DE_DESCARGA[opts.source];
        if (!elegida) {
          throw usageError({
            key: 'ledger.fx.download.source_unknown',
            params: { value: opts.source, sources: Object.keys(FUENTES_DE_DESCARGA).join(', ') },
          });
        }
        if (opts.asOf && (opts.since || opts.until)) {
          throw usageError({ key: 'ledger.fx.download.range_twice' });
        }
        const desde = opts.asOf ? exigirFecha('--as-of', opts.asOf) : opts.since ? exigirFecha('--since', opts.since) : undefined;
        const hasta = opts.asOf ? desde : opts.until ? exigirFecha('--until', opts.until) : desde;
        const { dryRun } = gateMutation(download, opts as unknown as Record<string, unknown>);

        const loQueFalta = {
          key: 'ledger.fx.download.no_connector',
          params: { why: opts.source === 'banxico-fix' ? 'sie' : 'none', source: elegida.fuente },
        } as const;

        if (dryRun) {
          const p = deps.palette;
          const range = `${desde ?? t('ledger.fx.download.today')}${hasta && hasta !== desde ? ` → ${hasta}` : ''}`;
          process.stdout.write(
            `\n${p.bold(t('ledger.fx.download.would_download', { publisher: t(elegida.editor) }))}\n` +
              `  ${p.dim(t('ledger.fx.download.dates', { range }))}\n` +
              `  ${p.dim(t('ledger.fx.download.target', { source: elegida.fuente }))}\n` +
              `  ${p.yellow(t('ledger.fx.download.will_fail', { reason: t(loQueFalta.key, loQueFalta.params) }))}\n\n`
          );
          return;
        }

        // The detail is English, like the error's `params`: a --json reader
        // must not see it change with the locale.
        throw blockedByState(loQueFalta, { fuente: elegida.fuente, editor: t(elegida.editor, {}, 'en') });
      })
  );
}
