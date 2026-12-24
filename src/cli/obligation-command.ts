import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { getLanguage, t, type TranslationKey } from '../i18n/index.js';
import {
  monthlyObligations,
  OBLIGATION_STATES,
  type MonthlyObligation,
  type ObligationState,
} from '../services/fiscal/monthly-obligations.js';
import type { MonthlyReturnObligation } from '../services/fiscal/filed-returns.js';
import { todayFor } from '../services/policy/today.js';
import { textIn } from '../utils/errors.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  declareRisk,
  describeCommand,
  exitCodeFor,
  legible,
  optionByKey,
  render,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withLimit,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine obligation list (#1321)
//
// The monthly returns to the SAT of one month: which apply and why, when each
// is due and by what text, the acknowledgement that satisfies it, and whether it
// was filed in time, paid, and for the amount the books give. The rules are
// services/fiscal/monthly-obligations.ts; this file prints them.
//
// The table holds what fits in a line; the reasons go under it, on stderr. A
// machine format carries every one of them in its row (`why`, `due_rule`,
// `details`).
//
// `--check` exits 4 when a return is missing past its day or does not match,
// after printing the list. It judges the whole month: `--status` and `--limit` only hide rows.
//
// READ ONLY, and nothing is asked of the SAT: the record is what a person
// captured with `filing record`. The list ends saying what it does not cover.
// ============================================================

export interface ObligationCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  period?: string; status?: string; ptuPaid?: string; check?: boolean; limit?: number;
}

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

const NAMES: Readonly<Record<MonthlyReturnObligation, TranslationKey>> = {
  iva_monthly: 'obligation.name.iva_monthly',
  isr_provisional: 'obligation.name.isr_provisional',
  withholdings: 'obligation.name.withholdings',
  ieps_monthly: 'obligation.name.ieps_monthly',
  diot: 'obligation.name.diot',
  e_accounting: 'obligation.name.e_accounting',
};
const APPLIES: Readonly<Record<string, TranslationKey>> = {
  yes: 'obligation.applies.yes', no: 'obligation.applies.no', unknown: 'obligation.applies.unknown',
};
const STATES: Readonly<Record<string, TranslationKey>> = {
  pending: 'obligation.status.pending', due: 'obligation.status.due',
  filed: 'obligation.status.filed', waived: 'obligation.status.waived',
};
const labelled = (keys: Readonly<Record<string, TranslationKey>>) => (value: string): string => (keys[value] ? t(keys[value]) : value);

function parseStatus(value: string | undefined): ObligationState | undefined {
  if (value === undefined) return undefined;
  const state = OBLIGATION_STATES.find((s) => s === value.trim().toLowerCase());
  if (!state) throw usageError({ key: 'obligation.list.status_invalid', params: { value, states: OBLIGATION_STATES.join(', ') } });
  return state;
}

/** One row per return. `wide` adds the reasons, in the reader's language, for the formats that have room for them. */
export function obligationRows(list: readonly MonthlyObligation[], wide: boolean): Row[] {
  const language = getLanguage();
  return list.map((o) => ({
    obligation: o.obligation, applies: o.applies, due_on: o.status === 'waived' ? '' : (o.due.on ?? ''), status: o.status,
    acknowledgement: o.filed?.acknowledgementNumber ?? '', filed_on: o.filed?.filedOn ?? '',
    declared: o.declared ?? '', books: o.books ?? '', difference: o.difference ?? '',
    paid: o.declared === null ? '' : (o.chain?.amountPaid ?? ''), paid_on: o.chain?.payments.at(-1)?.on ?? '',
    findings: o.findings.filter((f) => f.fails).map((f) => f.code).join(' '),
    ...(wide ? {
      first_filed_on: o.chain?.firstFiledOn ?? '', due_without_extension: o.status === 'waived' ? '' : (o.due.baseOn ?? ''),
      why: textIn(o.why, language), due_rule: textIn(o.due.rule, language),
      notes: o.findings.filter((f) => !f.fails).map((f) => f.code).join(' '),
      details: o.findings.map((f) => textIn(f.message, language)).join(' '),
    } : {}),
  }));
}

/** The reasons of one return, under the table. */
function reasons(o: MonthlyObligation, c: Palette): string {
  const language = getLanguage();
  const lines = [
    `${c.bold(t(NAMES[o.obligation]))}: ${textIn(o.why, language)}`,
    ...(o.applies === 'no' ? [] : [c.dim(`  ${textIn(o.due.rule, language)}`)]),
    // A day nobody can tell is already said by its rule.
    ...o.findings.filter((f) => f.code !== 'due_day_unknown').map((f) => {
      const text = textIn(f.message, language);
      return f.fails ? c.red(`  ✗ ${text}`) : c.yellow(`  · ${text}`);
    }),
  ];
  return `${lines.join('\n')}\n`;
}

export function registerObligationCommand(program: Command, deps: ObligationCommandDeps): void {
  const family = describeCommand(program.command('obligation').alias('obligacion'), 'help.obligation.description');
  const list = describeCommand(family.command('list').alias('listar'), 'help.obligation.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '--period <YYYY-MM>', 'help.obligation.list.option.period');
  optionByKey(list, '-s, --status <status>', 'help.obligation.list.option.status', { params: { states: OBLIGATION_STATES.join(' | ') } });
  optionByKey(list, '--ptu-paid <amount>', 'help.filing.workpaper.generate.option.ptu_paid');
  optionByKey(list, '--check', 'help.obligation.list.option.check');
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.obligation.list.footer')}\n`);
  list.action(async (opts: Opts) => {
    try {
      const period = opts.period?.trim() ?? '';
      if (!PERIOD.test(period)) throw usageError({ key: 'obligation.list.period_invalid', params: { value: period } });
      const status = parseStatus(opts.status);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home: deps.home });
      const scope = { tenantId: ctx.tenantId, entityId: ctx.entityId };
      const { today, obligations } = await monthlyObligations(scope, {
        period, today: await todayFor(scope), ptuPaidInYear: opts.ptuPaid,
      });
      const matching = obligations.filter((o) => status === undefined || o.status === status);
      const shown = matching.slice(0, opts.limit);
      const table = legible(opts);
      const note = (text: string): void => { process.stderr.write(deps.palette.dim(`${text}\n`)); };
      if (table) note(t('obligation.list.title', { entity: ctx.entityName, period, today }));
      render(obligationRows(shown, !table), {
        ...opts, total: matching.length, idField: 'obligation', numeric: ['declared', 'books', 'difference', 'paid'],
        labelled: { obligation: labelled(NAMES), applies: labelled(APPLIES), status: labelled(STATES) },
      });
      if (table) for (const o of shown) process.stderr.write(reasons(o, deps.palette));
      if (shown.some((o) => o.status !== 'waived' && o.due.extension)) note(t('obligation.list.extension'));
      note(t('obligation.list.coverage'));
      const failing = obligations.filter((o) => o.findings.some((f) => f.fails));
      if (opts.check && failing.length > 0) {
        throw validationFailed(
          { key: 'obligation.list.failed', params: { count: failing.length, period, obligations: failing.map((o) => t(NAMES[o.obligation])).join(', ') } },
          { obligations: failing.map((o) => ({ obligation: o.obligation, findings: o.findings.filter((f) => f.fails).map((f) => f.code) })) }
        );
      }
      await deps.shutdown(ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
