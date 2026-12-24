import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { readAnnualIsr } from '../services/payroll/mx/annual-isr.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  exitCodeFor,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine isr annual-adjustment calculate — MNE-001-934 (#1402), part 1
//
// The annual ISR of each worker (LISR art. 97) from the paychecks of the year:
// src/services/payroll/mx/annual-isr.ts. It reads and writes nothing. The one
// fact the system does not hold, who gave written notice that they file their
// own return, comes in --own-return. Every flag is refused before any query.
// ============================================================

export interface IsrDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; employee?: string; ownReturn?: string;
}

/** The first year of the law whose art. 97 this reads. */
const FIRST_YEAR = 2014;
const LAST_YEAR = 2200;

/** The year, the worker if any, and who files their own return, or the refusal of the first flag that fails. No query. */
export function parseAnnualAdjustment(opts: Pick<Opts, 'year' | 'employee' | 'ownReturn'>): { year: number; employee?: string; ownReturn: Set<string> } {
  const year = /^\d{4}$/.test(opts.year ?? '') ? Number(opts.year) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'isr.annual.year_invalid', params: { value: opts.year ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  const ownReturn = new Set((opts.ownReturn ?? '').split(',').map((n) => n.trim()).filter((n) => n !== ''));
  const employee = opts.employee?.trim();
  return { year, ...(employee ? { employee } : {}), ownReturn };
}

export function registerIsrCommand(program: Command, deps: IsrDeps): void {
  const family = describeCommand(program.command('isr'), 'help.isr.description');
  const annual = describeCommand(family.command('annual-adjustment').alias('ajuste-anual'), 'help.isr.annual_adjustment.description');
  const calculate = describeCommand(annual.command('calculate').alias('calcular'), 'help.isr.annual_adjustment.calculate.description');
  withContext(calculate);
  withOutput(calculate);
  optionByKey(calculate, '--year <yyyy>', 'help.isr.annual_adjustment.calculate.option.year');
  optionByKey(calculate, '--employee <number>', 'help.isr.annual_adjustment.calculate.option.employee');
  optionByKey(calculate, '--own-return <numbers>', 'help.isr.annual_adjustment.calculate.option.own_return');
  declareRisk(calculate, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  calculate.addHelpText('after', () => `\n${t('help.isr.annual_adjustment.calculate.footer')}\n`);
  calculate.action(async (opts: Opts) => {
    try {
      const input = parseAnnualAdjustment(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const s = await readAnnualIsr(entityScope(ctx.tenantId, ctx.entityId), input);
      render(s.workers.map(({ employee_id: _id, ...w }) => ({ ...w, reasons: w.reasons.join(' ') || null })), {
        ...opts, idField: 'employee_number',
      });
      if (legible(opts)) {
        const say = (line: string): void => { process.stderr.write(deps.palette.dim(`  ${line}\n`)); };
        const calculated = s.workers.filter((w) => w.status === 'calculated').length;
        say(t('isr.annual.summary', {
          year: s.year, calculated, excluded: s.workers.length - calculated, charge: s.total_charge, favor: s.total_favor,
        }));
        for (const reason of new Set(s.workers.flatMap((w) => w.reasons))) {
          say(`${reason}: ${t(`isr.annual.reason.${reason}`, { year: s.year, limit: s.income_limit })}`);
        }
        for (const f of s.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
