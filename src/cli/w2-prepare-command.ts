import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { t } from '../i18n/index.js';
import { entityScope } from '../database/scope.js';
import { generateW2, maskSsn, type W2Data } from '../services/payroll/usa/forms/w2-generator.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  describeCommand,
  emit,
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
// mnemosine w2 prepare — MNE-001-982 (#1084), part 1 of 2
//
// One worker's W-2 of a calendar year, box by box, from the approved and paid
// US runs (w2-generator.ts), kept as the one W-2 of that worker and year until
// a person files it (MNE-001-641). Box a prints the SSN masked, XXX-XX and the
// last four digits, here and in --json: the full SSN never leaves this leaf.
// Part 2: the W-3 that refuses naming the worker without a W-2, and `w2 reconcile`.
// Nothing is sent to the SSA. A write a person answers for: not the agent's.
// ============================================================

export interface W2PrepareDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  employee?: string; year?: string;
}

const YEAR = /^\d{4}$/;

/** `--employee <id|number> --year YYYY`, or the refusal of the first flag that fails. No query. */
export function parseW2Prepare(opts: Opts): { employee: string; year: number } {
  const employee = opts.employee?.trim() ?? '';
  if (!employee) throw usageError({ key: 'w2.prepare.employee_required' });
  const year = opts.year?.trim() ?? '';
  if (!YEAR.test(year)) throw usageError({ key: 'w2.prepare.year_invalid', params: { value: opts.year ?? '' } });
  return { employee, year: Number(year) };
}

/**
 * The W-2 as it is printed: box, code, amount. Box 12 takes 12a to 12d in the
 * order of the codes («D 5300.00»); box 13 a row per checkbox, X when it
 * applies; box 14 is 14a on the 2026 form; boxes 15 to 20 only when the W-2
 * carries them (General Instructions for Forms W-2 and W-3 (2026)).
 */
export function w2Rows(w: W2Data): Row[] {
  const m = (n: number): string => n.toFixed(2);
  const x = (b: boolean): string => (b ? 'X' : '');
  const row = (box: string, amount: string, code = ''): Row => ({ box, code, amount });
  const name = (...parts: string[]): string => parts.filter(Boolean).join(', ');
  return [
    row('a', maskSsn(w.employee.ssn)),
    row('b', w.employer.ein),
    row('c', name(w.employer.name, w.employer.address)),
    row('e', `${w.employee.first_name} ${w.employee.last_name}`),
    row('f', w.employee.address),
    row('1', m(w.box_1_wages)),
    row('2', m(w.box_2_fit_withheld)),
    row('3', m(w.box_3_ss_wages)),
    row('4', m(w.box_4_ss_withheld)),
    row('5', m(w.box_5_medicare_wages)),
    row('6', m(w.box_6_medicare_withheld)),
    ...w.box_12.map((b, i) => row(`12${'abcdefgh'[i]}`, m(b.amount), b.code)),
    row('13', x(w.box_13.statutory_employee), t('w2.prepare.box_13.statutory_employee')),
    row('13', x(w.box_13.retirement_plan), t('w2.prepare.box_13.retirement_plan')),
    row('13', x(w.box_13.third_party_sick_pay), t('w2.prepare.box_13.third_party_sick_pay')),
    ...w.box_14.map((b) => row('14a', m(b.amount), b.label)),
    ...(w.box_15_state ? [row('15', w.box_15_state), row('16', m(w.box_16_state_wages)), row('17', m(w.box_17_state_tax))] : []),
    ...(w.box_20_locality ? [row('18', m(w.box_18_local_wages)), row('19', m(w.box_19_local_tax)), row('20', w.box_20_locality)] : []),
  ];
}

export function registerW2PrepareCommand(program: Command, deps: W2PrepareDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'w2') ??
    describeCommand(program.command('w2'), 'help.w2.description');
  const leaf = describeCommand(family.command('prepare').alias('preparar'), 'help.w2.prepare.description');
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--employee <employee>', 'help.w2.prepare.option.employee');
  optionByKey(leaf, '--year <YYYY>', 'help.w2.prepare.option.year');
  declareRisk(leaf, {
    risk: 'escritura', agent: false,
    writes: 'tax_form_filings (one W-2 per employee and year, refreshed until filed)',
  });
  leaf.addHelpText('after', () => `\n${t('help.w2.prepare.footer')}\n`);
  leaf.action(async (opts: Opts) => {
    try {
      const asked = parseW2Prepare(opts);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const served = await generateW2(asked.employee, asked.year, entityScope(ctx.tenantId, ctx.entityId));
      // The full SSN generateW2 serves stops here.
      const w2 = { ...served, employee: { ...served.employee, ssn: maskSsn(served.employee.ssn) } };
      if (opts.json || opts.format === 'json') {
        emit(JSON.stringify(w2, null, 2) + '\n', opts);
      } else {
        render(w2Rows(w2), { ...opts, idField: 'box' });
      }
      if (legible(opts)) {
        const note = t('w2.prepare.saved', {
          year: String(asked.year), employee: `${w2.employee.first_name} ${w2.employee.last_name}`,
          action: w2.filing.action, id: w2.filing.id,
        });
        process.stderr.write(deps.palette.dim(`  ${note}\n`));
      }
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
