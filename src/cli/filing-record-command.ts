import type { Command } from 'commander';
import type pg from 'pg';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { withTransaction } from '../database/connection.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import {
  INFORMATIVE_OBLIGATIONS,
  periodExamples,
  periodSpan,
  recordFiledReturn,
  type CreditLeftOut,
  type FiledReturnFiling,
  type LeftWithoutEffect,
} from '../services/fiscal/filed-returns.js';
import { MX_STATE_KEYS } from '../services/payroll/common/employee-service.js';
import { todayFor } from '../services/policy/today.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import type { Palette } from './palette.js';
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
  validationFailed,
  withContext,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine filing record · declaracion registrar — MNE-001-577 (#308, 3/3)
// mnemosine filing correct, for an amended return — MNE-001-629 (#308)
//
// The accountant records a monthly IVA return ALREADY FILED in the SAT
// portal: its acknowledgement («acuse»), what it left payable or in favour,
// its payment and the earlier balances it credited (LIVA art. 6). `--form isr`
// records a provisional ISR return the same way (MNE-001-912), without
// `--credit`: the ISR workpaper reads from it the earlier payments of the
// year (LISR art. 14 fr. III). `--form withholdings` records the month's
// remittance of the ISR and IVA withheld (part 2, migration 408), with
// `--withheld-vat`, the part of `--payable` that is IVA, and with neither
// `--credit` nor `--in-favor` (LIVA art. 1o.-A). `--form ieps` records the
// monthly IEPS, and `--form diot` and `--form e-accounting` two returns that
// only inform: neither takes an amount. Five more cover periods of their own
// (MNE-001-1266): `isr-annual` a year, `imss` a month, `rcv`
// and `infonavit` two months, and `isn`, the payroll tax of a state, one, two
// or three, with `--state`. Returns declared in one submission
// share its operation number, and every one after the first says so with
// `--same-submission`: without it a number another return holds is refused,
// because it is usually the wrong one. It writes
// through recordFiledReturn (MNE-001-576) into the append-only record of
// migration 337: one new row per filed return, never an upsert. Nothing is
// sent to the SAT.
//
// THE LEAF SAYS EVERY FLAG IN WORDS BEFORE ANY QUERY (exit 2): a flag
// missing or malformed, `--payable` and `--in-favor` together or neither,
// half a payment, a `--credit` that is not `<acuse>:<amount>`. The rules of
// the return and between returns are the service's, said by its keys
// (exit 4; exit 6 for an acknowledgement or a month already recorded),
// among them a credit above what its source still holds (MNE-001-613). Only
// the future-date rule is the leaf's own and waits for the entity, whose day
// decides what "today" is: a return or a payment dated after today has not
// happened yet.
//
// AN AMENDED RETURN IS RECORDED WITH `filing correct` (MNE-001-629).
// It is the same leaf with one more flag, required: `--replaces`, the acuse of
// the return in force it replaces. An amendment is a whole return that takes
// the place of the one before it (CFF art. 32; RMF 2.8.3.3 fr. I), so every
// figure and every `--credit` is stated again; the service writes a new row
// linked to the old one, keeps both, and its readers take the month from the
// new one. `filing record` has no `--replaces`: a second return for a month is
// refused there.
//
// `--without-effect` IS THE OTHER COMPLEMENTARY (MNE-001-748, RMF 2.8.3.3 fr.
// II): the one that leaves an obligation without effect because its period or
// its tax was wrong. It is a flag of `filing correct`, not a leaf: the
// catalogue has one verb for a complementary return, and this one also names
// the return it replaces. The SAT's program puts every field at zero, so it
// takes no figure, and the leaf refuses each. What the person still has to do
// is said on stderr: the payment made with it, and a refund already asked.
// Filing the obligation again (fr. III) is `filing correct` naming this one.
//
// A CREDIT THE AMENDMENT LEAVES OUT OR LOWERS IS A WARNING (MNE-001-749).
// The service compares the amendment's credits with those of the return it
// replaces, by source month; `filing correct` says each one on stderr, by key,
// in a rehearsal and with the confirmation, and in the row's
// `credits_left_out` (source acknowledgement, replaced amount, amended
// amount), which --json carries.
// It never refuses: the person may be correcting exactly that.
//
// `--dry-run` RUNS THE WHOLE WRITE AND ROLLS IT BACK, so a rehearsal also
// hears the rules between rows (an unknown credit source, a month already
// recorded) and prints the row a real run would leave. A retry of the same
// return is refused by the acknowledgement's UNIQUE, never written twice, so
// the leaf, a reversible write («escritura»), takes no idempotency key.
// ============================================================

export interface FilingRecordDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface Opts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
  form?: string; period?: string; state?: string; filedOn?: string; captureLine?: string;
  // NOTE: `--acuse` is the catalogue's spelling of the flag (the SAT's word on
  // the acknowledgement), and Commander derives this attribute from it. The
  // quoted key mirrors that contract; it is not a name this code chose.
  'acuse'?: string;
  payable?: string; inFavor?: string; withheldVat?: string; paid?: string; paidOn?: string; credit?: string[];
  replaces?: string; withoutEffect?: boolean; sameSubmission?: boolean;
  dryRun?: boolean;
}

/** The forms this leaf records, as typed, and the obligation of the record each one is. */
export const OBLIGATION_OF = {
  iva: 'iva_monthly', isr: 'isr_provisional', withholdings: 'withholdings', ieps: 'ieps_monthly',
  diot: 'diot', 'e-accounting': 'e_accounting', 'isr-annual': 'isr_annual',
  imss: 'imss_fees', rcv: 'imss_retirement_fees', infonavit: 'infonavit', isn: 'state_payroll_tax',
} as const;
export const FORMS = Object.keys(OBLIGATION_OF) as Array<keyof typeof OBLIGATION_OF>;
/** DECIMAL(19,2) of migration 337: up to seventeen digits before the point and two after. */
const AMOUNT = /^\d{1,17}(\.\d{1,2})?$/;

/** The filing as the service takes it, without who records it. */
export type FilingCapture = Omit<FiledReturnFiling, 'recordedBy'>;

export function amount(flag: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!AMOUNT.test(value)) throw usageError({ key: 'filing.record.amount_invalid', params: { flag, value } });
  return value;
}

export function day(flag: string, value: string | undefined): string {
  if (!isRealCalendarDate(value ?? '')) {
    throw usageError({ key: 'filing.record.date_invalid', params: { flag, value: value ?? '' } });
  }
  return value!;
}

/** `--credit <acuse>:<amount>`: split on the last colon, so the amount is always the tail. */
function credit(value: string): { sourceAcknowledgement: string; amount: string } {
  const at = value.lastIndexOf(':');
  const ack = at > 0 ? value.slice(0, at).trim() : '';
  const figure = at > 0 ? value.slice(at + 1).trim() : '';
  if (ack === '' || !AMOUNT.test(figure)) {
    throw usageError({ key: 'filing.record.credit_invalid', params: { value } });
  }
  return { sourceAcknowledgement: ack, amount: figure };
}

/** The flags as a filing, or the refusal of the first one that fails. No query. */
export function parseFilingRecord(opts: Opts): FilingCapture {
  const form = FORMS.find((f) => f === opts.form?.trim().toLowerCase());
  if (!form) throw usageError({ key: 'filing.record.form_invalid', params: { value: opts.form ?? '', forms: FORMS.join(', ') } });
  const period = opts.period?.trim().toUpperCase() ?? '';
  if (!periodSpan(OBLIGATION_OF[form], period)) {
    throw usageError({ key: 'filing.record.period_invalid', params: { value: period, form, examples: periodExamples(OBLIGATION_OF[form]) } });
  }
  const stateCode = opts.state?.trim().toUpperCase();
  if (form !== 'isn' && stateCode !== undefined) throw usageError({ key: 'filing.record.state_only_isn', params: { form } });
  if (form === 'isn' && !MX_STATE_KEYS.includes(stateCode ?? '')) {
    throw usageError({ key: 'filing.record.state_invalid', params: { value: stateCode ?? '', states: MX_STATE_KEYS.join(', ') } });
  }
  const filedOn = day('--filed-on', opts.filedOn);
  const acknowledgementNumber = opts['acuse']?.trim() ?? '';
  if (acknowledgementNumber === '') throw usageError({ key: 'filing.record.acuse_required' });
  if (opts.captureLine !== undefined && opts.captureLine.trim() === '') {
    throw usageError({ key: 'filing.record.capture_line_blank' });
  }
  const sameSubmission = opts.sameSubmission ? { sameSubmission: true } : {};
  const informative = INFORMATIVE_OBLIGATIONS.includes(OBLIGATION_OF[form]);
  if (informative || opts.withoutEffect) {
    const stated = ([['--payable', opts.payable], ['--in-favor', opts.inFavor], ['--withheld-vat', opts.withheldVat],
      ['--capture-line', opts.captureLine], ['--paid', opts.paid], ['--paid-on', opts.paidOn], ['--credit', opts.credit],
    ] as const).find(([, value]) => value !== undefined);
    if (stated) {
      throw usageError(informative
        ? { key: 'filing.record.informative_amount', params: { flag: stated[0], form } }
        : { key: 'filing.correct.without_effect_amount', params: { flag: stated[0] } });
    }
    return {
      obligation: OBLIGATION_OF[form], period, ...(stateCode === undefined ? {} : { stateCode }), filedOn, acknowledgementNumber,
      ...sameSubmission, ...(opts.withoutEffect ? { withoutEffect: true } : {}),
    };
  }
  if (opts.payable !== undefined && opts.inFavor !== undefined) throw usageError({ key: 'filing.record.result_both' });
  if (opts.payable === undefined && opts.inFavor === undefined) throw usageError({ key: 'filing.record.result_required' });
  const amountPayable = amount('--payable', opts.payable);
  const balanceInFavor = amount('--in-favor', opts.inFavor);
  // Asked here so that a remittance never fails halfway: without it the record could not say what IVA was remitted.
  if (form === 'withholdings' && opts.withheldVat === undefined) throw usageError({ key: 'filing.record.withheld_vat_required' });
  const withheldVatPayable = amount('--withheld-vat', opts.withheldVat);
  if ((opts.paid === undefined) !== (opts.paidOn === undefined)) {
    throw usageError({
      key: 'filing.record.payment_incomplete',
      params: { missing: opts.paid === undefined ? '--paid' : '--paid-on' },
    });
  }
  const amountPaid = amount('--paid', opts.paid);
  const paidOn = opts.paidOn === undefined ? undefined : day('--paid-on', opts.paidOn);
  const credits = (opts.credit ?? []).map(credit);
  return {
    obligation: OBLIGATION_OF[form], period, ...(stateCode === undefined ? {} : { stateCode }), filedOn, acknowledgementNumber,
    ...(opts.captureLine === undefined ? {} : { captureLine: opts.captureLine.trim() }),
    ...(amountPayable === undefined ? {} : { amountPayable }),
    ...(balanceInFavor === undefined ? {} : { balanceInFavor }),
    ...(withheldVatPayable === undefined ? {} : { withheldVatPayable }),
    ...(amountPaid === undefined ? {} : { amountPaid, paidOn }),
    ...(credits.length === 0 ? {} : { credits }),
    ...sameSubmission,
  };
}

/** `filing correct`: the same filing, naming the return in force it replaces. No query. */
export function parseFilingCorrect(opts: Opts): FilingCapture {
  const filing = parseFilingRecord(opts);
  const replacesAcknowledgement = opts.replaces?.trim() ?? '';
  if (replacesAcknowledgement === '') throw usageError({ key: 'filing.correct.replaces_required' });
  return { ...filing, replacesAcknowledgement };
}

/** MNE-001-749 · the row's cell: each source month left out or lowered, as `<ack>:<replaced>-><amended>`. */
export function creditsLeftOutCell(list: readonly CreditLeftOut[]): string {
  return list.map((x) => `${x.sourceAcknowledgement}:${x.replaced}->${x.amended}`).join(' ');
}

/** MNE-001-749 · one warning per source month left out or lowered, in the reader's language. */
export function creditsLeftOutNotes(list: readonly CreditLeftOut[], replacedAcknowledgement: string): string[] {
  return list.map((x) => t('filing.correct.credit_left_out', {
    replacedReturn: replacedAcknowledgement, replaced: x.replaced, sourcePeriod: x.sourcePeriod,
    acuse: x.sourceAcknowledgement, amended: x.amended,
  }));
}

/** MNE-001-748 · what a person still has to look at when an obligation is left without effect, in the reader's language. */
export function leftWithoutEffectNotes(left: LeftWithoutEffect | undefined, replaced: string): string[] {
  if (!left) return [];
  return [
    ...(Number(left.amountPaid) > 0 ? [t('filing.correct.without_effect_paid', { paid: left.amountPaid, replaced })] : []),
    ...(Number(left.refundRequested) > 0 ? [t('filing.correct.without_effect_refund', { refund: left.refundRequested, replaced })] : []),
  ];
}

/** Carries a rehearsed row out of the transaction it rolls back. Never reaches the user. */
class Rehearsal extends Error {
  constructor(readonly saved: unknown) {
    super();
  }
}

/** Runs the write in a transaction that is always rolled back, and returns the row it left. */
export async function rehearse<T>(write: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (c) => { throw new Rehearsal(await write(c)); }).catch((e: unknown) => {
    if (e instanceof Rehearsal) return e.saved as T;
    throw e;
  });
}

/** What tells the two leaves apart: the first return of a period, or the amended one that replaces it. */
const LEAVES = {
  record: {
    alias: 'registrar', parse: parseFilingRecord, description: 'help.filing.record.description',
    footer: 'help.filing.record.footer', recorded: 'filing.record.recorded',
  },
  correct: {
    alias: 'corregir', parse: parseFilingCorrect, description: 'help.filing.correct.description',
    footer: 'help.filing.correct.footer', recorded: 'filing.correct.recorded',
  },
} as const;

export function registerFilingRecordCommand(program: Command, deps: FilingRecordDeps): void {
  const family =
    program.commands.find((c) => c.name() === 'filing') ??
    describeCommand(program.command('filing').alias('declaracion'), 'help.filing.description');
  registerLeaf(family, deps, 'record');
  registerLeaf(family, deps, 'correct');
}

function registerLeaf(family: Command, deps: FilingRecordDeps, name: keyof typeof LEAVES): void {
  const { alias, parse, description, footer, recorded } = LEAVES[name];
  const leaf = describeCommand(family.command(name).alias(alias), description);
  withContext(leaf);
  withOutput(leaf);
  optionByKey(leaf, '--form <form>', 'help.filing.record.option.form', { params: { forms: FORMS.join(' | ') } });
  optionByKey(leaf, '--period <period>', 'help.filing.record.option.period');
  optionByKey(leaf, '--state <key>', 'help.filing.record.option.state');
  if (name === 'correct') {
    optionByKey(leaf, '--replaces <acuse>', 'help.filing.correct.option.replaces');
    optionByKey(leaf, '--without-effect', 'help.filing.correct.option.without_effect');
  }
  optionByKey(leaf, '--filed-on <date>', 'help.filing.record.option.filed_on');
  optionByKey(leaf, '--acuse <number>', 'help.filing.record.option.acuse');
  optionByKey(leaf, '--same-submission', 'help.filing.record.option.same_submission');
  optionByKey(leaf, '--capture-line <line>', 'help.filing.record.option.capture_line');
  optionByKey(leaf, '--payable <amount>', 'help.filing.record.option.payable');
  optionByKey(leaf, '--in-favor <amount>', 'help.filing.record.option.in_favor');
  optionByKey(leaf, '--withheld-vat <amount>', 'help.filing.record.option.withheld_vat');
  optionByKey(leaf, '--paid <amount>', 'help.filing.record.option.paid');
  optionByKey(leaf, '--paid-on <date>', 'help.filing.record.option.paid_on');
  optionByKey(leaf, '--credit <acuse:amount>', 'help.filing.record.option.credit', {
    parser: (value: string, previous: unknown) => [...((previous as string[] | undefined) ?? []), value],
  });
  optionByKey(leaf, '--dry-run', 'cli.flag.dry_run');
  // Not open to the agent: a filed return is a person's attestation, not a draft for review.
  declareRisk(leaf, {
    risk: 'escritura', agent: false,
    writes: 'filed_tax_returns + filed_tax_return_credits (one row per filed return, append-only)',
  });
  // The usage text: what the leaf does and its examples, keyed, resolved when the help is shown.
  leaf.addHelpText('after', () => `\n${t(footer)}\n`);
  leaf.action(async (opts: Opts, cmd: Command) => {
    try {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const filing = parse(opts);
      // Tenant FIRST: entity resolution is bounded by it. A write never guesses the entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const who = await resolveReviewer(ctx.tenantId, opts.user);
      const today = await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId });
      if (filing.filedOn > today) {
        throw validationFailed({ key: 'filing.record.filed_on_in_future', params: { value: filing.filedOn, today } });
      }
      if (filing.paidOn !== undefined && filing.paidOn > today) {
        throw validationFailed({ key: 'filing.record.paid_on_in_future', params: { value: filing.paidOn, today } });
      }
      const scope = entityScope(ctx.tenantId, ctx.entityId);
      const full = { ...filing, recordedBy: who.userId };
      const saved = dryRun
        ? await rehearse((c) => recordFiledReturn(scope, full, c))
        : await recordFiledReturn(scope, full);
      render(
        [{
          id: dryRun ? '' : saved.id, form: FORMS.find((x) => OBLIGATION_OF[x] === saved.obligation),
          period: saved.period, state: saved.stateCode, return_type: saved.returnType,
          ...(name === 'correct' ? { replaces: saved.replacesAcknowledgement } : {}),
          filed_on: saved.filedOn, acuse: saved.acknowledgementNumber, capture_line: saved.captureLine,
          payable: saved.amountPayable, in_favor: saved.balanceInFavor, withheld_vat: saved.withheldVatPayable, paid: saved.amountPaid, paid_on: saved.paidOn,
          credits: saved.credits.map((x) => `${x.sourceAcknowledgement}:${x.amount}`).join(' '),
          recorded_by: who.email, recorded_at: dryRun ? '' : saved.recordedAt, dry_run: dryRun,
          ...(name === 'correct' ? { credits_left_out: creditsLeftOutCell(saved.creditsLeftOut) } : {}),
        }],
        { ...opts, idField: 'id' }
      );
      const withoutEffect = saved.returnType === 'no_effect';
      const notes = withoutEffect
        ? leftWithoutEffectNotes(saved.leftWithoutEffect, saved.replacesAcknowledgement ?? '')
        : creditsLeftOutNotes(saved.creditsLeftOut, saved.replacesAcknowledgement ?? '');
      for (const note of notes) {
        process.stderr.write(deps.palette.yellow(`  ${note}\n`));
      }
      if (legible(opts)) {
        const note = dryRun
          ? t('filing.record.dry_run')
          : t(withoutEffect ? 'filing.correct.recorded_without_effect' : recorded, {
              acuse: saved.acknowledgementNumber, period: [saved.period, saved.stateCode].filter(Boolean).join(' '), replaced: saved.replacesAcknowledgement ?? '',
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
