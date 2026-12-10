import fs from 'node:fs';
import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { t } from '../i18n/index.js';
import { importLegalParameters, listLegalParameters } from '../services/jurisdiction/legal-parameter-book.js';
import type { JurisdictionCode } from '../services/jurisdiction/jurisdiction.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import type { Palette } from './palette.js';
import {
  argumentByKey,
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
// mnemosine legal-parameter list, import (the Spanish aliases are in the registration)
// MNE-001-328 (#123, J0.4c; docs/jurisdicciones.md §3.4)
//
// The law's figures with their date of entry and their official source. `list`
// reads the timeline of `legal_parameters` (080) with the end of each validity;
// `import` loads a JSON file of rows with ONE official source for all of them,
// and refuses an overlap with what is loaded (legal-parameter-book.ts) before
// writing anything. The table is global reference data: no entity bounds it,
// the tenant only says who loads.
//
// Every flag and the file are refused in words before any query (exit 2).
// ============================================================

export interface LegalParameterDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string; limit?: number;
  jurisdiction?: string; key?: string; asOf?: string; source?: string; dryRun?: boolean;
}

const JURISDICTIONS: readonly JurisdictionCode[] = ['MX', 'US'];
/** The columns of the table; `--json` and `--fields` also have `source_note`. */
const TABLE_FIELDS = 'jurisdiction,key,value,unit,effective_from,effective_until,source_url';

/**
 * The output flags alone. `opts` is never spread into `render`: its
 * `--jurisdiction` is a filter, and `render` reads a `jurisdiction` of its own
 * (the entity's, for number format).
 */
const outputOf = (o: Opts) => ({ format: o.format, json: o.json, fields: o.fields, quiet: o.quiet, output: o.output });

/** `--source`, trimmed, or the keyed refusal: a row of the law does not enter without its official source. */
export function requireSource(source: string | undefined): string {
  const text = source?.trim();
  if (!text) throw usageError({ key: 'legal_parameter.import.source_required' });
  return text;
}

/** The parsed JSON of the import file, or the keyed refusal (exit 2). Its rows are judged by the service. */
export function readImportFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw usageError({ key: 'legal_parameter.import.file_unreadable', params: { file } });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw usageError({ key: 'legal_parameter.import.file_not_json', params: { file } });
  }
}

const listFooter = (): string => `\n${t('help.legal_parameter.list.footer')}\n`;
const importFooter = (): string => `\n${t('help.legal_parameter.import.footer')}\n`;

export function registerLegalParameterCommand(program: Command, deps: LegalParameterDeps): void {
  const family = describeCommand(program.command('legal-parameter').alias('parametro-legal'), 'help.legal_parameter.description');

  // ---- legal-parameter list ----
  const list = describeCommand(family.command('list').alias('listar'), 'help.legal_parameter.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '--jurisdiction <MX|US>', 'help.legal_parameter.list.option.jurisdiction');
  optionByKey(list, '--key <key>', 'help.legal_parameter.list.option.key');
  optionByKey(list, '--as-of <date>', 'help.legal_parameter.list.option.as_of');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', listFooter);
  list.action(async (opts: Opts) => {
    try {
      const wanted = opts.jurisdiction?.trim().toUpperCase();
      const jurisdiction = JURISDICTIONS.find((j) => j === wanted);
      if (opts.jurisdiction !== undefined && !jurisdiction) {
        throw usageError({ key: 'legal_parameter.list.jurisdiction_invalid', params: { value: opts.jurisdiction } });
      }
      if (opts.asOf !== undefined && !isRealCalendarDate(opts.asOf)) {
        throw usageError({ key: 'legal_parameter.list.as_of_invalid', params: { value: opts.asOf } });
      }
      bootstrapTenant(opts.tenant);
      const rows = await listLegalParameters({ jurisdiction, key: opts.key?.trim() || undefined, asOf: opts.asOf });
      const shown = opts.limit === undefined ? rows : rows.slice(0, opts.limit);
      render(
        shown.map((r) => ({
          jurisdiction: r.jurisdiction, key: r.key, value: r.value, unit: r.unit,
          effective_from: r.effectiveFrom, effective_until: r.effectiveUntil,
          source_url: r.sourceUrl, source_note: r.sourceNote,
        })),
        {
          ...outputOf(opts), total: rows.length, idField: 'key',
          fields: opts.fields ?? (legible(outputOf(opts)) && shown.length ? TABLE_FIELDS : undefined),
        }
      );
      if (legible(outputOf(opts)) && rows.length === 0) {
        process.stderr.write(deps.palette.dim(`  ${t('legal_parameter.list.empty')}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });

  // ---- legal-parameter import ----
  const imp = describeCommand(family.command('import').alias('importar'), 'help.legal_parameter.import.description');
  argumentByKey(imp, '<file>', 'help.legal_parameter.import.argument.file');
  withOutput(withContext(imp));
  optionByKey(imp, '--source <url>', 'help.legal_parameter.import.option.source');
  optionByKey(imp, '--dry-run', 'cli.flag.dry_run');
  // Not open to the agent: the law is loaded by a person, from its source.
  declareRisk(imp, { risk: 'escritura', agent: false, writes: 'legal_parameters (one row per new validity; a loaded row is never changed)' });
  imp.addHelpText('after', importFooter);
  imp.action(async (file: string, opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const source = requireSource(opts.source);
      const raw = readImportFile(file);
      bootstrapTenant(opts.tenant);
      let createdBy: string | null = null;
      if (!dryRun) {
        // The table is global: the entity does not bound the rows, the tenant
        // says who loads them (created_by), as `fx rate set` does.
        const { ctx } = await resolveActiveEntity(
          { entity: opts.entity },
          { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
        );
        createdBy = (await resolveReviewer(ctx.tenantId, opts.user)).userId;
      }
      const result = await importLegalParameters(raw, { sourceUrl: source, createdBy, dryRun });
      const line = (status: string) => (r: (typeof result.inserted)[number]) => ({
        jurisdiction: r.jurisdiction, key: r.key, effective_from: r.effectiveFrom, value: r.value, unit: r.unit, status,
      });
      render(
        [...result.inserted.map(line(dryRun ? 'would_insert' : 'inserted')), ...result.alreadyLoaded.map(line('already_loaded'))],
        { ...outputOf(opts), idField: 'key' }
      );
      if (legible(outputOf(opts))) {
        const params = { inserted: result.inserted.length, loaded: result.alreadyLoaded.length, source: result.sourceUrl };
        process.stderr.write(deps.palette.dim(`  ${t(dryRun ? 'legal_parameter.import.dry_run' : 'legal_parameter.import.done', params)}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
