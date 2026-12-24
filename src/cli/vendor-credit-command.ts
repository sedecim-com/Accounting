import * as readline from 'node:readline/promises';
import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { t } from '../i18n/index.js';
import { attestEntryAsync } from '../services/accounting/posting.js';
import { resolveBill } from '../services/ap/bill-service.js';
import { unapplyReceivedCreditNote } from '../services/ap/vendor-credit-unapply.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import {
  abortedByUser,
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  optionByKey,
  render,
  requireExplicitEntity,
  withContext,
} from './kernel/index.js';
import type { Palette } from './palette.js';

// ============================================================
// mnemosine vendor-credit (its Spanish alias is set where it registers)
//
// A received credit note (a vendor's CFDI type E) is posted by the inbox
// against the one bill it names (`postReceivedCreditNote`). This family is
// the way back: `unapply` (MNE-001-1000, #1079) is the twin of `payment
// unapply`, a new dated event with a reason. The other rows of the catalogue
// (create, list, apply) are not built.
// ============================================================

export interface VendorCreditCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam for the confirmation. */
  confirm?: (question: string) => Promise<boolean>;
}

interface UnapplyOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  idempotencyKey?: string;
  bill: string;
  reason: string;
  date?: string;
}

export function registerVendorCreditCommand(program: Command, deps: VendorCreditCommandDeps): void {
  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const ask = async (question: string): Promise<void> => {
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) throw abortedByUser({ key: 'ap.vendor_credit.unapply.no_terminal' });
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const verdict = await confirmarConReintento((p) => rl.question(p).catch(() => null), yesNoPrompt(question));
      if (verdict.si) return;
      throw abortedByUser(verdict.incomprendida !== undefined ? { key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(verdict.incomprendida) } } : undefined);
    } finally {
      rl.close();
    }
  };

  const family = describeCommand(
    program.command('vendor-credit').alias('nota-credito-proveedor'),
    'help.vendor_credit.description'
  );

  // ---- vendor-credit unapply (MNE-001-1000) ------------------------
  const unapply = describeCommand(family.command('unapply').alias('desaplicar'), 'help.vendor_credit.unapply.description');
  argumentByKey(unapply, '<note>', 'help.vendor_credit.unapply.argument.note');
  optionByKey(unapply, '--bill <ref>', 'help.vendor_credit.unapply.option.bill', { mandatory: true });
  optionByKey(unapply, '--reason <text>', 'help.vendor_credit.unapply.option.reason', { mandatory: true });
  optionByKey(unapply, '--date <date>', 'help.vendor_credit.unapply.option.date');
  optionByKey(unapply, '--json', 'help.vendor_credit.unapply.option.json');
  withContext(unapply);
  // It posts to the ledger, so the agent does not run it. It only writes the
  // database and --yes answers its question, so a gateway may serve it.
  declareRisk(unapply, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('ap.vendor_credit.unapply.key_not_needed') },
    writes: 'bills.amount_due and status, vendor_payments.status of the balance the note left, a reversing journal_entry, audit_log',
    remote: 'server',
  });
  unapply.addHelpText('after', () => `\n${t('help.vendor_credit.unapply.footer')}\n`);
  unapply.action((note: string, opts: UnapplyOpts) =>
    run(async () => {
      const { dryRun } = gateMutation(unapply, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const bill = await resolveBill(ctx.entityId, opts.bill);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean) => unapplyReceivedCreditNote(
        ctx.entityId, { note, billId: bill.id, reason: opts.reason, date: opts.date }, reviewer.userId, { dryRun: rehearse }
      );

      // The rehearsal is the real act, rolled back: what the service refuses is refused before anyone is asked.
      const preview = await act(true);
      if (!opts.json) {
        process.stderr.write(p.dim(`\n${t('ap.bill.approve.entry_title', { entry: preview.mirror.entryNumber, date: preview.mirror.date })}\n`));
        render(
          preview.mirrorLines.map((l) => ({ account: l.account_code, name: l.account_name, debit: l.debit_amount ?? '', credit: l.credit_amount ?? '' })),
          { format: 'table', numeric: ['debit', 'credit'] }
        );
      }
      if (!dryRun && !opts.yes) {
        await ask(t('ap.vendor_credit.unapply.confirm', {
          note: preview.note, bill: preview.billNumber, date: preview.mirror.date,
          amount: preview.amount, before: preview.dueBefore, after: preview.dueAfter,
          credit: preview.credit?.number ?? 'none', creditAmount: preview.credit?.amount ?? '0.00',
        }));
      }

      const result = dryRun ? preview : await act(false);
      if (!dryRun) attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
      if (opts.json) {
        render([{
          note: result.note, bill: result.billNumber, unapplied: result.amount,
          credit_reversed: result.credit?.number ?? null, credit_amount: result.credit?.amount ?? null,
          due_before: result.dueBefore, due_after: result.dueAfter, status: result.status, pre_registration: result.preRegistrationId,
          mirror_entry: dryRun ? null : result.mirror.entryNumber, mirror_date: result.mirror.date,
          mirror_lines: result.mirrorLines, dry_run: dryRun,
        }], { json: true });
      } else {
        const line = t('ap.vendor_credit.unapply.result', {
          mode: dryRun ? 'dry_run' : 'done', note: result.note, bill: p.bold(result.billNumber),
          before: result.dueBefore, after: result.dueAfter, entry: result.mirror.entryNumber, date: result.mirror.date,
          credit: result.credit?.number ?? 'none', creditAmount: result.credit?.amount ?? '0.00',
        });
        process.stdout.write(`${dryRun ? '' : `${p.green('✔')} `}${line}\n`);
        if (!dryRun && result.preRegistrationId) {
          process.stderr.write(p.dim(`  ${t('ap.vendor_credit.unapply.post_again', { id: result.preRegistrationId })}\n`));
        }
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.vendor_credit.unapply.dry_run')}\n`));
      if (opts.idempotencyKey) process.stderr.write(p.dim(`  ${t('ap.vendor_credit.unapply.key_not_needed')}\n`));
    })
  );
}
