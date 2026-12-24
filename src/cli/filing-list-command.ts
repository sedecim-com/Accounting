import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { t, type TranslationKey } from '../i18n/index.js';
import { listFiledReturns } from '../services/fiscal/filed-returns.js';
import { terminalText } from '../utils/printable-text.js';
import { FORMS, OBLIGATION_OF } from './filing-record-command.js';
import { firmPerson } from './firm-person.js';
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
  withContext,
  withLimit,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine filing list (MNE-001-1265, #1331)
//
// The returns recorded for the periods of a year, one row for each, whatever its
// period covers (a month, two, a quarter or the year) and with the state of a
// payroll tax: its acknowledgement, what it left, and its place in the chain of
// its period.
// The return in force is `filed`; one an amended return replaced is `amended`,
// with the number of the one that took its place. The last return of a period
// that left the obligation without effect (MNE-001-748) is `no_effect`: that
// period has none in force. The words are the published states of `filing`
// (registry, §2.8).
//
// `--all-entities` reads the entities the person was granted, in one
// statement. A period with no record is not a row: what is missing or late is
// `obligation list`'s to say, for the monthly returns to the SAT.
// ============================================================

export interface FilingListDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string; allEntities?: boolean;
  year?: string; form?: string; status?: string; limit?: number;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
}

/** The states a recorded return has, and how the table says each. */
const STATES = {
  filed: 'filing.list.status.filed', amended: 'filing.list.status.amended', no_effect: 'filing.list.status.no_effect',
} as const satisfies Record<string, TranslationKey>;
const STATE_NAMES = Object.keys(STATES) as Array<keyof typeof STATES>;

/** One of `known`, or the refusal that lists them. */
function oneOf<T extends string>(value: string | undefined, known: readonly T[], key: TranslationKey): T | undefined {
  if (value === undefined) return undefined;
  const found = known.find((x) => x === value.trim().toLowerCase());
  if (!found) throw usageError({ key, params: { value, known: known.join(', ') } });
  return found;
}

/** The entities the list covers: those the person was granted, or the one in use. */
async function scopeOf(opts: Opts, home?: string): Promise<{ tenantId: string; entityIds: string[]; grantedTo?: string }> {
  if (opts.allEntities) {
    const { email, caller } = await firmPerson(opts);
    return { tenantId: caller.tenantId, entityIds: caller.entityIds, grantedTo: email };
  }
  bootstrapTenant(opts.tenant);
  const { ctx } = await resolveActiveEntity({ entity: opts.entity }, { home });
  return { tenantId: ctx.tenantId, entityIds: [ctx.entityId] };
}

export function registerFilingListCommand(program: Command, deps: FilingListDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  const list = describeCommand(family.command('list').alias('listar'), 'help.filing.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '--year <YYYY>', 'help.filing.list.option.year');
  optionByKey(list, '--form <form>', 'help.filing.list.option.form', { params: { forms: FORMS.join(' | ') } });
  optionByKey(list, '-s, --status <status>', 'help.filing.list.option.status', { params: { states: STATE_NAMES.join(' | ') } });
  optionByKey(list, '--all-entities', 'help.filing.list.option.all_entities');
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.filing.list.footer')}\n`);
  list.action(async (opts: Opts) => {
    try {
      if (!/^\d{4}$/.test(opts.year ?? '')) throw usageError({ key: 'filing.list.year_invalid', params: { value: opts.year ?? '' } });
      const form = oneOf(opts.form, FORMS, 'filing.list.form_invalid');
      const status = oneOf(opts.status, STATE_NAMES, 'filing.list.status_invalid');
      if (opts.allEntities && opts.entity !== undefined) throw usageError({ key: 'fiscal_mx.sat.sync.one_scope' });
      const { tenantId, entityIds, grantedTo } = await scopeOf(opts, deps.home);
      const returns = await listFiledReturns(tenantId, entityIds, Number(opts.year), form && OBLIGATION_OF[form]);
      const rows = returns
        .map((x) => ({
          entity_id: x.entityId, entity: x.entityName, form: FORMS.find((f) => OBLIGATION_OF[f] === x.obligation),
          period: x.period, state: x.stateCode, return_type: x.returnType, status: x.replacedByAcknowledgement !== null ? 'amended' : x.returnType === 'no_effect' ? 'no_effect' : 'filed',
          filed_on: x.filedOn, acuse: x.acknowledgementNumber, payable: x.amountPayable, in_favor: x.balanceInFavor,
          paid: x.amountPaid, paid_on: x.paidOn, replaces: x.replacesAcknowledgement, replaced_by: x.replacedByAcknowledgement,
        }))
        .filter((x) => status === undefined || x.status === status);
      render(rows.slice(0, opts.limit), {
        ...opts, total: rows.length, idField: 'acuse', numeric: ['payable', 'in_favor', 'paid'],
        labelled: { status: (x) => (x in STATES ? t(STATES[x as keyof typeof STATES]) : x) },
      });
      if (grantedTo !== undefined && entityIds.length === 0) {
        process.stderr.write(`${deps.palette.yellow(t('portfolio.no_grants', { email: terminalText(grantedTo) }))}\n`);
      } else if (legible(opts)) {
        process.stderr.write(deps.palette.dim(`${t('filing.list.coverage')}\n`));
      }
      await deps.shutdown(ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
