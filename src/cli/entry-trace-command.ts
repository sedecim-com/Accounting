import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { t } from '../i18n/index.js';
import { resolveJournalEntry } from '../services/accounting/journal-entry-service.js';
import { resolverCuentaBancaria } from '../services/banking/bank-statement-service.js';
import {
  recordEntryTrace, type EntryTraceField, type EntryTraceInput, type EntryTraceResult,
} from '../services/payments/entry-trace-service.js';
import {
  argumentByKey, declareRisk, describeCommand, gateMutation, optionByKey, render, usageError, withContext,
} from './kernel/index.js';
import type { Palette } from './palette.js';

// ---- entry trace record (MNE-001-595, #612) --------------------------
//
// The trace of a typed bank entry, recorded once from its evidence: the bank
// account, the transfer's destination or the cheque's number, and the
// beneficiary with their RFC, posting nothing (see entry-trace-service.ts).
// `trace record` as on `payment` and `receipt`; the destination flags are
// `payment create`'s own spellings.
const EXAMPLES = `
Examples:
  # A purchase paid by SPEI and typed as an entry: give it the transfer from its CEP.
  mnemosine entry trace record JE-2025-00012 --bank "Operativa BBVA" --method transfer --to-account 014180000000002228 --to-bank 014 --beneficiary "Equipos Sinteticos SA de CV" --beneficiary-rfc ESI010101AB1 --reason "CEP of the SPEI"
  # A cheque: its number; our bank account gives the issuing bank and the origin account.
  mnemosine entry trace record JE-2025-00013 --bank "Operativa BBVA" --method check --check-number 000123 --beneficiary "Equipos Sinteticos SA de CV" --beneficiary-rfc ESI010101AB1 --dry-run
`;

interface TraceOpts {
  entity?: string;
  user?: string;
  bank: string;
  method: string;
  toAccount?: string;
  toBank?: string;
  toForeignBank?: string;
  checkNumber?: string;
  beneficiary: string;
  beneficiaryRfc: string;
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
    confirmOrAbort: (opts: { yes?: boolean }, question: string) => Promise<void>;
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
  optionByKey(record, '--check-number <number>', 'help.entry.trace.record.option.check_number');
  optionByKey(record, '--beneficiary <name>', 'help.entry.trace.record.option.beneficiary', { mandatory: true });
  optionByKey(record, '--beneficiary-rfc <rfc>', 'help.entry.trace.record.option.beneficiary_rfc', { mandatory: true });
  // `record` is not an undo verb, so the kernel does not inject --reason: the leaf declares it.
  optionByKey(record, '--reason <text>', 'cli.flag.reason');
  optionByKey(record, '--json', 'help.entry.trace.record.option.json');
  declareRisk(record, {
    risk: 'irreversible',
    llave: { innecesaria: 'one trace per entry: a repeat with the same values finds it and reports it unchanged' },
    agent: false,
    writes: 'journal_entry_payment_traces: one insert-only row per entry; no journal entry is written',
  });
  record.addHelpText('after', EXAMPLES);
  record.action((ref: string, opts: TraceOpts) =>
    k.run(async () => {
      const method = opts.method;
      if (method !== 'transfer' && method !== 'check') throw usageError({ key: 'entry.trace.method' });
      const { dryRun, reason } = gateMutation(record, opts as unknown as Record<string, unknown>);
      if (!reason?.trim() && !dryRun) throw usageError({ key: 'entry.trace.reason_required' });
      const ctx = await k.writeEntityOf(opts);
      const target = await resolveJournalEntry(ctx.entityId, ref);
      const bank = await resolverCuentaBancaria(ctx.entityId, opts.bank.trim());
      const input: EntryTraceInput = {
        bankAccountId: bank.id, method, checkNumber: opts.checkNumber,
        toAccount: opts.toAccount, toBank: opts.toBank, toForeignBank: opts.toForeignBank,
        beneficiary: opts.beneficiary, beneficiaryRfc: opts.beneficiaryRfc,
      };
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const why = reason?.trim() ?? '';

      const preview = await recordEntryTrace(ctx.entityId, target.id, input, why, reviewer.userId, { dryRun: true });
      let result = preview;
      if (!dryRun && preview.outcome === 'recorded') {
        await k.confirmOrAbort(opts, t('entry.trace.confirm', { number: preview.entryNumber, fields: listed(preview.fields) }));
        result = await recordEntryTrace(ctx.entityId, target.id, input, why, reviewer.userId);
      }
      writeEntryTrace(result, { dryRun, json: opts.json, palette: k.palette });
    })
  );
}
