import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { stdin } from 'node:process';
import type { Command } from 'commander';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import { resolveClosablePeriod } from './kernel/closable-period.js';
import { resolveReviewer } from '../ai/draft-service.js';
import {
  listClosablePeriods,
  nextPeriodToClose,
  getCloseReadiness,
  type ClosablePeriod,
  type CloseReadiness,
} from '../ai/close-service.js';
import {
  CLOSE_CHECK_CODES,
  CLOSE_CHECK_ITEMS,
  MEXICAN_CLOSE_CHECKS,
  type PeriodCloseChecklistItem,
} from '../services/accounting/period-close.js';
import { explainCloseCheck } from '../services/accounting/close-explain.js';
import { keepsMexicanBooks } from '../services/jurisdiction/jurisdiction.js';
import {
  conductClose,
  describeLiveRun,
  describeOpenRun,
  isClosingStep,
  latestRunOf,
  liveRunOf,
  openRunOf,
  CLOSING_STEPS,
  type ClosingRunOutcome,
} from '../services/accounting/closing-conductor.js';
import {
  buildClosingPack,
  latestClosedPeriodOf,
  parseClosingPack,
  storeClosingPack,
  verdictFindings,
  verifyClosingPack,
  type ClosingPack,
  type PackDifference,
  type PackVerdict,
} from '../services/accounting/closing-pack.js';
import { resolvePeriod } from '../services/accounting/fiscal-calendar-service.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { translateDomainError } from './entry-command.js';
import type { Palette } from './palette.js';
import { registerClosingFx } from './closing-fx-command.js';
import { registerClosingAttestation } from './closing-attestation-command.js';
import { getLanguage, t, type MessageParams, type TranslationKey } from '../i18n/index.js';
import {
  abortedByUser,
  blockedByState,
  declareRisk,
  gateMutation,
  render,
  resolveFormat,
  requireExplicitEntity,
  resolveActiveEntity,
  withContext,
  withOutput,
  withStrict,
  describeCommand,
  describeOption,
  optionByKey,
  argumentByKey,
  checkExitCode,
  usageError,
  notFound,
  exitCodeFor,
  ExitCode,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine closing · cierre-proceso — EL CIERRE COMO PROCESO
//
// F06b entregó las tres hojas de LECTURA, que ya tenían backend:
// `getCloseReadiness` (motor + bloqueos de IA) y los detectores de
// `getPeriodCloseStatus`, con código estable por casilla.
//
//   preview  — ¿puede el periodo entrar en cierre, y qué falta?
//   check    — el catálogo de verificaciones, o sólo las nombradas
//   explain  — los renglones ofensores de UNA verificación y su remedio
//
// Las tres son ✓ para el agente: leer nunca certifica nada.
//
// A6 AÑADE EL CONDUCTOR, y sólo él:
//
//   run           — conduce el cierre: devengo, amortización, depreciación,
//                   checklist, cierre suave y cierre duro (#99), en ese orden
//   pack generate — sella las cifras del periodo en un expediente
//   pack verify   — el expediente vuelve a correrse contra los libros
//
// MNE-001-083 adds `fx revalue` (closing-fx-command.ts): the closing
// revaluation of foreign balances, NIF B-15. It joins the conductor in
// MNE-001-112.
//
// Las filas de F06d que siguen sin existir —`start`, `status`, `task*`,
// `approve`, `calendar*`, `template*`— siguen sin existir NI COMO ESQUELETO,
// porque un comando que existe y no hace lo que su fila promete es peor que su
// ausencia. Lo que A6 entrega son las dos que su tarjeta nombra: el conductor y
// su expediente.
//
// `close --check` SIGUE EXISTIENDO como bandera de la hoja `close` (REGISTRY
// §5 #6): `closing check` no la sustituye, la complementa con códigos
// estables y filtrado.
// ============================================================

export interface ClosingCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba: responde la confirmación de `closing run`. */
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
  strict?: boolean;
}

const MARK = { done: '✔', missing: '✘' } as const;

/**
 * ¿Toca la ficha escrita a mano, o cede a `render`? La misma regla que
 * `bank account show` y por lo mismo: `--format` nace con valor 'table', así
 * que se compara contra él (no contra undefined), y un `--fields` declarado
 * que sólo se leyera en json sería una promesa incumplida — la mentira exacta
 * que ya se cazó en `ap reconcile`.
 */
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
 * Cuenta lo que las casillas SELECCIONADAS pesan, para el código de salida:
 * una casilla incompleta cuenta según su `severity`. Pura y exportada: el
 * contrato de salida de `closing check --check a,b` se prueba sin base.
 */
export function conteoParaSalida(
  casillas: readonly PeriodCloseChecklistItem[]
): { blocking: number; warning: number } {
  let blocking = 0;
  let warning = 0;
  for (const c of casillas) {
    if (c.is_complete) continue;
    if (c.severity === 'blocking') blocking += 1;
    else warning += 1;
  }
  return { blocking, warning };
}

/** Render puro de las casillas, con su código: probable sin terminal. */
export function renderCasillas(
  casillas: readonly PeriodCloseChecklistItem[],
  c: Pick<Palette, 'dim' | 'red'>
): string[] {
  if (casillas.length === 0) return [c.dim(`  ${t('closing.check.none_selected')}`)];
  const ancho = Math.max(...casillas.map((x) => x.codigo.length));
  return casillas.map((item) => {
    const marca = item.is_complete ? MARK.done : MARK.missing;
    const peso = item.is_complete ? '' : item.severity === 'blocking' ? ' [blocking]' : ' [warning]';
    const linea = `  ${marca} ${item.codigo.padEnd(ancho)}  ${item.item}${peso}`;
    return item.details ? `${linea}${c.dim(`  ${item.details}`)}` : linea;
  });
}

function makeRunner(deps: ClosingCommandDeps) {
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
 * El reparto de los pasos en pantalla. Puro y exportado: el contrato de lo que
 * el operador lee no necesita una base para probarse.
 */
export function renderSteps(
  outcome: ClosingRunOutcome,
  c: Pick<Palette, 'dim' | 'red'>
): string[] {
  const STEP_MARK: Record<string, string> = {
    done: MARK.done,
    skipped: '·',
    pending: '·',
    blocked: MARK.missing,
    failed: MARK.missing,
  };
  const width = Math.max(...CLOSING_STEPS.map((s) => s.length));
  return outcome.steps.map((p) => {
    const mark = STEP_MARK[p.status] ?? '?';
    const body = `  ${mark} ${p.step.padEnd(width)}  ${p.detail}`;
    const suffix = p.priorAttempt ? c.dim(`  ${t('closing.run.prior_attempt')}`) : '';
    return p.status === 'blocked' || p.status === 'failed'
      ? c.red(body) + suffix
      : body + suffix;
  });
}

/**
 * El código de salida de una corrida, en UNA regla para el ensayo y para la
 * corrida de verdad.
 *
 * La lección es de `payroll accrue`, y se paga cara: allí el ensayo y la
 * corrida contestaban distinto a la misma condición, de modo que un mes con
 * todas las fichas rotas salía 4 en ensayo y 0 corriendo. Aquí la condición se
 * lee de los PASOS, que son los mismos en los dos modos.
 *
 * Y un paso fallido no sale siempre 1. Si el motor LANZÓ, sale lo que su error
 * merece —un panel mal contestado es un 4 en `depreciation run`, y tiene que
 * serlo aquí también, o un guion no distingue un criterio roto de un proceso
 * caído—. Si el motor devolvió errores por renglón, son hallazgos de datos: 4.
 */
export function runExitCode(outcome: ClosingRunOutcome): ExitCodeValue {
  const fallido = outcome.steps.find((p) => p.status === 'failed');
  if (fallido) {
    return fallido.cause !== undefined
      ? exitCodeFor(translateDomainError(fallido.cause))
      : ExitCode.VALIDATION;
  }
  return checkExitCode({
    blocking: outcome.steps.filter((p) => p.status === 'blocked').length,
    warning: 0,
  });
}

/**
 * Las filas del anexo en csv, tsv y md: las diferencias Y lo que el veredicto
 * acusa sin ser una diferencia de campo.
 *
 * Sólo con las diferencias, un expediente forjado —concuerda consigo mismo,
 * sus cifras reproducen, nadie lo emitió— escribía un anexo VACÍO y salía 4
 * sin decir por qué: el auditor recibía un archivo sin filas y un rojo.
 */
/** A row of the verify annex: a field difference, or a verdict-level finding. */
export interface VerdictRow {
  kind: PackDifference['kind'] | 'seal' | 'registry' | 'envelope';
  path: string;
  expected: string;
  actual: string;
}

const ANNEX_CELLS = ['issued', 'not_issued', 'as_registered', 'differs'] as const;
/** A cell of the annex stays English in the row: csv and tsv are read by scripts (the `backup list` rule). */
const annexCell = (cell: (typeof ANNEX_CELLS)[number]): string => t(`closing.pack.verify.row.${cell}`, {}, 'en');
/** The md table says those cells in the person's language, through the kernel's `labelled` hook. */
const annexLabel = (value: string): string => {
  const cell = ANNEX_CELLS.find((c) => annexCell(c) === value);
  return cell ? t(`closing.pack.verify.row.${cell}`) : value;
};

export function verdictRows(verdict: PackVerdict): VerdictRow[] {
  const rows: VerdictRow[] = [];
  if (!verdict.sealIntact) {
    rows.push({ kind: 'seal', path: 'seal', expected: verdict.expectedSeal, actual: verdict.recomputedSeal });
  }
  if (!verdict.issued) {
    rows.push({ kind: 'registry', path: 'closing_packs', expected: annexCell('issued'), actual: annexCell('not_issued') });
  } else if (!verdict.envelopeMatches) {
    rows.push({ kind: 'envelope', path: 'envelope', expected: annexCell('as_registered'), actual: annexCell('differs') });
  }
  return [...rows, ...verdict.differences];
}

/**
 * La última línea de la corrida, dicha según lo que de verdad pasó.
 *
 * Decía «arregla la causa y vuelve a correr con --resume» en cualquier alto, y
 * tras un ensayo eso se negaba (el ensayo no abre corrida), y tras un
 * `--stop-at` no había causa que arreglar.
 */
export function runClosingLine(
  outcome: ClosingRunOutcome,
  stopAt?: string,
  hasOpenRun = false,
  hasLiveRun = false
): string {
  const step = outcome.haltedAtStep;
  // Tras un ensayo, la corrida de verdad necesitará --resume si el periodo
  // tiene una corrida abierta: sin decirlo, el consejo del ensayo manda a un
  // comando que el conductor va a negar. And a run another conductor is still
  // acting on is not one to resume yet: the conductor would refuse that too.
  const how = t(hasLiveRun ? 'closing.run.how_wait' : hasOpenRun ? 'closing.run.how_resume' : 'closing.run.how_fresh');
  const p = {
    step: String(step), how,
    seal: `\`mnemosine close --period "${outcome.periodName}" --hard\``,
    command: `\`mnemosine closing pack generate "${outcome.periodName}"\``,
  };
  switch (outcome.status) {
    case 'completed':
      return t('closing.run.line.completed', p);
    case 'stopped':
      return t(step === 'hard-close' ? 'closing.run.line.stopped_seal' : 'closing.run.line.stopped', p);
    case 'blocked':
      return t('closing.run.line.blocked', p);
    case 'failed':
      // Past the soft close there is no open period to resume: the seal is by hand.
      return t(step === 'hard-close' ? 'closing.run.line.failed_seal' : 'closing.run.line.failed', p);
    case 'previewed':
      if (step && step === stopAt) return t('closing.run.line.previewed_stop', p);
      if (step) return t('closing.run.line.previewed_block', p);
      return t('closing.run.line.previewed', p);
  }
}

/**
 * Escribe el expediente a un archivo TEMPORAL junto al destino, y devuelve su
 * ruta: el destino no se toca hasta que el registro acepte el expediente.
 *
 * Los bytes son los del documento sellado, con salto final: `closing pack
 * verify` los vuelve a leer y `sealOf` los vuelve a hashear, así que el disco
 * y el sello no pueden discrepar. Crea la carpeta si falta, como el XML del
 * Anexo 24: pedir un destino y que falle por un directorio inexistente es
 * fricción sin ganancia.
 */
function writeDossierDraft(destination: string, pack: ClosingPack): string {
  const absolute = path.resolve(destination);
  mkdirSync(path.dirname(absolute), { recursive: true });
  const draft = `${absolute}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
  return draft;
}

/**
 * El periodo sobre el que se pregunta: el nombrado, o el más viejo abierto —
 * el mismo criterio que la hoja `close`, porque las dos superficies tienen
 * que contestar sobre EL MISMO mes o una previsualización no previsualiza.
 */
/**
 * MNE-001-782. A row of `closing explain` that comes from a keyed finding has
 * its text painted here, at the edge, in the reader's language, as `ledger
 * check` paints the same finding; `detail_key` and `detail_params` stay on the
 * row. A row without a key comes back as it came.
 */
export function paintKeyedRow(row: Row): Row {
  const { detail_key: key, detail_params: params } = row;
  return typeof key === 'string'
    ? { ...row, detalle: t(key as TranslationKey, (params ?? {}) as MessageParams) }
    : row;
}

async function periodoOMasViejo(ctx: AgentContext, nombre?: string): Promise<ClosablePeriod> {
  const periodos = await listClosablePeriods(ctx);
  if (periodos.length === 0) {
    throw notFound({ key: 'closing.period.none_to_preview' });
  }
  if (!nombre) {
    const siguiente = await nextPeriodToClose(ctx);
    if (!siguiente) throw notFound({ key: 'closing.period.none_to_preview' });
    return siguiente;
  }
  // The same resolver as `close --period`, so both answer about the same
  // month for the same text (#327).
  return resolveClosablePeriod(ctx, nombre, periodos);
}

/**
 * El periodo que el conductor conduce: uno ABIERTO.
 *
 * `listClosablePeriods` devuelve abiertos Y en cierre suave, porque es la
 * lista de lo que `close` puede cerrar del todo. Para el conductor un periodo
 * en cierre suave no tiene nada que conducir, y tomarlo por omisión volvía a
 * correr los motores sobre el mes ya cerrado mientras el abierto esperaba.
 */
async function periodToConduct(ctx: AgentContext, name?: string): Promise<ClosablePeriod> {
  const candidates = await listClosablePeriods(ctx);
  if (!name) {
    const openPeriods = candidates.filter((p) => p.status === 'open');
    const chosen = openPeriods.find((p) => p.overdue) ?? openPeriods[0];
    if (!chosen) throw notFound({ key: 'closing.period.none_to_conduct' });
    return chosen;
  }
  // The same resolver as `close` and `closing preview`: id, YYYY-MM or name,
  // and ambiguity is REFUSED instead of taking the first match. The leaf that
  // posts cannot resolve more loosely than the one that reads: «July» used to
  // hit the July already closed and the refusal spoke of another month.
  return resolveClosablePeriod(ctx, name, candidates, { openOnly: true });
}

/**
 * El periodo que se sella: CUALQUIERA, en cualquier estado.
 *
 * Un expediente se pide casi siempre de un mes ya cerrado —el cierre duro
 * incluido—, y la lista de periodos «por cerrar» no los tiene. Por omisión, el
 * último cerrado: el mes que se acaba de entregar, no el más viejo abierto.
 */
async function periodToSeal(
  ctx: AgentContext,
  name?: string
): Promise<{ id: string; period_name: string }> {
  if (name) {
    const p = await resolvePeriod(ctx.entityId, name);
    return { id: p.id, period_name: p.period_name };
  }
  const latest = await latestClosedPeriodOf(ctx.entityId);
  if (!latest) {
    throw notFound({ key: 'closing.period.none_to_seal', params: { example: '`closing pack generate 2026-07`' } });
  }
  return latest;
}

function cabeceraDePeriodo(r: CloseReadiness, c: Palette): string {
  const p = r.period;
  return (
    c.bold(p.period_name) +
    c.dim(`  ${p.start_date} → ${p.end_date} · ${p.status}${p.overdue ? t('ledger.period.show.overdue') : ''}`)
  );
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// The period is named as everywhere else: YYYY-MM, its id, or an unambiguous
// part of its name (#327). With no argument the answer is about the oldest
// open one, the same rule as `close`: two surfaces answering about different
// months would preview nothing.
//
// Los códigos de `explain` son los estables de `CLOSE_CHECK_CODES`, y por eso
// `check --check` sin valor los imprime sin tocar la base: preguntar qué se
// puede verificar no debería costar una conexión.
//
// Prosa en inglés (idioma del nodo); los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  preview: `
Examples:
  # Can the oldest open period enter close, and what is missing?
  mnemosine closing preview
  # A named month. Blocking items come from the engine AND from the AI queues:
  # a draft dated inside the period stops the close like a red checkbox does.
  mnemosine closing preview 2026-07
  # Warnings block too, for a scripted gate: exit 4 where it would have been 0.
  mnemosine closing preview 2026-07 --strict
`,
  check: `
Examples:
  # The whole catalog over the oldest open period.
  mnemosine closing check
  # What can be verified at all, without touching the database.
  mnemosine closing check --check
  # Two checks only, on a named month. Filtered, the verdict is about WHAT WAS
  # ASKED and nothing else; unfiltered it also weighs the AI blockers.
  mnemosine closing check --period 2026-07 --check trial-balance,ledger-integrity
`,
  explain: `
Examples:
  # The rows keeping one check red, and the exact command that clears them.
  mnemosine closing explain entries-posted
  # Bank lines nobody explained, on a named month, ten rows at most.
  mnemosine closing explain bank-lines-unexplained --period 2026-07 -n 10
  # The offenders as CSV, which is the annex an auditor asks for. The real total
  # travels with the rows, so the --limit cut never passes in silence.
  mnemosine closing explain depreciation-posted --format csv -o cierre-julio-depreciacion.csv
`,
  run: `
Examples:
  # ALWAYS this one first: it says what is pending WITHOUT writing, and it
  # really evaluates the checklist -- the one step that can be asked for free.
  mnemosine closing run --dry-run
  # Conduct the whole month. Four of its steps post to the ledger.
  mnemosine closing run 2026-07 --entity "Acme SA de CV" --yes
  # Do the month but leave the period open: --stop-at stops BEFORE the step.
  mnemosine closing run --stop-at soft-close --yes
  # Soft-close it and leave the irreversible seal to a person.
  mnemosine closing run --stop-at hard-close --yes
  # Continue a run somebody left halted. Without --resume it refuses, on
  # purpose: continuing another person's run in silence is how "I ran it"
  # stops being a claim anybody can stand behind. Every step runs again; the
  # engines post only what is still missing.
  mnemosine closing run --resume --yes
`,
  packGenerate: `
Examples:
  # Seal the month just closed, and write the file the third party gets.
  mnemosine closing pack generate "July 2026" -o cierre-julio.json
  # Without -o the receipt carries the whole document, for a machine that
  # would rather pipe it than write it. Quote the jq filter: zsh globs [0].
  mnemosine closing pack generate 2026-07 --json | jq '.rows[0].document' > cierre-julio.json
`,
  packVerify: `
Examples:
  # The acceptance test of A6: the third party re-runs the dossier.
  mnemosine closing pack verify cierre-julio.json --entity "Acme SA de CV"
  # One row per field that differs, as CSV -- the annex an auditor asks for.
  mnemosine closing pack verify cierre-julio.json --format csv -o deriva.csv
  # A renamed entity or account is a warning, not a moved figure; make it fail too.
  mnemosine closing pack verify cierre-julio.json --strict
`,
} as const;

export function registerClosingCommand(program: Command, deps: ClosingCommandDeps): void {
  // Help by key (#314): help.closing[.<leaf>…].{description,option.<flag>,argument.<name>}.
  const closing = describeCommand(
    program.command('closing').alias('cierre-proceso'),
    'help.closing.description'
  );

  const run = makeRunner(deps);

  /**
   * La confirmación, con la gramática del núcleo y no una escrita a mano:
   * «sí» tecleado en español cuenta como sí en todo el CLI, y una comparación
   * local volvería a contarlo como no.
   */
  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    // La pregunta va a STDERR: con `--json | jq` en una terminal, una pregunta
    // escrita en stdout se mete en la tubería y rompe el documento.
    const rl = readline.createInterface({ input: stdin, output: process.stderr });
    try {
      const verdict = await confirmarConReintento(
        (prompt) => rl.question(prompt).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      if (verdict.incomprendida !== undefined) {
        process.stderr.write(`${t('closing.confirm.taken_as_no', { reason: noEntendi(verdict.incomprendida) })}\n`);
      }
      return verdict.si;
    } finally {
      rl.close();
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    // Tenant PRIMERO, como en toda la familia: bajo RLS una conexión sin
    // app.current_tenant ve cero filas en legal_entities.
    bootstrapTenant(opts.tenant);
    // `close` and `closing` answer about the SAME entity: -e, then
    // MNEMOSINE_ENTITY, then the `entity use` pin (#327).
    return (await resolveActiveEntity({ entity: opts.entity }, { home: deps.home })).ctx;
  };

  // ---- closing preview ---------------------------------------------
  const previewCmd = closing.command('preview').alias('previsualizar');
  const preview = describeCommand(
    argumentByKey(previewCmd, '[period]', 'help.closing.preview.argument.period'),
    'help.closing.preview.description'
  );
  withStrict(withOutput(withContext(preview)));
  declareRisk(preview, { risk: 'lectura', agent: true });
  preview.addHelpText('after', EJEMPLOS.preview);
  preview.action((periodArg: string | undefined, opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const periodo = await periodoOMasViejo(ctx, periodArg);
      const readiness = await getCloseReadiness(ctx, periodo, getLanguage());

      if (!legible(opts)) {
        // UN documento con la listeza entera (periodo, veredicto, bloqueos,
        // casillas anidadas), como `ap reconcile`: la respuesta de la máquina
        // y la del agente no divergen de la del humano.
        render([readiness as unknown as Row], { ...opts, idField: 'canClose' });
      } else {
        // process.stdout.write y no console.log, como ap/bank: console es
        // interceptable (vitest lo secuestra) y el contrato de salida dice
        // que los DATOS van al stream, no al logger.
        const c = deps.palette;
        const out = process.stdout;
        out.write(`\n${cabeceraDePeriodo(readiness, c)}\n\n`);
        for (const linea of renderCasillas(readiness.checklist, c)) out.write(`${linea}\n`);
        if (readiness.blockingIssues.length > 0) {
          out.write(`\n${c.red(`  ${t('closing.readiness.blocking')}`)}\n`);
          for (const b of readiness.blockingIssues) out.write(c.red(`    · ${b}`) + '\n');
        }
        if (readiness.warnings.length > 0) {
          out.write(`\n  ${t('closing.readiness.warnings')}\n`);
          for (const w of readiness.warnings) out.write(c.dim(`    · ${w}`) + '\n');
        }
        out.write(
          '\n' +
            (readiness.canClose
              ? `  ${t('closing.preview.can_enter')}`
              : c.red(`  ${t('closing.preview.cannot_enter')}`)) +
            '\n\n'
        );
      }
      // El contrato §4: limpio 0, hallazgo bloqueante 4, advertencia 0
      // salvo --strict. Los bloqueos de IA cuentan como hallazgos: un
      // borrador sin revisar detiene el cierre igual que una casilla roja.
      return checkExitCode(
        { blocking: readiness.blockingIssues.length, warning: readiness.warnings.length },
        { strict: opts.strict }
      );
    })
  );

  // ---- closing check -----------------------------------------------
  const check = describeCommand(
    closing.command('check').alias('verificar'),
    'help.closing.check.description'
  );
  withStrict(withOutput(withContext(check)));
  optionByKey(check, '--check [codes]', 'help.closing.check.option.check');
  optionByKey(check, '--period <expr>', 'help.closing.check.option.period');
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', EJEMPLOS.check);
  check.action((opts: CommonOpts & { check?: string | boolean; period?: string }) =>
    run(async () => {
      // `--check` sin valor: el registro, sin tocar la base — la pregunta
      // «¿qué se puede verificar?» no debería costar una conexión (el mismo
      // criterio que `bank statement check --check`).
      if (opts.check === true) {
        render(
          CLOSE_CHECK_CODES.map((codigo) => ({ check: codigo, item: CLOSE_CHECK_ITEMS[codigo] })),
          { ...opts, idField: 'check' }
        );
        return ExitCode.OK;
      }

      const pedidos =
        typeof opts.check === 'string'
          ? opts.check.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
          : undefined;
      if (pedidos) {
        const desconocidos = pedidos.filter(
          (p) => !(CLOSE_CHECK_CODES as readonly string[]).includes(p)
        );
        if (desconocidos.length > 0) {
          // Un código desconocido es error de USO, nunca un filtro vacío que
          // sale 0: la lección de los filtros de ledger-checks, aplicada aquí.
          throw usageError({ key: 'closing.check.unknown_codes', params: {
            count: desconocidos.length, codes: desconocidos.join(', '), available: CLOSE_CHECK_CODES.join(', ') } });
        }
      }

      const ctx = await entityOf(opts);
      const periodo = await periodoOMasViejo(ctx, opts.period);
      const readiness = await getCloseReadiness(ctx, periodo, getLanguage());
      const seleccion = pedidos
        ? readiness.checklist.filter((c) => pedidos.includes(c.codigo))
        : readiness.checklist;
      // MNE-001-995: a box asked by name that these books do not have.
      const foreign = keepsMexicanBooks(ctx.country, ctx.accountingStandard)
        ? []
        : (pedidos ?? []).filter((p) => MEXICAN_CLOSE_CHECKS.has(p));

      if (!legible(opts)) {
        // Las casillas SON las filas: un csv de verificaciones con su código,
        // peso y detalle, `--fields` incluido. El documento completo — con
        // los bloqueos de IA y el veredicto — es `closing preview --json`.
        render(seleccion as unknown as Row[], { ...opts, idField: 'codigo' });
      } else {
        const c = deps.palette;
        const out = process.stdout;
        out.write(`\n${cabeceraDePeriodo(readiness, c)}\n\n`);
        if (seleccion.length > 0 || foreign.length === 0) {
          for (const linea of renderCasillas(seleccion, c)) out.write(`${linea}\n`);
          out.write('\n');
        }
      }
      // On stderr in every format, like the notes below: the rows stay rows.
      if (foreign.length > 0) process.stderr.write(deps.palette.dim(`${t('accounting.close.not_of_these_books', { checks: foreign.join(', ') })}\n`));

      // Los bloqueos de la capa IA no son casillas pero SÍ pesan en el
      // veredicto completo (abajo): se dicen por stderr —también en formato
      // máquina, como toda nota— o un exit 4 con todas las casillas en ✔
      // sería un misterio para el guion que lo lee.
      if (!pedidos) {
        const err = process.stderr;
        const { pendingDrafts, pendingQuestions, pendingExternalOps } = readiness.ai;
        const note = (key: 'ai_drafts' | 'ai_questions' | 'ai_outbox', count: number, command: string) =>
          `  · ${t(`closing.check.${key}`, { count, command })}\n`;
        if (pendingDrafts > 0) err.write(deps.palette.red(note('ai_drafts', pendingDrafts, 'mnemosine review')));
        if (pendingQuestions > 0) err.write(deps.palette.dim(note('ai_questions', pendingQuestions, 'mnemosine question answer')));
        if (pendingExternalOps > 0) err.write(deps.palette.dim(note('ai_outbox', pendingExternalOps, 'mnemosine outbox')));
      }

      // Filtrado, el veredicto es SÓLO de lo pedido (para eso se pide);
      // completo, cuentan también los bloqueos de IA y los avisos del motor.
      const conteo = pedidos
        ? conteoParaSalida(seleccion)
        : { blocking: readiness.blockingIssues.length, warning: readiness.warnings.length };
      return checkExitCode(conteo, { strict: opts.strict });
    })
  );

  // ---- closing explain ---------------------------------------------
  const explainCmd = closing.command('explain').alias('explicar');
  const explain = describeCommand(
    argumentByKey(explainCmd, '<code>', 'help.closing.explain.argument.code', {
      params: { codes: CLOSE_CHECK_CODES.join(', ') },
    }),
    'help.closing.explain.description'
  );
  withOutput(withContext(explain));
  // `--limit` suelta y no con `withSelection()`: el grupo entero arrastra
  // `--offset`, `--status` y `--all`, y una explicación no pagina ni filtra
  // por estado — acota cuántos renglones enseña. El diccionario gobierna la
  // grafía y la forma corta (`-n`), no el grupo (el precedente de
  // `ap reconcile --as-of`).
  optionByKey(explain, '-n, --limit <n>', 'help.closing.explain.option.limit', {
    parser: (v: string) => Number(v),
  });
  optionByKey(explain, '--period <expr>', 'help.closing.explain.option.period');
  declareRisk(explain, { risk: 'lectura', agent: true });
  explain.addHelpText('after', EJEMPLOS.explain);
  explain.action(
    (
      code: string,
      opts: CommonOpts & { limit?: number; period?: string }
    ) =>
      run(async () => {
        const ctx = await entityOf(opts);
        const periodo = await periodoOMasViejo(ctx, opts.period);
        const explicacion = await explainCloseCheck(ctx.entityId, periodo.id, code, {
          limit: opts.limit,
          language: getLanguage(),
        });

        const rows = explicacion.renglones.map(paintKeyedRow);
        const remedy = explicacion.remedy_key ? t(explicacion.remedy_key) : explicacion.remedio;
        if (!legible(opts)) {
          // Los renglones SON las filas — un csv de ofensores con `-o` es el
          // anexo que pide un auditor. El total real viaja en el sobre
          // (`total`), así el recorte de `--limit` nunca pasa en silencio. The
          // remedy travels IN each row (#99): as a stderr note only, the csv
          // annex and the json a script reads lost it.
          render(
            rows.map((r) => ({ ...r, fix_with: remedy })),
            { ...opts, total: explicacion.total }
          );
          if (explicacion.not_applicable_key) {
            process.stderr.write(deps.palette.dim(`${t(explicacion.not_applicable_key, { checks: code })}\n`));
          }
          if (explicacion.total > 0) {
            process.stderr.write(deps.palette.dim(`${t('closing.explain.fix_with')} ${remedy}\n`));
          }
          return ExitCode.OK;
        }

        const c = deps.palette;
        const out = process.stdout;
        out.write(
          `\n${c.bold(explicacion.item)}  ${c.dim(`(${explicacion.codigo} · ${periodo.period_name})`)}\n`
        );
        if (explicacion.not_applicable_key) {
          out.write(c.dim(`  ${t(explicacion.not_applicable_key, { checks: code })}`) + '\n\n');
          return ExitCode.OK;
        }
        if (explicacion.total === 0) {
          out.write(c.dim(`  ${t('closing.explain.clean')}`) + '\n\n');
          return ExitCode.OK;
        }
        out.write('\n');
        // A person reads the text: the key and its params stay in the machine formats.
        render(rows.map(({ detail_key: _key, detail_params: _params, ...r }) => r), {
          format: 'table',
          total: explicacion.total,
        });
        out.write(`\n  ${c.dim(t('closing.explain.fix_with'))} ${remedy}\n\n`);
        // Explicar es una LENTE, no un veredicto: el código de salida del
        // hallazgo lo da `closing check`; esta hoja sale 0 si pudo mirar.
        return ExitCode.OK;
      })
  );
  // ---- closing run -------------------------------------------------
  //
  // A6 · EL CONDUCTOR. Everything it does, some other command could already do
  // by hand and in the right order; what it adds is that nobody has to
  // remember the order, and that what it did is written down.
  const runLeaf = describeCommand(
    argumentByKey(closing.command('run').alias('ejecutar'), '[period]', 'help.closing.run.argument.period'),
    'help.closing.run.description'
  );
  withContext(runLeaf);
  withOutput(runLeaf);
  optionByKey(runLeaf, '--stop-at <step>', 'help.closing.run.option.stop_at', {
    params: { steps: CLOSING_STEPS.join(', ') },
  });
  optionByKey(runLeaf, '--resume', 'help.closing.run.option.resume');
  // IRREVERSIBLE, and it does not pretend otherwise: five of its eight steps
  // post to the ledger of migration 041, where nothing is edited or deleted,
  // and the last one seals the period.
  // The agent is refused: it proposes, a human conducts.
  //
  // LA LLAVE ES INNECESARIA, y se declara para que la ayuda lo diga en vez de
  // prometer una deduplicación que otro mecanismo ya da: cada motor se niega a
  // postear dos veces el mismo mes por su cuenta (la depreciación pregunta al
  // mayor, la amortización al calendario, el devengo a la cédula), el cierre
  // suave mira el estado del periodo antes de tocarlo, y un candado consultivo
  // impide que dos conductores corran el mismo periodo a la vez. Una llave
  // encima habría sido una cuarta guarda que además ROMPE la continuación:
  // devolvería el resultado grabado en vez de volver a correr los pasos.
  declareRisk(runLeaf, {
    risk: 'irreversible',
    agent: false,
    writes:
      'journal_entries + journal_entry_lines (through the accrual, amortization, deferred-revenue, depreciation and FX revaluation ' +
      'engines), fx_revaluation_runs, closing_runs, closing_run_steps, fiscal_periods.status on the soft ' +
      'and the hard close, and with the hard close the carry-forward, the closing entries of the year\'s last period and fiscal_years.status',
    llave: { innecesaria: t('closing.run.key_unneeded') },
  });
  runLeaf.addHelpText('after', EJEMPLOS.run);
  runLeaf.action(
    (
      periodArg: string | undefined,
      opts: CommonOpts & {
        stopAt?: string;
        resume?: boolean;
        dryRun?: boolean;
        yes?: boolean;
      }
    ) =>
      run(async () => {
        const { dryRun } = gateMutation(runLeaf, opts as unknown as Record<string, unknown>);

        if (opts.stopAt !== undefined && !isClosingStep(opts.stopAt)) {
          // Un paso desconocido es error de USO y no un filtro vacío que sale
          // 0: la misma lección que `closing check --check`.
          throw usageError({ key: 'closing.run.step_unknown', params: { step: opts.stopAt, steps: CLOSING_STEPS.join(', ') } });
        }
        const stopAt = opts.stopAt;

        bootstrapTenant(opts.tenant);
        // LA MISMA ENTIDAD EN EL ENSAYO QUE EN LA CORRIDA. Un ensayo resuelto
        // por otro camino —sin la entidad fijada, sin MNEMOSINE_ENTITY—
        // previsualizaría una sociedad y la corrida actuaría sobre otra.
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
        const period = await periodToConduct(ctx, periodArg);

        // UNA CORRIDA ABIERTA NO SE CONTINÚA EN SILENCIO.
        //
        // Esta comprobación es la CORTESÍA: llega antes de la pregunta, para no
        // hacer confirmar a nadie algo que se le va a negar. La regla vive en
        // el conductor, bajo el candado (`openRun`), donde ningún llamador
        // puede saltársela. Es un estado de los libros y no un error de las
        // banderas: sale 5, no 2.
        const existingRun = await openRunOf(ctx.entityId, period.id);
        // A run somebody is still conducting is not "open for --resume": the
        // conductor would refuse it, so neither the refusal nor the dry run's
        // advice may send the operator there.
        const liveRun = await liveRunOf(ctx.entityId, period.id);
        if (!dryRun) {
          if (liveRun) throw blockedByState(describeLiveRun(liveRun));
          if (existingRun && opts.resume !== true) {
            throw blockedByState({ key: 'closing.run.open_run', params: { run: describeOpenRun(existingRun) } });
          }
          if (!existingRun && opts.resume === true) {
            throw blockedByState({ key: 'closing.run.nothing_to_resume' });
          }
        }

        if (!dryRun && opts.yes !== true) {
          const si = await ask(t('closing.run.confirm', { period: period.period_name }));
          if (!si) throw abortedByUser({ key: stdin.isTTY ? 'closing.run.aborted' : 'closing.run.aborted_no_tty' });
        }

        const outcome = await conductClose(ctx, period, {
          userId: (await resolveReviewer(ctx.tenantId, opts.user)).userId,
          stopAt,
          dryRun,
          resume: opts.resume === true,
        });

        if (!legible(opts)) {
          // UN documento y no dos tablas: con --json, dos `render` seguidos
          // escriben dos sobres pegados y `JSON.parse` revienta. La causa de un
          // paso fallido no viaja: es un objeto de error, y su mensaje ya está
          // en `detail`.
          render([{ ...outcome, steps: outcome.steps.map(({ cause: _cause, ...s }) => s) }], {
            ...opts,
            idField: 'periodId',
          });
        } else {
          const c = deps.palette;
          const out = process.stdout;
          out.write(`\n${c.bold(period.period_name)}  ${c.dim(outcome.status)}\n\n`);
          for (const line of renderSteps(outcome, c)) out.write(`${line}\n`);
          out.write(`\n  ${runClosingLine(outcome, stopAt, existingRun !== null, liveRun !== null)}\n\n`);
        }

        return runExitCode(outcome);
      })
  );

  // ---- closing fx revalue (MNE-001-083, #305) ------------------------
  registerClosingFx(closing, deps, run, ask);
  registerClosingAttestation(closing, deps, run);

  // ---- closing pack ------------------------------------------------
  // `paquete` y no `expediente`: el catálogo publicó `cierre-proceso paquete
  // generar` antes de que esto existiera, y un alias que no case con la fila
  // publicada obliga a mantener dos nombres del mismo acto. La prosa sigue
  // diciendo «expediente», que es la palabra de la tarjeta de A6.
  const packCmd = closing.command('pack').alias('paquete');
  const packGroup = describeCommand(packCmd, 'help.closing.pack.description');

  // ---- closing pack generate ---------------------------------------
  const generateCmd = packGroup.command('generate').alias('generar');
  const generateLeaf = describeCommand(
    argumentByKey(generateCmd, '[period]', 'help.closing.pack.generate.argument.period'),
    'help.closing.pack.generate.description'
  );
  withContext(generateLeaf);
  withOutput(generateLeaf);
  declareRisk(generateLeaf, {
    risk: 'escritura',
    agent: false,
    writes: 'closing_packs (append-only: a correction is a NEW dossier, never a rewrite)',
  });
  // `-o` AQUÍ NOMBRA EL EXPEDIENTE, NO LA TABLA, igual que en las dos
  // `e-accounting ... generate` con su XML. La descripción que inyecta
  // `withOutput` dice lo contrario, y una ayuda que promete algo distinto de lo
  // que el código hace es la clase de mentira que este repositorio ya cazó en
  // `ap reconcile`: se corrige la DESCRIPCIÓN de esta hoja, y la grafía y la
  // forma corta las sigue gobernando el diccionario.
  const dossierOutputOption = generateLeaf.options.find((o) => o.long === '--output');
  if (dossierOutputOption) {
    describeOption(dossierOutputOption, 'help.closing.pack.generate.option.output');
  }
  generateLeaf.addHelpText('after', EJEMPLOS.packGenerate);
  generateLeaf.action((periodArg: string | undefined, opts: CommonOpts) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const period = await periodToSeal(ctx, periodArg);
      const latestRun = await latestRunOf(ctx.entityId, period.id);

      const pack = await buildClosingPack(ctx.entityId, period.id, {
        runId: latestRun?.id ?? null,
        userId: (await resolveReviewer(ctx.tenantId, opts.user)).userId,
      });

      // EL ARCHIVO ANTES QUE EL REGISTRO, Y EL DESTINO AL FINAL. `closing_packs`
      // es de sólo agregar: una fila escrita antes de un `-o` que falla
      // (carpeta sin permiso, disco lleno) quedaría para siempre como un
      // expediente EMITIDO que nadie recibió. Así que el expediente se escribe
      // primero a un temporal; si el registro falla, se borra el TEMPORAL —y
      // no el destino, que puede ser un expediente anterior con ese nombre—;
      // y sólo cuando el registro lo aceptó el temporal pasa a ser el destino.
      const destination = typeof opts.output === 'string' && opts.output !== '' ? opts.output : null;
      const draft = destination ? writeDossierDraft(destination, pack) : null;
      let id: string;
      try {
        id = await storeClosingPack(ctx.entityId, period.id, pack);
      } catch (err) {
        if (draft) rmSync(draft, { force: true });
        throw err;
      }
      if (draft && destination) renameSync(draft, path.resolve(destination));

      const receipt = {
        pack: id,
        period: period.period_name,
        as_of: pack.sealed.as_of,
        seal: pack.seal,
        accounts: pack.sealed.figures.trial_balance.length,
        debit: pack.sealed.figures.totals.debit,
        credit: pack.sealed.figures.totals.credit,
        balanced: pack.sealed.figures.totals.balanced,
        run: pack.envelope.run_id,
        file: destination,
      };

      // El recibo se lee en pantalla aunque haya `-o`: ese destino lo ocupa el
      // expediente, así que `legible` no puede mirarlo aquí (e-accounting toma
      // la misma excepción por la misma razón).
      const receiptIsReadable =
        !opts.json && (opts.format ?? 'table') === 'table' && !opts.quiet && opts.fields === undefined;
      if (receiptIsReadable) {
        render([receipt], { format: 'table', idField: 'pack' });
        process.stderr.write(
          deps.palette.dim(`${t('closing.pack.verify_with', { command: `mnemosine closing pack verify ${receipt.file ?? '<file>'}` })}\n`)
        );
      } else {
        // El destino ya lo ocupa el expediente: el recibo sale por stdout sin
        // `output`, como el recibo del XML del Anexo 24. Y lleva el expediente
        // ENTERO dentro, para que una máquina que no usó `-o` no se quede sin
        // el documento que acaba de sellar.
        const { output: _destination, ...withoutDestination } = opts;
        render([{ ...receipt, document: pack }], { ...withoutDestination, idField: 'pack' });
      }
      return ExitCode.OK;
    })
  );

  // ---- closing pack verify -----------------------------------------
  // `comprobar`, no `verificar`: el diccionario del núcleo asigna
  // «verificar» a `check` y «comprobar» a `verify`, y dos hojas hermanas que
  // se llamaran igual en castellano —`closing check` es «verificar»— serían
  // dos nombres para dos actos distintos.
  const verifyCmd = packGroup.command('verify').alias('comprobar');
  const verifyLeaf = describeCommand(
    argumentByKey(verifyCmd, '<file>', 'help.closing.pack.verify.argument.file'),
    'help.closing.pack.verify.description'
  );
  withContext(verifyLeaf);
  withOutput(verifyLeaf);
  withStrict(verifyLeaf);
  declareRisk(verifyLeaf, { risk: 'lectura', agent: true });
  verifyLeaf.addHelpText('after', EJEMPLOS.packVerify);
  verifyLeaf.action((file: string, opts: CommonOpts) =>
    run(async () => {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        throw notFound({ key: 'closing.pack.verify.cannot_read', params: { file } });
      }
      // UN ARCHIVO QUE NO ES UN EXPEDIENTE ES ERROR DE USO, no un fallo
      // genérico: quien lo teclea se equivocó de ruta, y el 1 —«último
      // recurso» del contrato §4— no le dice eso. El motor lanza un Error
      // pelado a propósito: los códigos de salida son del CLI, no suyos.
      let pack: ClosingPack;
      try {
        pack = parseClosingPack(text);
      } catch (err) {
        throw usageError(err instanceof Error ? err.message : String(err));
      }

      bootstrapTenant(opts.tenant);
      // LA ENTIDAD LA DICE EL EXPEDIENTE, y se comprueba contra la que el
      // operador tiene delante —resuelta como la resuelve toda hoja: bandera,
      // variable, entidad fijada—. Verificar el expediente de una sociedad
      // mientras se cree estar mirando el de su hermana es exactamente el modo
      // en que una verificación en verde no prueba nada.
      const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home });
      // Sin distinguir mayúsculas: Postgres compara UUID así, y la guarda del
      // archivo los admite en cualquier grafía.
      if (ctx.entityId.toLowerCase() !== pack.sealed.entity.id.toLowerCase()) {
        throw usageError({ key: 'closing.pack.verify.wrong_entity', params: { dossier: pack.sealed.entity.name, active: ctx.entityName } });
      }

      const verdict = await verifyClosingPack(pack);
      const findings = verdictFindings(verdict);

      // El formato se normaliza COMO LO NORMALIZA LA CAPA DE SALIDA
      // (`resolveFormat`): comparar el texto crudo dejaba `--format CSV` en la
      // rama del veredicto, que la capa de salida sí escribía como CSV —con
      // las diferencias apretadas en una celda—.
      const tabular = ['csv', 'tsv', 'md'].includes(resolveFormat(opts));
      if (tabular) {
        // EL ANEXO QUE PIDE UN AUDITOR ES UNA FILA POR CAMPO, no un veredicto
        // con las diferencias apretadas en una celda JSON: en csv, tsv y md las
        // FILAS son las diferencias. El veredicto entero es de --json.
        render(verdictRows(verdict) as unknown as Row[], { ...opts, idField: 'path', labelled: { expected: annexLabel, actual: annexLabel } });
      } else if (!legible(opts)) {
        render([verdict as unknown as Row], { ...opts, idField: 'expectedSeal' });
      } else {
        const c = deps.palette;
        const out = process.stdout;
        const mark = (ok: boolean) => (ok ? MARK.done : MARK.missing);
        out.write(
          `\n${c.bold(pack.sealed.period.name)}  ${c.dim(t('closing.pack.verify.as_of', { entity: pack.sealed.entity.name, date: pack.sealed.as_of }))}\n\n`
        );
        out.write(`  ${mark(verdict.sealIntact)} ${t('closing.pack.verify.seal')}\n`);
        out.write(
          `  ${mark(verdict.issued)} ${t('closing.pack.verify.issued')}` +
            `${verdict.issuedAt ? c.dim(` (${verdict.issuedAt})`) : ''}\n`
        );
        out.write(`  ${mark(verdict.figuresReproduce)} ${t('closing.pack.verify.figures')}\n`);
        const warnings: string[] = [];
        if (!verdict.identityUnchanged) warnings.push(t('closing.pack.verify.identity_changed'));
        if (verdict.issued && !verdict.envelopeMatches) warnings.push(t('closing.pack.verify.envelope_differs'));
        for (const a of warnings) out.write(`\n  ${c.dim(t('closing.pack.verify.warning'))} ${a}`);
        if (warnings.length > 0) out.write('\n');
        if (verdict.differences.length > 0) {
          out.write('\n');
          render(verdict.differences as unknown as Row[], { format: 'table', idField: 'path' });
        }
        out.write('\n');
      }

      return checkExitCode(findings, { strict: opts.strict });
    })
  );
}
