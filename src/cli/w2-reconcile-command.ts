import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { t } from '../i18n/index.js';
import { reconcileW3, type W3Reconciliation } from '../services/payroll/usa/forms/w3-generator.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  emit,
  ExitCode,
  exitCodeFor,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine w2 reconcile — MNE-001-982 (#1084), part 2 of 2
//
// The W-3 of a year, the total of its live W-2s, against the four Forms 941
// stored for that year, line by line with each difference (reconcileW3 in
// w3-generator.ts, after the General Instructions for Forms W-2 and W-3
// (2026)). The W-3 is refused by key, naming the worker, while a paid worker
// has no W-2. Exit 4 when a line does not agree or a quarter's 941 is missing:
// a check that found something (kernel/exit.ts). Reads only; the agent may run it.
// ============================================================

export interface W2ReconcileDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string;
}

const YEAR = /^\d{4}$/;

/** `--year YYYY`, or its refusal by key with exit 2. No query. */
export function parseW2Reconcile(opts: Opts): number {
  const year = opts.year?.trim() ?? '';
  if (!YEAR.test(year)) throw usageError({ key: 'w2.reconcile.year_invalid', params: { value: opts.year ?? '' } });
  return Number(year);
}

/** The reconciliation as it is printed: one row per line, amounts to the cent. */
export function reconcileRows(r: W3Reconciliation): Row[] {
  return r.lines.map((l) => ({
    line: t(`w2.reconcile.item.${l.item}`),
    w3_box: l.w3_box,
    form_941_line: l.form_941_line,
    w3: l.w3,
    form_941: l.form_941,
    difference: l.difference,
  }));
}

export function registerW2ReconcileCommand(program: Command, deps: W2ReconcileDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'w2') ??
    describeCommand(program.command('w2'), 'help.w2.description');
  const leaf = describeCommand(family.command('reconcile').alias('conciliar'), 'help.w2.reconcile.description');
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--year <YYYY>', 'help.w2.reconcile.option.year');
  declareRisk(leaf, { risk: 'lectura', agent: true });
  leaf.addHelpText('after', () => `\n${t('help.w2.reconcile.footer')}\n`);
  leaf.action(async (opts: Opts) => {
    try {
      const year = parseW2Reconcile(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await reconcileW3(ctx.tenantId, ctx.entityId, year);
      if (opts.json || opts.format === 'json') {
        emit(JSON.stringify(r, null, 2) + '\n', opts);
      } else {
        render(reconcileRows(r), { ...opts, idField: 'line', numeric: ['w3', 'form_941', 'difference'] });
      }
      if (legible(opts)) {
        const off = r.lines.filter((l) => !/^-?0\.00$/.test(l.difference)).length;
        const notes = [
          ...(r.missing_quarters.length ? [t('w2.reconcile.missing_quarters', { quarters: r.missing_quarters.join(', '), year: String(year) })] : []),
          r.foots ? t('w2.reconcile.foots', { year: String(year) }) : off ? t('w2.reconcile.does_not_foot', { year: String(year), count: off }) : '',
        ].filter(Boolean);
        for (const n of notes) process.stderr.write(r.foots ? deps.palette.dim(`  ${n}\n`) : deps.palette.yellow(`  ${n}\n`));
      }
      await deps.shutdown(r.foots ? ExitCode.OK : ExitCode.VALIDATION);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
