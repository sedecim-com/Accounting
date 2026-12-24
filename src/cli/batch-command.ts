import * as readline from 'node:readline/promises';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import type { Command } from 'commander';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { attestEntryAsync } from '../services/accounting/posting.js';
import {
  listBatches,
  showBatch,
  checkBatch,
  postBatch,
  reverseBatch,
  ESTADOS_LOTE,
  CLASES_DE_LOTE,
  CATEGORIAS_DE_HALLAZGO,
  type ContextoLote,
  type HallazgoDeFila,
  type ResultadoAplicacion,
  type ResultadoReversa,
} from '../services/accounting/batch-service.js';
import { conLlave, hashDeCarga } from '../services/idempotency/idempotency-store.js';
import type { Palette } from './palette.js';
import { calendarDateIn } from '../utils/calendar-date.js';
import { zoneFor } from '../services/policy/today.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  optionByKey,
  render,
  withContext,
  withOutput,
  withReadFlags,
  withStrict,
  resolveActiveEntity,
  requireExplicitEntity,
  checkExitCode,
  exitCodeFor,
  usageError,
  abortedByUser,
  ExitCode,
  type ExitCodeValue,
} from './kernel/index.js';

// ============================================================
// mnemosine batch · lote
//
// La salida del almacén que F01 dejó sin puerta: `entry import` deposita
// pólizas en el staging de la 045 desde el primer día, y hasta hoy nadie
// podía listarlas, verificarlas, aplicarlas ni reversarlas. Cinco hojas de
// fase 1 sobre services/accounting/batch-service.ts, que es quien habla con
// la máquina de estados (staged → checked → posted) y con el mayor.
//
// `batch` es sustantivo RAÍZ y no `entry batch` a propósito (catálogo,
// §lotes): un lote también lo producirá una corrida recurrente, una
// revaluación o un cierre; hoy la única clase viva es `import`.
//
// SEIS DECISIONES QUE NO SON DE ESTILO.
//
// LA PRIMERA · el riesgo sale del CATÁLOGO, no del criterio de esta sesión:
// list/show/check son `lectura` con IA ✓; post/reverse son `irreversible`
// con IA ✗ sin excepción — postean y espejan el mayor. `check` MUEVE estado
// (staged→checked) y aun así el catálogo lo marca lectura: no toca el mayor,
// su producto entero es un informe, y la transición es la contabilidad del
// propio informe. Se acata la fila; si un día duele, se corrige la fila y no
// este archivo.
//
// LA SEGUNDA · `--status` habla el vocabulario de la 045
// (staged|checked|posted|discarded), NO el del catálogo
// (pending|running|completed|failed|cancelled). El mapeo es ambiguo
// (`checked` no tiene contraparte, `failed` no existe en el CHECK) y el
// servicio ya se negó a inventarlo; mentir aquí sería peor que rechazar en
// voz alta. El error de uso nombra los cuatro estados reales.
//
// LA TERCERA · `--check <name,…>` filtra el INFORME por categoría cerrada
// (parse|forma|cuenta|periodo|validacion); la batería completa corre
// siempre. `validateJournalEntry` es una unidad de siete reglas y partirla
// exigiría reimplementarla — exactamente la divergencia que el reuso del
// servicio existe para impedir. Si el filtro esconde hallazgos bloqueantes,
// se dice en stderr y el código de salida sigue contando TODO: un 0 por
// haber mirado poco sería el mismo defecto que un `--limit` que trunca en
// silencio.
//
// LA CUARTA · las dos hojas irreversibles siguen el patrón de F05d: el acto
// se ENSAYA de verdad (el dryRun del servicio recorre el camino real y
// revierte), se imprime lo que devolvió el ensayo y se pregunta sobre ESO;
// con `-y` no hay ensayo previo, y `--idempotency-key` se HONRA con
// `conLlave` — la misma llave con la misma carga devuelve el resultado
// grabado sin volver a postear, y con otra carga acusa reuso (salida 6).
//
// LA QUINTA · la atestación se dispara DESPUÉS del commit y sólo cuando el
// acto corrió: nunca en ensayo (el servicio ya devuelve `attestations`
// vacías) y nunca en un hit de idempotencia — el resultado grabado describe
// pólizas que se atestaron en su momento, y re-atestarlas desde un reintento
// atestaría sobre un acto que esta corrida no ejecutó.
//
// LA SEXTA · `discard` existe en el CHECK de la 045 y NO existe aquí: no
// tiene fila de fase 1 y el servicio jamás lo escribe. Se reporta, no se
// inventa — un verbo de descarte sin catálogo sería una decisión de
// superficie tomada por nadie.
// ============================================================

export interface BatchCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba para la confirmación de post/reverse. */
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
  limit?: number;
  offset?: number;
  all?: boolean;
  status?: string[];
  since?: string;
  strict?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

/** Columnas de dinero y conteo: se alinean a la derecha y jamás son number. */
const NUMERICAS = ['rows_total', 'rows_invalid', 'entries_posted', 'total_debe', 'lineas', 'row_number'];

/** Fecha corta para pantalla; las columnas de la base ya vienen como Date o texto. */
const dia = (v: Date | string | null | undefined, zone: string): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return calendarDateIn(zone, v);
  const text = String(v);
  // A string with a time part is an instant (timestamptz as ISO text): read its day in the zone.
  // A bare DATE string already is a calendar day and is left alone.
  return /^\d{4}-\d{2}-\d{2}[T ]/.test(text) ? calendarDateIn(zone, new Date(text)) : text.slice(0, 10);
};

/** Why a row does not pass, on screen: by key in the reader's language where it has one, as written otherwise. */
const reasonsOf = (h: HallazgoDeFila): string =>
  (h.errorTexts ?? h.errores).map((text) => textIn(text, getLanguage())).join('; ');

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// El identificador de un lote es el UUID que `entry import` imprimió al
// dejarlo en el almacén; no hay folio corto que teclear. Los estados son los
// de la 045 —staged, checked, posted, discarded— y NO el vocabulario de colas
// (pending/running/…), que es de otra tabla. Las categorías de hallazgo de
// `check` son las cinco cerradas del servicio: la batería corre entera
// siempre, `--check` sólo acota EL INFORME.
//
// Prosa en inglés (idioma del nodo); los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  list: `
Examples:
  # Everything entry import left staged and nobody has applied yet.
  mnemosine batch list --status staged
  # What was prepared since the first of July. This family filters by WHEN THE
  # BATCH WAS PREPARED: --since only; there is no upper bound and no date basis.
  mnemosine batch list --since 2026-07-01 --kind import --limit 20
`,
  show: `
Examples:
  # One batch in full: every row, the entry each one produced, and the file hash.
  mnemosine batch show 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Only the rows the parser rejected, as CSV, to send back to whoever built the file.
  mnemosine batch show 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --errors-only --format csv
`,
  check: `
Examples:
  # Run the whole battery over every row. Exit 4 means it found something.
  mnemosine batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Narrow the REPORT to two of the five finding categories. The battery still
  # runs whole, and a blocking finding left outside the filter still counts
  # towards the exit code (it says so on stderr).
  mnemosine batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --check cuenta,periodo
  # Warnings block too, for a scripted gate before the close.
  mnemosine batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --strict
`,
  post: `
Examples:
  # See the whole effect first: every entry the batch would post, with its total.
  # Do this before the real one — the ledger has no UPDATE and no DELETE.
  mnemosine batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --dry-run
  # Apply the batch in ONE transaction: all the rows or none of them. A batch
  # that has not passed check is refused.
  mnemosine batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Apply what is valid and leave the invalid rows staged, unattended. Replaying
  # the same key returns the recorded result instead of posting a second time.
  mnemosine batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --partial --yes --idempotency-key lote-julio-2026
`,
  reverse: `
Examples:
  # Mirror every entry the batch posted, as the unit it always was. --reason is
  # required: an import error is batch-shaped, not entry-shaped.
  mnemosine batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --reason "El archivo traia el mes equivocado"
  # Which entries would be mirrored, without keeping anything. One entry already
  # reversed by hand stops the whole thing, naming its folio.
  mnemosine batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --dry-run
  # Date every mirror into the month being closed instead of today.
  mnemosine batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --as-of 2026-07-31 --reason "Reversa del lote de julio"
`,
} as const;

export function registerBatchCommand(program: Command, deps: BatchCommandDeps): void {
  const batch = describeCommand(program.command('batch').alias('lote'), 'help.batch.description');

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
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

  /** Una escritura no adivina la entidad: la nombra o la tiene fijada. */
  const entityForWrite = async (opts: CommonOpts) => {
    // Inquilino PRIMERO: la resolución de entidad va acotada por RLS, así que
    // un --tenant aplicado después no resolvería nada.
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  const contexto = (ctx: { tenantId: string; entityId: string }): ContextoLote => ({
    tenantId: ctx.tenantId,
    entityId: ctx.entityId,
  });

  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!process.stdin.isTTY) return false;
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      // Por el kernel: la gramática de «sí» es una sola en todo el CLI y
      // entiende los dos idiomas. La de aquí sólo aceptaba `y`/`yes`, de modo
      // que un «sí» tecleado en español contaba como NO.
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      if (veredicto.incomprendida !== undefined) {
        process.stderr.write(`${t('bank.confirm.taken_as_no', { reason: noEntendi(veredicto.incomprendida) })}\n`);
      }
      return veredicto.si;
    } finally {
      rl.close();
    }
  };

  /** El aborto que NO parece un fallo: sin TTY se nombra `-y` por su nombre. */
  const exigirConfirmacion = async (pregunta: string, comando: string): Promise<void> => {
    if (await ask(pregunta)) return;
    throw abortedByUser(
      process.stdin.isTTY
        ? { key: 'no_changes_ledger_untouched' }
        : { key: 'no_changes_no_terminal', params: { command: comando } }
    );
  };

  /** Aviso de idempotencia: stderr, para que un tubo --json siga siendo JSON. */
  const avisarRepetido = (clave: string | undefined, que: string): void => {
    process.stderr.write(
      deps.palette.yellow(`${t('ledger.batch.idempotency_hit', { key: clave ?? '', what: que })}\n`)
    );
  };

  /** Cede la ficha escrita a mano en cuanto el usuario pide otra forma. */
  const legible = (opts: CommonOpts): boolean =>
    !opts.json &&
    (opts.format ?? 'table') === 'table' &&
    !opts.quiet &&
    opts.output === undefined &&
    opts.fields === undefined;

  /**
   * Un valor de --status que no existe es un error de USO (2), no una
   * validación fallida del dominio (4): un guion que confunde un typo con
   * «los libros están mal» es un guion que nadie puede vigilar. Aquí además
   * se le dice al que tecleó el vocabulario del catálogo que esta tabla habla
   * el de la 045.
   */
  const unSoloEstado = (status?: string[]): string | undefined => {
    if (!status || status.length === 0) return undefined;
    if (status.length > 1) {
      throw usageError({ key: 'ledger.batch.status.one_at_a_time' });
    }
    const s = status[0];
    if (!(ESTADOS_LOTE as readonly string[]).includes(s)) {
      throw usageError({ key: 'ledger.batch.status.unknown', params: { value: s, statuses: ESTADOS_LOTE.join(', ') } });
    }
    return s;
  };

  /** El filtro de `--check`, contra el vocabulario cerrado del servicio. */
  const filtroDeCategorias = (spec?: string): Set<string> | undefined => {
    if (!spec) return undefined;
    const pedidas = spec.split(',').map((c) => c.trim()).filter(Boolean);
    if (pedidas.length === 0) return undefined;
    const desconocidas = pedidas.filter(
      (c) => !(CATEGORIAS_DE_HALLAZGO as readonly string[]).includes(c)
    );
    if (desconocidas.length > 0) {
      throw usageError({
        key: 'ledger.batch.check.categories_unknown',
        params: { unknown: desconocidas.join(', '), categories: CATEGORIAS_DE_HALLAZGO.join(', ') },
      });
    }
    return new Set(pedidas);
  };

  // ---- batch list --------------------------------------------------
  const list = describeCommand(batch.command('list').alias('listar'), 'help.batch.list.description');
  withReadFlags(list);
  optionByKey(list, '--kind <kind>', 'help.batch.list.option.kind', {
    params: { kinds: CLASES_DE_LOTE.join(', ') },
  });
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action((opts: CommonOpts & { kind?: string }, cmd: Command) =>
    run(async () => {
      const ctx = await entityOf(opts);

      // El grupo de tiempo completo se declara (contrato de lista) y lo que el
      // servicio no puede honrar se rechaza EN VOZ ALTA: una bandera aceptada
      // y no leída es una promesa incumplida — el defecto exacto que `ap
      // reconcile` ya cazó con --fields.
      for (const [flag, opcion] of [
        ['--period', 'period'],
        ['--until', 'until'],
        ['--as-of', 'asOf'],
        ['--date-basis', 'dateBasis'],
      ] as const) {
        if (cmd.getOptionValueSource(opcion) === 'cli') {
          throw usageError({ key: 'ledger.batch.list.flag_unsupported', params: { flag } });
        }
      }
      if (opts.offset !== undefined) {
        throw usageError({ key: 'ledger.batch.list.offset_unsupported' });
      }

      const limit = opts.all ? 1000 : (opts.limit ?? 50);
      const lotes = await listBatches(contexto(ctx), {
        status: unSoloEstado(opts.status),
        kind: opts.kind,
        since: opts.since,
        limit,
      });

      const zone = await zoneFor(ctx);
      render(
        lotes.map((l) => ({ ...l, created_at: dia(l.created_at, zone) })),
        {
          ...opts,
          idField: 'id',
          numeric: NUMERICAS,
          // `--fields` manda TAMBIÉN en la tabla por omisión; sin él, las
          // columnas que caben en una terminal. file_hash y created_by quedan
          // disponibles por --fields.
          fields:
            opts.fields ??
            'id,status,layout,file_name,rows_total,rows_invalid,entries_posted,created_at',
        }
      );
      if (lotes.length === limit) {
        process.stderr.write(deps.palette.yellow(`${t('ledger.batch.list.capped', { count: lotes.length })}\n`));
      }
    })
  );

  // ---- batch show --------------------------------------------------
  const show = describeCommand(batch.command('show').alias('ver'), 'help.batch.show.description');
  argumentByKey(show, '<id>', 'help.batch.show.argument.id');
  withOutput(withContext(show));
  optionByKey(show, '--errors-only', 'help.batch.show.option.errors_only');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((id: string, opts: CommonOpts & { errorsOnly?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const detalle = await showBatch(contexto(ctx), id);
      const filas = opts.errorsOnly
        ? detalle.filas.filter((f) => f.parse_error !== null)
        : detalle.filas;
      const p = deps.palette;
      const zone = await zoneFor(ctx);

      if (!legible(opts)) {
        // Un solo documento con las filas anidadas: la respuesta de la máquina
        // es el mismo objeto que la del servicio, para que no diverjan.
        render(
          [
            {
              ...detalle.lote,
              created_at: dia(detalle.lote.created_at, zone),
              filas,
              errores_por_categoria: detalle.errores_por_categoria,
            },
          ],
          { ...opts, idField: 'id' }
        );
        return;
      }

      const l = detalle.lote;
      const out = process.stdout;
      out.write(`\n${p.bold(t('ledger.batch.title', { id: l.id }))} ${p.dim(`· ${l.status} · ${l.kind}/${l.layout}`)}\n`);
      const ficha = (etiqueta: string, valor: string) =>
        out.write(`  ${p.dim(etiqueta.padEnd(12))}${valor}\n`);
      ficha(
        t('ledger.batch.show.file_label'),
        `${l.file_name ?? t('ledger.batch.show.unnamed')} · sha256 ${l.file_hash.slice(0, 12)}…`
      );
      ficha(
        t('ledger.batch.show.rows_label'),
        t('ledger.batch.show.rows', { total: l.rows_total, invalid: l.rows_invalid, posted: l.entries_posted })
      );
      ficha(
        t('ledger.batch.show.prepared_label'),
        t('ledger.batch.show.prepared', { date: dia(l.created_at, zone), user: l.created_by })
      );

      out.write(`\n${p.bold(t('ledger.batch.show.rows_title'))} ${p.dim(`(${filas.length})`)}\n`);
      if (filas.length === 0) {
        out.write(
          p.dim(`  ${t(opts.errorsOnly ? 'ledger.batch.show.no_parse_errors' : 'ledger.batch.show.empty')}\n`)
        );
      } else {
        render(
          filas.map((f) => ({
            fila: f.row_number,
            fecha: f.date ?? '',
            entry_type: f.entry_type,
            lineas: f.lineas ?? '',
            total_debe: f.total_debe ?? '',
            poliza: f.entry_number ?? '',
            reversada: f.entry_reversed ? '✓' : '',
            error: f.parse_error ? `[${f.categoria ?? 'otro'}] ${f.parse_error}` : '',
          })),
          { format: 'table', idField: 'fila', numeric: ['fila', 'lineas', 'total_debe'] }
        );
      }

      const categorias = Object.entries(detalle.errores_por_categoria);
      if (categorias.length > 0) {
        out.write(
          `\n  ${p.dim(t('ledger.batch.show.errors_by_category'))} ` +
            categorias.map(([c, n]) => `${c}=${n}`).join(' · ') +
            '\n'
        );
      }
      out.write('\n');
    })
  );

  // ---- batch check -------------------------------------------------
  const check = describeCommand(batch.command('check').alias('verificar'), 'help.batch.check.description');
  argumentByKey(check, '<id>', 'help.batch.check.argument.id');
  withOutput(withStrict(withContext(check)));
  // NOTE: `cuenta`, `periodo` and `forma` are VALUES the user types (the
  // service's closed vocabulary), so they travel as {categories}, unchanged in
  // every language. The surface census (`npm run ux:status`) counts this leaf as
  // prose outside the canonical language, and is right about what it sees. They
  // are not renamed here: the language of a flag value is the owner's decision,
  // left for I23 (MNE-001-200) by the acceptance of MNE-001-426 on #314.
  optionByKey(check, '--check <names>', 'help.batch.check.option.check', {
    params: { categories: CATEGORIAS_DE_HALLAZGO.join(', ') },
  });
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', EJEMPLOS.check);
  check.action((id: string, opts: CommonOpts & { check?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const pedidas = filtroDeCategorias(opts.check);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const p = deps.palette;

      const r = await checkBatch(contexto(ctx), id, reviewer.userId, {
        strict: opts.strict === true, language: getLanguage(),
      });

      const conHallazgo = r.filas.filter((f) => !f.ok || f.advertencias.length > 0);
      const visibles = pedidas
        ? conHallazgo.filter((f) => f.categoria !== null && pedidas.has(f.categoria))
        : conHallazgo;
      const bloqueantesOcultas = pedidas
        ? conHallazgo.filter((f) => !f.ok && !visibles.includes(f)).length
        : 0;

      if (!legible(opts)) {
        render(
          visibles.map((f: HallazgoDeFila) => ({
            row_number: f.row_number,
            ok: f.ok,
            categoria: f.categoria ?? '',
            errores: f.errores.join(' | '),
            advertencias: f.advertencias.join(' | '),
          })),
          { ...opts, idField: 'row_number', numeric: ['row_number'] }
        );
      } else {
        const out = process.stdout;
        out.write(
          `\n${p.bold(t('ledger.batch.title', { id: r.batchId }))} ${p.dim(
            t('ledger.batch.check.rows_checked', { count: r.validas + r.invalidas }) +
              (opts.strict ? t('ledger.batch.check.strict') : '') +
              (pedidas ? t('ledger.batch.check.narrowed', { categories: [...pedidas].join(',') }) : '')
          )}\n\n`
        );
        for (const f of visibles) {
          if (!f.ok) {
            out.write(
              `  ${p.red('✘')} ${t('ledger.batch.row', { row: f.row_number })} ${p.dim(`[${f.categoria ?? 'otro'}]`)} — ` +
                `${reasonsOf(f)}\n`
            );
          } else {
            out.write(
              `  ${p.yellow('!')} ${t('ledger.batch.row', { row: f.row_number })} — ${f.advertencias.join('; ')}\n`
            );
          }
        }
        if (visibles.length === 0) out.write(p.dim(`  ${t('ledger.batch.check.nothing_to_show')}\n`));
        out.write(
          r.invalidas === 0
            ? `\n${p.green('✔')} ${t('ledger.batch.check.all_valid', { count: r.validas, status: r.status })}\n`
            : `\n${p.red('✘')} ${t('ledger.batch.check.some_invalid', { invalid: r.invalidas, valid: r.validas, status: r.status })}\n`
        );
      }

      if (bloqueantesOcultas > 0) {
        process.stderr.write(
          p.yellow(`${t('ledger.batch.check.hidden_blocking', { count: bloqueantesOcultas })}\n`)
        );
      }

      // 4 es «encontré algo», nunca «no pude mirar»: los fallos de
      // infraestructura suben como error y salen 1/2/3 por exitCodeFor.
      const advertencias = r.filas.filter((f) => f.ok && f.advertencias.length > 0).length;
      return checkExitCode(
        { blocking: r.invalidas, warning: advertencias },
        { strict: opts.strict === true }
      );
    })
  );

  // ---- batch post --------------------------------------------------
  const post = describeCommand(batch.command('post').alias('contabilizar'), 'help.batch.post.description');
  argumentByKey(post, '<id>', 'help.batch.post.argument.id');
  withContext(post);
  optionByKey(post, '--partial', 'help.batch.post.option.partial');
  optionByKey(post, '--json', 'help.batch.post.option.json');
  declareRisk(post, {
    risk: 'irreversible',
    llave: { scope: 'batch post' },
    agent: false,
    writes:
      'POSTED journal_entries + journal_entry_lines (source_type=import_batch, source_id=row) ' +
      'and the batch header (status, rows_invalid)',
  });
  post.addHelpText('after', EJEMPLOS.post);
  post.action((id: string, opts: CommonOpts & { partial?: boolean }) =>
    run(async () => {
      const ctx = await entityForWrite(opts);
      const { dryRun } = gateMutation(post, opts as unknown as Record<string, unknown>);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const p = deps.palette;
      const partial = opts.partial === true;
      const cx = contexto(ctx);

      const ensayar = (): Promise<ResultadoAplicacion> =>
        postBatch(cx, id, reviewer.userId, { partial, dryRun: true, language: getLanguage() });

      /** Lo que va a pasar (o pasó), fila por fila y con el total enfrente. */
      const mostrar = (r: ResultadoAplicacion): void => {
        const out = process.stdout;
        out.write(
          `\n${p.bold(t('ledger.batch.title', { id: r.batchId }))} ${p.dim(
            t('ledger.batch.post.preview', {
              count: r.posteadas.length,
              total: r.total_debe,
              already: r.ya_posteadas > 0 ? t('ledger.batch.post.already', { count: r.ya_posteadas }) : '',
            })
          )}\n`
        );
        for (const fila of r.posteadas) {
          out.write(`    ${t('ledger.batch.row', { row: fila.row_number })} → ${fila.entry_number}\n`);
        }
        if (r.invalidas.length > 0) {
          out.write(`\n  ${p.yellow(t('ledger.batch.post.left_staged', { count: r.invalidas.length }))}\n`);
          for (const h of r.invalidas) {
            out.write(
              `    ${p.red('✘')} ${t('ledger.batch.row', { row: h.row_number })} ${p.dim(`[${h.categoria ?? 'otro'}]`)} — ` +
                `${reasonsOf(h)}\n`
            );
          }
        }
      };

      let resultado: ResultadoAplicacion;
      let repetido = false;

      if (dryRun) {
        resultado = await ensayar();
      } else {
        // Sin -y se ensaya, se enseña y se pregunta sobre lo ensayado: lo que
        // el operador lee antes de decir que sí sale del MISMO código que va a
        // escribir. Con -y no hay ensayo: nadie va a leer la vista previa.
        if (opts.yes !== true) {
          const previo = await ensayar();
          if (legible(opts)) mostrar(previo);
          await exigirConfirmacion(
            t('ledger.batch.post.confirm', {
              count: previo.posteadas.length,
              id,
              total: previo.total_debe,
              left:
                previo.invalidas.length > 0
                  ? t('ledger.batch.post.confirm_left', { count: previo.invalidas.length })
                  : '',
            }),
            'batch post'
          );
        }
        // `conLlave` exige una carga indexable (viaja como JSONB): se envuelve
        // en { v } y se desenvuelve aquí, igual que el `bajoLlave` de F05d.
        const acto = await conLlave(
          { tenantId: ctx.tenantId, entityId: ctx.entityId },
          {
            scope: 'batch post',
            clave: opts.idempotencyKey,
            // `--partial` entra en la carga: el mismo lote aplicado entero y
            // aplicado a medias son dos actos, y el segundo no puede
            // contestarse con el informe del primero.
            payloadHash: hashDeCarga(id, 'post', partial),
          },
          async () => ({ v: await postBatch(cx, id, reviewer.userId, { partial, language: getLanguage() }) })
        );
        repetido = acto.repetido;
        resultado = acto.resultado.v;
        if (repetido) {
          avisarRepetido(opts.idempotencyKey, t('ledger.batch.post.recorded', { count: resultado.posteadas.length, id }));
        } else {
          // Tras el commit y sólo tras el commit: en ensayo el servicio ya
          // devuelve la lista vacía, y en un hit de idempotencia esta corrida
          // no posteó nada que atestar.
          for (const a of resultado.attestations) {
            attestEntryAsync(ctx.tenantId, a.entityId, a.entryId);
          }
        }
      }

      if (opts.json) {
        render(
          [
            {
              batch_id: resultado.batchId,
              status: resultado.status,
              posteadas: resultado.posteadas,
              ya_posteadas: resultado.ya_posteadas,
              // The row as it always was: the keys are for a screen, not for a script.
              invalidas: resultado.invalidas.map(({ errorTexts: _keys, ...row }) => row),
              total_debe: resultado.total_debe,
              dry_run: resultado.dryRun,
            },
          ],
          { json: true, idField: 'batch_id' }
        );
      } else {
        if (opts.yes === true || dryRun) mostrar(resultado);
        process.stdout.write(
          `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(t('ledger.batch.receipt_title', { id: resultado.batchId }))} ${p.dim(
            t('ledger.batch.post.receipt', {
              status: resultado.status,
              posted: resultado.posteadas.length,
              already: resultado.ya_posteadas,
              staged: resultado.invalidas.length,
              total: resultado.total_debe,
            })
          )}\n`
        );
      }
      if (dryRun) {
        process.stderr.write(p.yellow(`${t('ledger.batch.post.dry_run')}\n`));
      }
      // 4 es «hay algo que mirar»: un --partial que dejó filas atrás no es un
      // éxito silencioso — el guion que lo corre tiene que enterarse.
      if (resultado.invalidas.length > 0) return ExitCode.VALIDATION;
    })
  );

  // ---- batch reverse -----------------------------------------------
  const reverse = describeCommand(batch.command('reverse').alias('reversar'), 'help.batch.reverse.description');
  argumentByKey(reverse, '<id>', 'help.batch.reverse.argument.id');
  withContext(reverse);
  optionByKey(reverse, '--as-of <date>', 'help.batch.reverse.option.as_of');
  optionByKey(reverse, '--json', 'help.batch.reverse.option.json');
  // declareRisk añade --reason por ser verbo de deshacer, y gateMutation la
  // exige salvo en ensayo.
  declareRisk(reverse, {
    risk: 'irreversible',
    llave: { scope: 'batch reverse' },
    agent: false,
    writes:
      'POSTED mirror journal_entries (no source_type, like every reversal) + ' +
      'reversed_by_entry_id of each entry of the batch',
  });
  reverse.addHelpText('after', EJEMPLOS.reverse);
  reverse.action((id: string, opts: CommonOpts & { asOf?: string }) =>
    run(async () => {
      const ctx = await entityForWrite(opts);
      const { dryRun, reason } = gateMutation(reverse, opts as unknown as Record<string, unknown>);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const p = deps.palette;
      const cx = contexto(ctx);
      // El servicio exige motivo SIEMPRE (una reversa sin motivo no deja
      // rastro utilizable); el núcleo permite ensayar sin --reason. El
      // marcador sólo puede llegar al camino del ensayo, que se revierte.
      // MNE-001-229: a token, not prose: no screen reads it and no row keeps it.
      const motivo = reason ?? 'dry-run:no-reason';

      const ensayar = (): Promise<ResultadoReversa> =>
        reverseBatch(cx, id, reviewer.userId, {
          reason: motivo,
          asOf: opts.asOf,
          dryRun: true,
        });

      /** Las pólizas que se van a espejar, una por una. */
      const mostrar = (r: ResultadoReversa): void => {
        const out = process.stdout;
        out.write(
          `\n${p.bold(t('ledger.batch.title', { id: r.batchId }))} ${p.dim(
            t('ledger.batch.reverse.preview', {
              count: r.espejos.length,
              dated: opts.asOf ? t('ledger.batch.reverse.dated', { date: opts.asOf }) : '',
            })
          )}\n`
        );
        for (const e of r.espejos) {
          out.write(`    ${e.original} → ${e.espejo}\n`);
        }
      };

      let resultado: ResultadoReversa;
      let repetido = false;

      if (dryRun) {
        resultado = await ensayar();
      } else {
        if (opts.yes !== true) {
          const previo = await ensayar();
          if (legible(opts)) mostrar(previo);
          await exigirConfirmacion(
            t('ledger.batch.reverse.confirm', { id, count: previo.espejos.length }),
            'batch reverse'
          );
        }
        const acto = await conLlave(
          { tenantId: ctx.tenantId, entityId: ctx.entityId },
          {
            scope: 'batch reverse',
            clave: opts.idempotencyKey,
            // La fecha entra en la carga (el mismo lote reversado a otra fecha
            // es otro acto); el texto del motivo no — reintentar con la
            // redacción corregida no debe acusar conflicto.
            payloadHash: hashDeCarga(id, 'reverse', opts.asOf),
          },
          async () => ({
            v: await reverseBatch(cx, id, reviewer.userId, {
              reason: reason as string,
              asOf: opts.asOf,
            }),
          })
        );
        repetido = acto.repetido;
        resultado = acto.resultado.v;
        if (repetido) {
          avisarRepetido(opts.idempotencyKey, t('ledger.batch.reverse.recorded', { count: resultado.espejos.length, id }));
        } else {
          for (const a of resultado.attestations) {
            attestEntryAsync(ctx.tenantId, a.entityId, a.entryId);
          }
        }
      }

      if (opts.json) {
        render(
          [
            {
              batch_id: resultado.batchId,
              status: resultado.status,
              espejos: resultado.espejos,
              dry_run: resultado.dryRun,
            },
          ],
          { json: true, idField: 'batch_id' }
        );
      } else {
        if (opts.yes === true || dryRun) mostrar(resultado);
        process.stdout.write(
          `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(t('ledger.batch.receipt_title', { id: resultado.batchId }))} ${p.dim(
            t('ledger.batch.reverse.receipt', { count: resultado.espejos.length, status: resultado.status })
          )}\n`
        );
      }
      if (dryRun) {
        process.stderr.write(
          p.yellow(`${t('ledger.batch.reverse.dry_run')}\n`)
        );
      }
    })
  );
}
