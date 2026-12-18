import fs from 'node:fs';
import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import type { CheckResult } from '../ai/doctor-service.js';
import { t } from '../i18n/index.js';
import {
  FUENTES_INPC,
  importarSerie,
  listarSerie,
  verificarSerie,
  type FuenteInpc,
} from '../services/fiscal/inpc/inpc-service.js';
import { parsearSerieInpc } from '../services/fiscal/inpc/parseo.js';
import {
  PRIMER_ANIO_DE_LA_SERIE,
  ULTIMO_ANIO_ACEPTADO,
  formatearPeriodo,
  type Periodo,
} from '../services/fiscal/inpc/periodo.js';
import type { Palette } from './palette.js';
import {
  checkExitCode,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  optionByKey,
  render,
  resolveActiveEntity,
  usageError,
  withContext,
  withLimit,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine inpc import, list, check (the Spanish aliases are in the registration)
// MNE-001-306 (#308; catalog §assets-inventory, «inpc»)
//
// The only door of the INPC series into table 065. The provisional ISR of an
// entity with pending losses reads it to update them to the month of LISR
// art. 57, and refuses with ISR-WP-LOSSES-NOT-UPDATED when the month is not
// loaded (src/services/fiscal/provisional-income-tax.ts).
//
//  · import reads a CSV the user supplies (never fetched: the INEGI and Banxico
//    hosts are not ours to call), validated line by line by `parsearSerieInpc`
//    with its base stated, in a column or by --base. The source (dof, inegi,
//    manual) is required: there is no default. The load is idempotent by month
//    and base, and a month already loaded with another value is refused whole
//    (`importarSerie`).
//  · list shows the series loaded, with its base and source.
//  · check finds the months missing up to --until: a fail is exit 4.
//
// The table is global (065): no entity bounds the rows. The entity and user
// flags say who loads, as in `legal-parameter import`.
// ============================================================

export interface InpcDeps {
  palette: Pick<Palette, 'dim' | 'bold' | 'red' | 'green' | 'yellow'>;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string; limit?: number;
  file?: string; source?: string; base?: string; since?: string; until?: string;
  check?: string | boolean; strict?: boolean; dryRun?: boolean;
}

/** The stable ids of the findings of `inpc check`, in the order it reports them. */
export const INPC_CHECK_NAMES = ['inpc-series-loaded', 'inpc-months-missing', 'inpc-base-ambiguity'] as const;

const outputOf = (o: Opts) => ({ format: o.format, json: o.json, fields: o.fields, quiet: o.quiet, output: o.output });

/** `--source`, one of dof, inegi or manual, or the keyed refusal: the series does not enter without it. */
export function requireInpcSource(source: string | undefined): FuenteInpc {
  const text = source?.trim().toLowerCase();
  if (!text) throw usageError({ key: 'inpc.import.source_required', params: { sources: FUENTES_INPC.join(', ') } });
  const found = FUENTES_INPC.find((s) => s === text);
  if (!found) {
    throw usageError({ key: 'inpc.import.source_invalid', params: { value: source ?? '', sources: FUENTES_INPC.join(', ') } });
  }
  return found;
}

/** The text of the import file, or the keyed refusal (exit 2). Its lines are judged by the parser. */
export function readInpcFile(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw usageError({ key: 'inpc.import.file_unreadable', params: { file } });
  }
}

const MONTH = /^(\d{4})-(\d{2})$/;

/** A `--since`/`--until` month, YYYY-MM within the series, or the keyed refusal (exit 2). */
export function monthFlag(flag: string, value: string | undefined): Periodo | undefined {
  if (value === undefined) return undefined;
  const m = MONTH.exec(value.trim());
  const year = m ? Number(m[1]) : NaN;
  const month = m ? Number(m[2]) : NaN;
  if (!m || month < 1 || month > 12 || year < PRIMER_ANIO_DE_LA_SERIE || year > ULTIMO_ANIO_ACEPTADO) {
    throw usageError({ key: 'inpc.month_invalid', params: { flag, value, first: PRIMER_ANIO_DE_LA_SERIE } });
  }
  return { anio: year, mes: month };
}

/** `--check` as a selection: undefined for all, or the named ids, each one known. */
function selectedChecks(check: string | boolean | undefined): readonly string[] | undefined {
  if (typeof check !== 'string') return undefined;
  const names = check.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(INPC_CHECK_NAMES as readonly string[]).includes(n));
  if (unknown.length > 0) {
    throw usageError({ key: 'inpc.check.unknown', params: { names: unknown.join(', '), known: INPC_CHECK_NAMES.join(', ') } });
  }
  return names;
}

export function registerInpcCommand(program: Command, deps: InpcDeps): void {
  const family = describeCommand(program.command('inpc'), 'help.inpc.description');
  const run = async (fn: () => Promise<number>): Promise<void> => {
    try {
      await deps.shutdown(await fn());
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  // ---- inpc import ----
  const imp = describeCommand(family.command('import').alias('importar'), 'help.inpc.import.description');
  withOutput(withContext(imp));
  optionByKey(imp, '--file <path>', 'help.inpc.import.option.file');
  optionByKey(imp, '--source <dof|inegi|manual>', 'help.inpc.import.option.source');
  optionByKey(imp, '--base <base>', 'help.inpc.import.option.base');
  optionByKey(imp, '--dry-run', 'cli.flag.dry_run');
  // Not open to the agent: the series is global, shared by every tenant, and
  // a wrong month would move every factor that crosses it.
  declareRisk(imp, {
    risk: 'escritura', agent: false, remote: 'server', fileInputs: ['file'], fileOutputs: ['output'],
    writes: 'inpc_serie (one row per new month and base; a loaded row is never changed)',
  });
  imp.addHelpText('after', () => `\n${t('help.inpc.import.footer')}\n`);
  imp.action((opts: Opts, cmd: Command) =>
    run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      if (!opts.file?.trim()) throw usageError({ key: 'inpc.import.file_required' });
      const source = requireInpcSource(opts.source);
      const rows = parsearSerieInpc(readInpcFile(opts.file), { base: opts.base });
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const loadedBy = (await resolveReviewer(ctx.tenantId, opts.user)).userId;
      const r = await importarSerie({ filas: rows, fuente: source, capturadoPor: loadedBy, dryRun });
      render(
        [{
          first: r.primero, last: r.ultimo, bases: r.bases.join(', '), source,
          offered: r.ofrecidas, inserted: r.insertadas, already_loaded: r.yaEstaban, dry_run: r.dryRun,
        }],
        { ...outputOf(opts), idField: 'first' }
      );
      if (legible(outputOf(opts))) {
        const params = { inserted: r.insertadas, loaded: r.yaEstaban, first: r.primero ?? '', last: r.ultimo ?? '' };
        process.stderr.write(deps.palette.dim(`  ${t(dryRun ? 'inpc.import.dry_run' : 'inpc.import.done', params)}\n`));
      }
      return 0;
    })
  );

  // ---- inpc list ----
  const list = describeCommand(family.command('list').alias('listar'), 'help.inpc.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '--since <yyyy-mm>', 'help.inpc.list.option.since');
  optionByKey(list, '--until <yyyy-mm>', 'help.inpc.list.option.until');
  optionByKey(list, '--base <base>', 'help.inpc.list.option.base');
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.inpc.list.footer')}\n`);
  list.action((opts: Opts) =>
    run(async () => {
      const since = monthFlag('--since', opts.since);
      const until = monthFlag('--until', opts.until);
      bootstrapTenant(opts.tenant);
      const rows = await listarSerie({ desde: since, hasta: until, base: opts.base });
      const shown = opts.limit === undefined ? rows : rows.slice(0, opts.limit);
      render(
        shown.map((r) => ({
          period: formatearPeriodo({ anio: r.anio, mes: r.mes }), value: r.valor, base: r.base,
          source: r.fuente, published_on: r.publicado_el, loaded_at: r.capturado_el,
        })),
        { ...outputOf(opts), total: rows.length, idField: 'period' }
      );
      if (legible(outputOf(opts)) && rows.length === 0) {
        process.stderr.write(deps.palette.dim(`  ${t('inpc.list.empty')}\n`));
      }
      return 0;
    })
  );

  // ---- inpc check ----
  const check = describeCommand(family.command('check').alias('verificar'), 'help.inpc.check.description');
  withOutput(withContext(check));
  optionByKey(check, '--until <yyyy-mm>', 'help.inpc.check.option.until');
  optionByKey(check, '--since <yyyy-mm>', 'help.inpc.check.option.since');
  optionByKey(check, '--base <base>', 'help.inpc.check.option.base');
  optionByKey(check, '--check [names]', 'help.inpc.check.option.check');
  optionByKey(check, '--strict', 'cli.flag.strict');
  declareRisk(check, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  check.addHelpText('after', () => `\n${t('help.inpc.check.footer')}\n`);
  check.action((opts: Opts) =>
    run(async () => {
      // `--check` with no value: the names, without touching the database.
      if (opts.check === true) {
        render(INPC_CHECK_NAMES.map((name) => ({ check: name })), { ...outputOf(opts), idField: 'check', total: INPC_CHECK_NAMES.length });
        return 0;
      }
      const selection = selectedChecks(opts.check);
      if (opts.until === undefined) throw usageError({ key: 'inpc.check.until_required' });
      const until = monthFlag('--until', opts.until) as Periodo;
      const since = monthFlag('--since', opts.since);
      bootstrapTenant(opts.tenant);
      const { checks } = await verificarSerie({ hasta: until, desde: since, base: opts.base });
      const shown: CheckResult[] = selection ? checks.filter((c) => selection.includes(c.id)) : checks;
      const blocking = shown.filter((c) => c.level === 'fail').length;
      const warning = shown.filter((c) => c.level === 'warn').length;

      if (legible(outputOf(opts))) {
        const p = deps.palette;
        const out = process.stdout;
        out.write(`\n${p.bold(t('inpc.check.title', { until: formatearPeriodo(until) }))}\n\n`);
        for (const c of shown) {
          const mark = c.level === 'ok' ? p.green('✔') : c.level === 'warn' ? p.yellow('▲') : p.red('✘');
          out.write(`  ${mark} ${c.id.padEnd(22)} ${c.detail}\n`);
          if (c.fix && c.level !== 'ok') out.write(`      ${p.dim(`→ ${c.fix}`)}\n`);
        }
        out.write(`\n${t('inpc.check.summary', { blocking, warning })}\n`);
      } else {
        render(
          shown.map((c) => ({ check: c.id, name: c.name, level: c.level, detail: c.detail, fix: c.fix ?? null })),
          { ...outputOf(opts), idField: 'check', total: shown.length }
        );
      }
      return checkExitCode({ blocking, warning }, { strict: opts.strict === true });
    })
  );
}
