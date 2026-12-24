import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { t, type MessageParams, type TranslationKey } from '../i18n/index.js';
import { resolveJournalEntry } from '../services/accounting/journal-entry-service.js';
import { resolverCuentaBancaria } from '../services/banking/bank-statement-service.js';
import {
  ENTRY_TRACE_METHODS, recordEntryTrace, type EntryTraceField, type EntryTraceInput, type EntryTraceMethod,
  type EntryTraceResult,
} from '../services/payments/entry-trace-service.js';
import {
  argumentByKey, declareRisk, describeCommand, gateMutation, optionByKey, render, usageError, withContext,
} from './kernel/index.js';
import type { Palette } from './palette.js';

// ---- entry trace record (MNE-001-595, #612) --------------------------
//
// The trace of an entry that moved the bank with no payment registered,
// recorded once from its evidence and posting nothing: money out, money in, a
// transfer between own accounts, another currency or another means of payment
// (see entry-trace-service.ts). `trace record` as on `payment` and `receipt`;
// the destination flags are `payment create`'s spellings and the payer's are
// `receipt trace record`'s.
interface TraceOpts {
  entity?: string;
  user?: string;
  bank: string;
  method: string;
  toAccount?: string;
  toBank?: string;
  toForeignBank?: string;
  toOwnAccount?: string;
  payerBank?: string;
  payerForeignBank?: string;
  payerAccount?: string;
  checkNumber?: string;
  satMethod?: string;
  currency?: string;
  exchangeRate?: string;
  foreignAmount?: string;
  beneficiary?: string;
  beneficiaryRfc?: string;
  reason?: string;
  json?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

const listed = (fields: EntryTraceField[]): string => fields.map((f) => `${f.flag} ${f.shown}`).join(', ');

/** The result on stdout (or `--json`), then the period and archived-file lines on stderr. */
function writeEntryTrace(r: EntryTraceResult, opts: { dryRun: boolean; json?: boolean; palette: Palette }): void {
  const p = opts.palette;
  const recorded = r.outcome === 'recorded';
  if (opts.json) {
    render([{
      entry_number: r.entryNumber, outcome: r.outcome, method: r.method,
      recorded: Object.fromEntries(r.fields.map((f) => [f.column, f.shown])),
      period: r.period, period_status: r.periodStatus, archived_voucher_files: r.archivedVoucherFiles, dry_run: opts.dryRun,
    }], { json: true });
  } else if (!recorded) {
    process.stdout.write(`${t('entry.trace.unchanged', { number: r.entryNumber })}\n`);
  } else {
    process.stdout.write(opts.dryRun
      ? `${p.bold(t('entry.trace.would_record', { number: r.entryNumber, fields: listed(r.fields) }))}\n`
      : `${p.green('✔')} ${t('entry.trace.recorded', { number: r.entryNumber, fields: listed(r.fields) })}\n`);
  }
  // A closed month is said, not refused: its file is asked for after the close.
  if (recorded && r.periodStatus !== null && r.periodStatus !== 'open') {
    process.stderr.write(p.yellow(`${t('payment.trace.period_not_open', { period: r.period, status: r.periodStatus })}\n`));
  }
  if (recorded && r.archivedVoucherFiles > 0) {
    process.stderr.write(p.yellow(`${t('payment.trace.archived_files', { count: r.archivedVoucherFiles, period: r.period })}\n`));
  }
  if (opts.dryRun) process.stderr.write(p.dim(`${t('entry.trace.dry_run')}\n`));
}

export function registerEntryTraceRecord(
  entry: Command,
  k: {
    run: (fn: () => Promise<void>) => Promise<void>;
    writeEntityOf: (opts: { entity?: string }) => Promise<{ entityId: string; tenantId: string }>;
    confirmOrAbort: (opts: { yes?: boolean }, question: { readonly key: TranslationKey; readonly params: MessageParams }) => Promise<void>;
    palette: Palette;
  }
): void {
  const trace = describeCommand(entry.command('trace').alias('rastro'), 'help.entry.trace.description');
  const record = describeCommand(trace.command('record').alias('registrar'), 'help.entry.trace.record.description');
  argumentByKey(record, '<entry>', 'help.entry.trace.record.argument.entry');
  withContext(record);
  optionByKey(record, '--bank <account>', 'help.entry.trace.record.option.bank', { mandatory: true });
  optionByKey(record, '--method <method>', 'help.entry.trace.record.option.method', { mandatory: true });
  optionByKey(record, '--to-account <number>', 'help.entry.trace.record.option.to_account');
  optionByKey(record, '--to-bank <code>', 'help.entry.trace.record.option.to_bank');
  optionByKey(record, '--to-foreign-bank <name>', 'help.entry.trace.record.option.to_foreign_bank');
  optionByKey(record, '--to-own-account <ref>', 'help.entry.trace.record.option.to_own_account');
  optionByKey(record, '--payer-bank <code>', 'help.entry.trace.record.option.payer_bank');
  optionByKey(record, '--payer-foreign-bank <name>', 'help.entry.trace.record.option.payer_foreign_bank');
  optionByKey(record, '--payer-account <number>', 'help.entry.trace.record.option.payer_account');
  optionByKey(record, '--check-number <number>', 'help.entry.trace.record.option.check_number');
  optionByKey(record, '--sat-method <code>', 'help.entry.trace.record.option.sat_method');
  optionByKey(record, '--currency <code>', 'help.entry.trace.record.option.currency');
  optionByKey(record, '--exchange-rate <rate>', 'help.entry.trace.record.option.exchange_rate');
  optionByKey(record, '--foreign-amount <amount>', 'help.entry.trace.record.option.foreign_amount');
  optionByKey(record, '--beneficiary <name>', 'help.entry.trace.record.option.beneficiary');
  optionByKey(record, '--beneficiary-rfc <rfc>', 'help.entry.trace.record.option.beneficiary_rfc');
  // `record` is not an undo verb, so the kernel does not inject --reason: the leaf declares it.
  optionByKey(record, '--reason <text>', 'cli.flag.reason');
  optionByKey(record, '--json', 'help.entry.trace.record.option.json');
  declareRisk(record, {
    risk: 'irreversible',
    llave: { innecesaria: t('entry.trace.key_unneeded') },
    agent: false,
    writes: 'journal_entry_payment_traces: one insert-only row per entry; no journal entry is written',
    remote: 'server',
  });
  record.addHelpText('after', () => `\n${t('help.entry.trace.record.footer')}\n`);
  record.action((ref: string, opts: TraceOpts) =>
    k.run(async () => {
      if (!(ENTRY_TRACE_METHODS as readonly string[]).includes(opts.method)) throw usageError({ key: 'entry.trace.method' });
      const method = opts.method as EntryTraceMethod;
      const { dryRun, reason } = gateMutation(record, opts as unknown as Record<string, unknown>);
      if (!reason?.trim() && !dryRun) throw usageError({ key: 'entry.trace.reason_required' });
      const ctx = await k.writeEntityOf(opts);
      const target = await resolveJournalEntry(ctx.entityId, ref);
      const bank = await resolverCuentaBancaria(ctx.entityId, opts.bank.trim());
      const own = opts.toOwnAccount?.trim();
      const input: EntryTraceInput = {
        bankAccountId: bank.id, method, checkNumber: opts.checkNumber,
        toAccount: opts.toAccount, toBank: opts.toBank, toForeignBank: opts.toForeignBank,
        toOwnAccountId: own ? (await resolverCuentaBancaria(ctx.entityId, own)).id : undefined,
        payerAccount: opts.payerAccount, payerBank: opts.payerBank, payerForeignBank: opts.payerForeignBank,
        satMethod: opts.satMethod, currency: opts.currency, exchangeRate: opts.exchangeRate, foreignAmount: opts.foreignAmount,
        beneficiary: opts.beneficiary, beneficiaryRfc: opts.beneficiaryRfc,
      };
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const why = reason?.trim() ?? '';

      const preview = await recordEntryTrace(ctx.entityId, target.id, input, why, reviewer.userId, { dryRun: true });
      let result = preview;
      if (!dryRun && preview.outcome === 'recorded') {
        await k.confirmOrAbort(opts, { key: 'entry.trace.confirm', params: { number: preview.entryNumber, fields: listed(preview.fields) } });
        result = await recordEntryTrace(ctx.entityId, target.id, input, why, reviewer.userId);
      }
      writeEntryTrace(result, { dryRun, json: opts.json, palette: k.palette });
    })
  );
}
