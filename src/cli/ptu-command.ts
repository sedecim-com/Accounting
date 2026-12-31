import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { getLanguage, t } from '../i18n/index.js';
import { accruePtuMonth, proposePtuAtClose, type PtuCap, type PtuFigures } from '../services/accruals/ptu.js';
import { readPtuDistribution, type PtuRole } from '../services/payroll/mx/ptu-distribution.js';
import { textIn } from '../utils/errors.js';
import type { Palette } from './palette.js';
import { registerPtuRun } from './ptu-run-command.js';
import {
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine ptu close — MNE-001-298 (#111, option (b)); its alias below
//
// The accountant types the three figures of LISR art. 9 from the annual
// computation, with their source; the leaf proposes the PTU of the year as a
// draft in period 13 (src/services/accruals/ptu.ts) and posts nothing. With
// --capped-amount and --cap-source (MNE-001-889) the draft takes the PTU
// after the per-worker caps of LFT art. 127 fr. VIII instead of the gross.
// `ptu allocate` (MNE-001-943) reads the per-worker split of that PTU and
// writes nothing; `ptu run` pays it and `ptu void` undoes that (ptu-run-command.ts).
// Every flag is refused here, in words, before any query.
//
// mnemosine ptu accrue — MNE-001-849 (#111, point 5 of the plan)
//
// With the monthly PTU key of the panel turned on, the month (--period
// YYYY-MM) and the firm's estimate of the year's PTU (--estimated-ptu, to the cent): the leaf
// drafts 1/12 of it against the same roles as the close and posts nothing.
// ============================================================

export interface PtuDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam; the prompt of `ptu void` otherwise. */
  confirm?: (question: string) => Promise<boolean>;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  year?: string; accumulableIncome?: string; authorizedDeductions?: string; nonDeductibleExemptPay?: string;
  source?: string; dryRun?: boolean; cappedAmount?: string; capSource?: string;
  excluded?: string; eventual?: string; confidence?: string; positionAverage?: string;
  period?: string; estimatedPtu?: string;
}

/** DECIMAL(19,4): at most fifteen digits before the point and four after. */
const FIGURE = /^(\d{1,15})(?:\.(\d{1,4}))?$/;
/** The PTU is to the cent. */
const CENTS = /^(\d{1,15})(?:\.(\d{1,2}))?$/;
const FIRST_YEAR = 2000;
const LAST_YEAR = 2200;

function figure(flag: string, value: string | undefined): string {
  const digits = FIGURE.exec(value ?? '');
  if (!digits) throw usageError({ key: 'ptu.close.figure_invalid', params: { flag, value: value ?? '' } });
  return `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(4, '0')}`;
}

/** --capped-amount and --cap-source go together, or neither does. */
function capOf(opts: Opts): PtuCap | undefined {
  if (opts.cappedAmount === undefined) {
    if (opts.capSource !== undefined) throw usageError({ key: 'ptu.close.cap_source_without_amount' });
    return undefined;
  }
  const digits = CENTS.exec(opts.cappedAmount);
  if (!digits) throw usageError({ key: 'ptu.close.capped_amount_invalid', params: { value: opts.cappedAmount } });
  const source = opts.capSource?.trim();
  if (!source) throw usageError({ key: 'ptu.close.cap_source_required' });
  return { amount: `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(2, '0')}`, source };
}

function yearOf(value: string | undefined): number {
  const year = /^\d{4}$/.test(value ?? '') ? Number(value) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR)) {
    throw usageError({ key: 'ptu.close.year_invalid', params: { value: value ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  return year;
}

/** --position-average, `number=amount` pairs to the cent; a pair that is not one, or a worker named twice, is refused. */
function positionAveragesOf(value: string | undefined): Map<string, string> {
  const averages = new Map<string, string>();
  for (const pair of (value ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '')) {
    const cut = pair.lastIndexOf('=');
    const worker = pair.slice(0, Math.max(cut, 0)).trim();
    const digits = CENTS.exec(pair.slice(cut + 1).trim());
    if (worker === '' || !digits || averages.has(worker)) throw usageError({ key: 'ptu.allocate.position_average_invalid', params: { value: pair } });
    averages.set(worker, `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(2, '0')}`);
  }
  return averages;
}

/** The year, the role of each worker named in --excluded, --eventual and --confidence, and the averages of --position-average; a worker named twice is refused. No query. */
export function parsePtuAllocate(
  opts: Opts
): { year: number; roles: Map<string, Exclude<PtuRole, 'ordinary'>>; positionAverages: Map<string, string> } {
  const year = yearOf(opts.year);
  const roles = new Map<string, Exclude<PtuRole, 'ordinary'>>();
  for (const role of ['excluded', 'eventual', 'confidence'] as const) {
    for (const n of (opts[role] ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '')) {
      if (roles.has(n)) throw usageError({ key: 'ptu.allocate.worker_twice', params: { worker: n } });
      roles.set(n, role);
    }
  }
  return { year, roles, positionAverages: positionAveragesOf(opts.positionAverage) };
}

/** The flags as the year, its figures and the capped figure if any, or the refusal of the first one that fails. No query. */
export function parsePtuClose(opts: Opts): { year: number; figures: PtuFigures; cap?: PtuCap } {
  const year = yearOf(opts.year);
  const accumulableIncome = figure('--accumulable-income', opts.accumulableIncome);
  const authorizedDeductions = figure('--authorized-deductions', opts.authorizedDeductions);
  const nonDeductibleExemptPay = figure('--non-deductible-exempt-pay', opts.nonDeductibleExemptPay);
  const source = opts.source?.trim();
  if (!source) throw usageError({ key: 'ptu.close.source_required' });
  const cap = capOf(opts);
  return { year, figures: { accumulableIncome, authorizedDeductions, nonDeductibleExemptPay, source }, ...(cap ? { cap } : {}) };
}

/** --period as the year and month, and --estimated-ptu to the cent, or the refusal of the first that fails. No query. */
export function parsePtuAccrue(opts: Pick<Opts, 'period' | 'estimatedPtu'>): { year: number; month: number; estimatedPtu: string } {
  const ym = /^(\d{4})-(\d{2})$/.exec(opts.period ?? '');
  const year = ym ? Number(ym[1]) : NaN;
  const month = ym ? Number(ym[2]) : NaN;
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR && month >= 1 && month <= 12)) {
    throw usageError({ key: 'ptu.accrue.period_invalid', params: { value: opts.period ?? '', min: FIRST_YEAR, max: LAST_YEAR } });
  }
  const digits = CENTS.exec(opts.estimatedPtu ?? '');
  if (!digits) throw usageError({ key: 'ptu.accrue.estimate_invalid', params: { value: opts.estimatedPtu ?? '' } });
  return { year, month, estimatedPtu: `${digits[1].replace(/^0+(?=\d)/, '')}.${(digits[2] ?? '').padEnd(2, '0')}` };
}

export function registerPtuCommand(program: Command, deps: PtuDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'ptu') ?? describeCommand(program.command('ptu'), 'help.ptu.description');
  const close = describeCommand(family.command('close').alias('cerrar'), 'help.ptu.close.description');
  withContext(close);
  withOutput(close);
  optionByKey(close, '--year <yyyy>', 'help.ptu.close.option.year');
  optionByKey(close, '--accumulable-income <amount>', 'help.ptu.close.option.accumulable_income');
  optionByKey(close, '--authorized-deductions <amount>', 'help.ptu.close.option.authorized_deductions');
  optionByKey(close, '--non-deductible-exempt-pay <amount>', 'help.ptu.close.option.non_deductible_exempt_pay');
  optionByKey(close, '--source <text>', 'help.ptu.close.option.source');
  optionByKey(close, '--capped-amount <amount>', 'help.ptu.close.option.capped_amount');
  optionByKey(close, '--cap-source <text>', 'help.ptu.close.option.cap_source');
  optionByKey(close, '--dry-run', 'cli.flag.dry_run');
  // The figures are the accountant's attestation, so the agent does not type them.
  declareRisk(close, { risk: 'escritura', agent: false, writes: 'journal_entries (one draft per entity and year) + journal_entry_lines' });
  close.addHelpText('after', () => `\n${t('help.ptu.close.footer')}\n`);
  close.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { year, figures, cap } = parsePtuClose(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      const r = await proposePtuAtClose(entityScope(ctx.tenantId, ctx.entityId), { year, figures, cap, userId: who.userId, dryRun });
      const c = r.calculation;
      render(
        [{
          year, outcome: r.outcome, entry_number: r.entry?.number ?? null, entry_status: r.entry?.status ?? null,
          accumulable_income: c.figures.accumulable_income, authorized_deductions: c.figures.authorized_deductions,
          non_deductible_exempt_pay: c.figures.non_deductible_exempt_pay, source: c.figures.source,
          base: c.base, rate: c.rate.value, rate_effective_from: c.rate.effective_from, ptu: c.ptu,
          provisioned: c.provisioned, adjustment: c.adjustment, provision_cap: c.provision_cap,
          capped_amount: c.cap?.amount ?? null, cap_source: c.cap?.source ?? null,
          findings: r.findings.map((f) => f.code),
        }],
        { ...opts, idField: 'entry_number' }
      );
      if (legible(opts)) {
        for (const f of r.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
        const next = r.outcome === 'proposed' ? t('ptu.close.proposed', { entry: r.entry?.number ?? '' })
          : r.outcome === 'exists' ? t('ptu.close.exists', { year, entry: r.entry?.number ?? '', status: r.entry?.status ?? '' })
          : t(r.outcome === 'dry_run' ? 'ptu.close.dry_run' : 'ptu.close.nothing_to_propose');
        process.stderr.write(deps.palette.dim(`  ${next}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });

  const allocate = describeCommand(family.command('allocate').alias('prorratear'), 'help.ptu.allocate.description');
  withContext(allocate);
  withOutput(allocate);
  optionByKey(allocate, '--year <yyyy>', 'help.ptu.allocate.option.year');
  optionByKey(allocate, '--excluded <numbers>', 'help.ptu.allocate.option.excluded');
  optionByKey(allocate, '--eventual <numbers>', 'help.ptu.allocate.option.eventual');
  optionByKey(allocate, '--confidence <numbers>', 'help.ptu.allocate.option.confidence');
  optionByKey(allocate, '--position-average <number=amount,...>', 'help.ptu.allocate.option.position_average');
  declareRisk(allocate, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  allocate.addHelpText('after', () => `\n${t('help.ptu.allocate.footer')}\n`);
  allocate.action(async (opts: Opts) => {
    try {
      const { year, roles, positionAverages } = parsePtuAllocate(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const s = await readPtuDistribution(entityScope(ctx.tenantId, ctx.entityId), { year, roles, positionAverages });
      const rows: Array<Record<string, string | number | null>> = s.workers.map((w) => ({
        employee_number: w.employee_number, name: w.name, role: w.role, status: w.status, days: w.days,
        wages: w.wages, wages_counted: w.wages_counted, day_share: w.day_share, wage_share: w.wage_share,
        share: w.share, three_months_salary: w.three_months_salary, prior_average: w.prior_average, position_average: w.position_average,
        cap: w.cap, paid: w.paid, over_cap: w.over_cap,
      }));
      // The last row is the sheet: the PTU in `share`, what the caps leave in `paid` and `over_cap`.
      rows.push({
        employee_number: null, name: null, role: null, status: 'total', days: s.total_days, wages: null,
        wages_counted: s.total_wages, day_share: s.half, wage_share: s.half, share: s.amount,
        three_months_salary: null, prior_average: null, position_average: null, cap: null, paid: s.distributed, over_cap: s.undistributed,
      });
      render(rows, { ...opts, idField: 'employee_number' });
      if (legible(opts)) {
        const say = (line: string): void => { process.stderr.write(deps.palette.dim(`  ${line}\n`)); };
        say(t('ptu.allocate.summary', {
          year, entry: s.close_entry.number, status: s.close_entry.status, ptu: s.amount,
          distributed: s.distributed, undistributed: s.undistributed, provisioned: s.provisioned,
        }));
        if (s.confidence_reference) say(t('ptu.allocate.confidence_reference', { worker: s.confidence_reference.employee_number, max: s.confidence_reference.max_daily_salary }));
        // A finding may carry lists (the workers the sheet lacks a figure for): each item reads in the reader's language.
        for (const f of s.findings) process.stderr.write(deps.palette.yellow(`  ${textIn(f.text, getLanguage())}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });

  registerPtuRun(family, deps, parsePtuAllocate);
  registerPtuAccrue(family, deps);
}

function registerPtuAccrue(family: Command, deps: PtuDeps): void {
  const accrue = describeCommand(family.command('accrue').alias('devengar'), 'help.ptu.accrue.description');
  withContext(accrue);
  withOutput(accrue);
  optionByKey(accrue, '--period <yyyy-mm>', 'help.ptu.accrue.option.period');
  optionByKey(accrue, '--estimated-ptu <amount>', 'help.ptu.accrue.option.estimated_ptu');
  optionByKey(accrue, '--dry-run', 'cli.flag.dry_run');
  // The estimate is the firm's judgement, as the panel key says, so the agent does not type it.
  declareRisk(accrue, { risk: 'escritura', agent: false, remote: 'server', writes: 'journal_entries (one draft per entity and month) + journal_entry_lines' });
  accrue.addHelpText('after', () => `\n${t('help.ptu.accrue.footer')}\n`);
  accrue.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { year, month, estimatedPtu } = parsePtuAccrue(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      const r = await accruePtuMonth(entityScope(ctx.tenantId, ctx.entityId), { year, month, estimatedPtu, userId: who.userId, dryRun });
      const c = r.calculation;
      render(
        [{
          period: c.period, outcome: r.outcome, entry_number: r.entry?.number ?? null, entry_status: r.entry?.status ?? null,
          estimated_ptu: c.estimated_ptu, fraction: c.fraction, monthly: c.monthly, findings: r.findings.map((f) => f.code),
        }],
        { ...opts, idField: 'entry_number' }
      );
      if (legible(opts)) {
        for (const f of r.findings) process.stderr.write(deps.palette.yellow(`  ${t(f.text.key, f.text.params)}\n`));
        const next = r.outcome === 'proposed' ? t('ptu.accrue.proposed', { entry: r.entry?.number ?? '', period: c.period })
          : r.outcome === 'exists' ? t('ptu.accrue.exists', { period: c.period, entry: r.entry?.number ?? '', status: r.entry?.status ?? '' })
          : t(r.outcome === 'dry_run' ? 'ptu.accrue.dry_run' : 'ptu.accrue.nothing_to_propose');
        process.stderr.write(deps.palette.dim(`  ${next}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
