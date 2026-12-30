import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import { readAnnualExemptPay, type AnnualExemptPay } from '../services/payroll/mx/annual-exempt-pay.js';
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
// mnemosine annual exempt-pay calculate — MNE-001-944 (#1422)
//
// The exempt pay of the year by earning type, the quotient of benefits of RMF
// rule 3.3.1.29 for the year and the year before, the factor of LISR art. 28
// fr. XXX and the amount that is not deductible:
// src/services/payroll/mx/annual-exempt-pay.ts. It reads and writes nothing.
// ============================================================

export interface AnnualExemptPayDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string;
}

/** The first year of the law whose art. 28 fr. XXX this reads. */
const FIRST_YEAR = 2014;
const LAST_YEAR = 2200;

export function parseExemptPayYear(value: string | undefined): number {
  const year = /^\d{4}$/.test(value ?? '') ? Number(value) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'annual.exempt_pay.year_invalid', params: { value: value ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  return year;
}

/** The sheet as lines: one per earning type and key, then the figures of the law, each with its article. */
export function exemptPayLines(s: AnnualExemptPay): Array<Record<string, string | null>> {
  const figure = (line: string, value: string | null, source: string | null) =>
    ({ line, key: null, treatment: null, paid: null, exempt: null, counted: null, value, source });
  return [
    ...s.lines.map((l) => ({
      line: l.earning_type, key: l.key, treatment: l.treatment, paid: l.paid, exempt: l.exempt, counted: l.counted, value: null, source: null,
    })),
    ...(s.opening ? [{
      line: 'opening_figures', key: null, treatment: null, paid: s.opening.paid, exempt: s.opening.exempt, counted: s.opening.exempt,
      value: null, source: 'payroll_opening_ytd',
    }] : []),
    { ...figure('total', null, null), exempt: s.exempt, counted: s.counted },
    figure('benefit_quotient', s.quotient, 'RMF 3.3.1.29 fr. I'),
    figure('previous_benefit_quotient', s.previous_quotient, 'RMF 3.3.1.29 fr. II'),
    figure('factor', s.factor, 'LISR 28 fr. XXX'),
    figure('non_deductible', s.non_deductible, 'LISR 28 fr. XXX'),
    figure('findings', null, s.findings.map((f) => f.code).join(', ') || null),
  ];
}

export function registerAnnualExemptPayCommand(program: Command, deps: AnnualExemptPayDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'annual') ??
    describeCommand(program.command('annual').alias('anual'), 'help.annual.description');
  const group = describeCommand(family.command('exempt-pay').alias('exento'), 'help.annual.exempt_pay.description');
  const calculate = describeCommand(group.command('calculate').alias('calcular'), 'help.annual.exempt_pay.calculate.description');
  withContext(calculate);
  withOutput(calculate);
  optionByKey(calculate, '--year <yyyy>', 'help.annual.exempt_pay.calculate.option.year');
  declareRisk(calculate, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  calculate.addHelpText('after', () => `\n${t('help.annual.exempt_pay.calculate.footer')}\n`);
  calculate.action(async (opts: Opts) => {
    try {
      const year = parseExemptPayYear(opts.year);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const s = await readAnnualExemptPay(entityScope(ctx.tenantId, ctx.entityId), year);
      render(exemptPayLines(s), { ...opts, idField: 'line', numeric: ['paid', 'exempt', 'counted', 'value'] });
      if (legible(opts)) {
        const say = (line: string): void => { process.stderr.write(deps.palette.dim(`  ${line}\n`)); };
        say(t('annual.exempt_pay.summary', { year, counted: s.counted, factor: s.factor, amount: s.non_deductible }));
        say(t(s.quotient === null || s.previous_quotient === null
          ? 'annual.exempt_pay.factor.unknown'
          : s.factor === '0.47' ? 'annual.exempt_pay.factor.kept' : 'annual.exempt_pay.factor.reduced',
        { year, previous: year - 1, quotient: s.quotient ?? '', before: s.previous_quotient ?? '' }));
        for (const f of s.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
        say(t('annual.exempt_pay.outside_payroll'));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
