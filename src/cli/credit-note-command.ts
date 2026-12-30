import * as readline from 'node:readline/promises';
import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { attestEntryAsync } from '../services/accounting/posting.js';
import { resolveInvoice } from '../services/ar/invoice-service.js';
import { resolveCustomer, customerLabel } from '../services/ar/customer-service.js';
import {
  createCreditNote,
  getCreditNote,
  listCreditNotes,
  issueCreditNote,
  applyCreditNote,
  voidCreditNote,
  resolveCreditNote,
} from '../services/ar/credit-note-service.js';
import { refundCreditNote, type CreditNoteRefundResult } from '../services/ar/credit-note-refund.js';
import { unapplyCreditNote } from '../services/ar/credit-note-unapply.js';
import { resolverCuentaBancaria } from '../services/banking/bank-statement-service.js';
import { CREDIT_NOTE_TYPES, CREDIT_NOTE_STATUSES } from '../database/enums.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  gateMutation,
  render,
  withContext,
  withOutput,
  withSelection,
  withTime,
  resolveActiveEntity,
  requireExplicitEntity,
  usageError,
  blockedByState,
  abortedByUser,
  exitCodeFor,
  dateOnly as day,
  optionByKey,
  argumentByKey,
  describeCommand,
} from './kernel/index.js';
import { confirmarConReintento, yesNoPrompt } from './kernel/confirmacion.js';
import { getLanguage, t } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import { sayOwnAccount } from './trace-completion-output.js';
import { cargaDelOperador, conLlave, hashDeCarga, mirarLlave } from '../services/idempotency/idempotency-store.js';
import { returnNotices } from './inventory-command.js';

// ============================================================
// mnemosine credit-note · nota-credito
//
// Devolver, descontar y corregir: la mitad del ciclo de cobro que faltaba.
// La nota nace en borrador con folio propio (CN), se POSTEA AL EMITIR
// (DR devoluciones + DR IVA / CR CxC — el plan de póliza del tipo E) y se
// APLICA a facturas sin asiento adicional. Emitida y sin aplicar ES el
// saldo a favor del cliente.
//
// NO TIMBRA: el CFDI de egreso es del timbrado (§5), igual que en la
// factura. Y la liga fiscal manda: una nota ligada sólo se aplica a su
// factura, y una suelta no se aplica a una PPD — el servicio lo explica
// cuando se intenta.
//
// MNE-001-1308: `refund record` records the money given back on a note of a sale
// already collected; the IVA paper deducts the note in that month.
//
// MNE-001-1208: `create --return <line>=<qty>` states the units a return brings
// back to inventory; `issue` returns them at the cost they left at.
//
// MNE-001-1220: `void` undoes a note with nothing applied, whole: its entry,
// its IVA, its units and its status.
//
// MNE-001-1233: `unapply` undoes one application, so an applied note can be
// applied elsewhere or voided. It posts nothing, as `apply`.
// ============================================================

export interface CreditNoteCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba para la confirmación. */
  confirm?: (question: string) => Promise<boolean>;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
  status?: string[];
  since?: string;
  until?: string;
  yes?: boolean;
  dryRun?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

const MONEY = ['total_amount', 'subtotal', 'tax_amount', 'amount_applied', 'amount_available'];


// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// `--amount` es el SUBTOTAL del crédito y `--tax` su IVA: son dos importes,
// no uno con impuesto incluido. Ligar la nota a su factura con `--invoice` es
// lo que decide el lado fiscal; `--relates-to` es para cuando la factura
// original no vive en el sistema y sólo se tiene el UUID del CFDI.
// Prosa en inglés (idioma del nodo), datos mexicanos.
// ============================================================
const EJEMPLOS = {
  create: `
Examples:
  # A return tied to its invoice: with no --tax it takes the invoice's IVA proportion (5000.00 at 16 % -> 800.00).
  mnemosine credit-note create --type devolucion --invoice INV-2026-00042 --amount 5000.00 --memo "Devolucion de 4 piezas"
  # The same return of merchandise: 4 units of line 1 go back to inventory when the note is issued.
  mnemosine credit-note create --type devolucion --invoice INV-2026-00042 --amount 5000.00 --return 1=4
  # A discount when the original invoice is not in the system, only its CFDI.
  mnemosine credit-note create --type descuento --customer "Grupo Alameda" --amount 2500.00 --tax 400.00 --relates-to 3F2504E0-4F89-11D3-9A0C-0305E82C3301
`,
  show: `
Examples:
  # One note with its applications, its available balance and its ledger entry.
  mnemosine credit-note show CN-2026-00007
  # As JSON, for a script that reads the balance left to apply.
  mnemosine credit-note show CN-2026-00007 --json
`,
  list: `
Examples:
  # Issued notes with credit left to apply — the live customer credit.
  mnemosine credit-note list --open
  # Returns only, for one customer.
  mnemosine credit-note list --type devolucion --customer "Grupo Alameda"
`,
  issue: `
Examples:
  # Post DR returns + DR IVA / CR receivable. It does not stamp.
  mnemosine credit-note issue CN-2026-00007
  # See the entry it would post, writing nothing.
  mnemosine credit-note issue CN-2026-00007 --dry-run
`,
  apply: `
Examples:
  # Apply an issued note to one invoice; what is left stays as customer credit.
  mnemosine credit-note apply CN-2026-00007 --invoice "INV-2026-00042:5800.00"
  # Two invoices at once, run for real and rolled back, to check the arithmetic.
  mnemosine credit-note apply CN-2026-00007 --invoice "INV-2026-00042:3000.00" --invoice "INV-2026-00051:2800.00" --dry-run
  # Settled with the customer on 5 August and captured later: the invoice owes less from that day.
  mnemosine credit-note apply CN-2026-00007 --invoice "INV-2026-00042:5800.00" --date 2026-08-05
`,
} as const;

export function registerCreditNoteCommand(program: Command, deps: CreditNoteCommandDeps): void {
  const creditNote = describeCommand(program.command('credit-note').alias('nota-credito'), 'help.credit_note.description');
  // `create --type` and `list --type` name the types as a message parameter.
  const types = CREDIT_NOTE_TYPES.join(', ');

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  const writeEntityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
  };

  const confirmOrAbort = async (opts: CommonOpts, question: string): Promise<void> => {
    if (opts.yes) return;
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) {
      throw abortedByUser({ key: 'ap.payment.confirm.no_terminal', params: { question } });
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        yesNoPrompt(question)
      );
      if (veredicto.si) return;
      throw abortedByUser(
        veredicto.incomprendida !== undefined
          ? { key: 'ar.confirm.aborted', params: { reason: { key: 'confirm_answer_not_understood', params: { answer: veredicto.incomprendida } } } }
          : undefined
      );
    } finally {
      rl.close();
    }
  };

  // ---- credit-note create ------------------------------------------
  const create = describeCommand(creditNote.command('create').alias('crear'), 'help.credit_note.create.description');
  withContext(create);
  optionByKey(create, '--type <type>', 'help.credit_note.create.option.type', { params: { types }, mandatory: true });
  optionByKey(create, '--amount <amount>', 'help.credit_note.create.option.amount', { mandatory: true });
  optionByKey(create, '--tax <amount>', 'help.credit_note.create.option.tax');
  optionByKey(create, '--invoice <ref>', 'help.credit_note.create.option.invoice');
  optionByKey(create, '--customer <ref>', 'help.credit_note.create.option.customer');
  optionByKey(create, '--return <line=quantity...>', 'help.credit_note.create.option.return');
  optionByKey(create, '--relates-to <uuid>', 'help.credit_note.create.option.relates_to');
  optionByKey(create, '--date <date>', 'help.credit_note.create.option.date');
  optionByKey(create, '--memo <text>', 'help.credit_note.create.option.memo');
  optionByKey(create, '--json', 'help.credit_note.create.option.json');
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'credit_notes (draft) + credit_note_returns (the units --return states)' });
  create.addHelpText('after', EJEMPLOS.create);
  create.action(
    (
      opts: CommonOpts & {
        type: string; amount: string; tax?: string; invoice?: string;
        customer?: string; relatesTo?: string; date?: string; memo?: string; return?: string[];
      }
    ) =>
      run(async () => {
        const ctx = await writeEntityOf(opts);
        if (!opts.invoice && !opts.customer) {
          throw usageError({ key: 'ar.credit_note.create.target_missing' });
        }
        // #1513: only an invoice gives a proportion to take the VAT from; a standalone note states it.
        if (!opts.invoice && opts.tax === undefined) {
          throw usageError({ key: 'credit_note.create.tax_required' });
        }
        const returns = (opts.return ?? []).map((spec) => {
          const m = /^(\d+)=(\S+)$/.exec(spec.trim());
          if (!m) throw usageError({ key: 'inventory.return.spec_invalid', params: { spec } });
          return { line: Number(m[1]), quantity: m[2] };
        });
        const factura = opts.invoice ? await resolveInvoice(ctx.entityId, opts.invoice) : null;
        const cliente = opts.customer ? await resolveCustomer(ctx.entityId, opts.customer) : null;

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const nota = await createCreditNote(
          {
            entity_id: ctx.entityId,
            customer_id: cliente ? String(cliente.id) : undefined,
            invoice_id: factura?.id ?? null,
            relates_to_uuid: opts.relatesTo ?? null,
            type: opts.type,
            credit_date: opts.date,
            subtotal: opts.amount,
            tax_amount: opts.tax,
            reason: opts.reason ?? null,
            memo: opts.memo ?? null,
            returns,
          },
          reviewer.userId
        );

        if (opts.json) {
          render([nota as unknown as Record<string, unknown>], { json: true });
          return;
        }
        const p = deps.palette;
        process.stdout.write(
          `${p.green('✔')} ${t('ar.credit_note.create.drafted', { number: p.bold(nota.credit_note_number) })} ` +
            `${p.dim(t('ar.credit_note.create.drafted_detail', { type: nota.type, amount: nota.total_amount, currency: nota.currency_code,
              target: factura ? 'invoice' : cliente ? 'customer' : 'none', invoice: factura?.invoice_number ?? '', customer: cliente ? customerLabel(cliente) : '' }))}\n` +
            p.dim(`  ${t('ar.credit_note.create.not_posted', { issue: 'credit-note issue', apply: 'credit-note apply' })}\n`)
        );
      })
  );

  // ---- credit-note show --------------------------------------------
  const show = describeCommand(creditNote.command('show').alias('ver'), 'help.credit_note.show.description');
  argumentByKey(show, '<ref>', 'help.credit_note.show.argument.ref');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const nota = await getCreditNote(ctx.entityId, ref);
      const p = deps.palette;

      // NOTE: --format defaults to 'table', so testing its mere presence left the text
      // below unreachable; it is compared, as `receipt show` does. --fields and --quiet
      // still pick from the record.
      if (opts.json || opts.output || opts.fields || opts.quiet || (opts.format && opts.format !== 'table')) {
        render([nota as unknown as Record<string, unknown>], {
          ...opts, idField: 'credit_note_number', numeric: MONEY,
        });
        return;
      }
      const out = process.stdout;
      out.write(`\n${p.bold(nota.credit_note_number)} ${p.dim(nota.status)}  ${nota.customer_name ?? ''}\n`);
      // Subtotal and Total read the same in Spanish; the labels pad to the longest (18 at least, the English width).
      const facts: Array<[string, string | number | null | undefined]> = [
        [t('ar.credit_note.show.type'), nota.type], [t('ar.receipt.show.date'), day(nota.credit_date)],
        [t('ar.credit_note.show.credits_invoice'), nota.invoice_number], [t('ar.credit_note.show.relates_to'), nota.relates_to_uuid],
        ['Subtotal', nota.subtotal], [t('ar.invoice.show.tax'), nota.tax_amount], ['Total', `${nota.total_amount} ${nota.currency_code}`],
        [t('ar.credit_note.show.applied'), nota.amount_applied], [t('ar.credit_note.show.available'), nota.amount_available], [t('ar.credit_note.show.reason'), nota.reason],
        [t('ar.invoice.show.ledger_entry'), nota.journal_entry_number ?? p.dim(t('ar.invoice.show.not_posted', { command: 'credit-note issue' }))],
      ];
      const width = Math.max(18, ...facts.map(([label]) => label.length + 1));
      for (const [label, value] of facts) {
        if (value === null || value === undefined || value === '') continue;
        out.write(`  ${p.dim(label.padEnd(width))}${String(value)}\n`);
      }
      for (const r of nota.refunds ?? []) {
        out.write(`  ${t('ar.credit_note.show.refund', { amount: r.amount, date: r.date, entry: r.entry_number, live: r.reversed_on === null ? 'yes' : 'no', reversed: r.reversed_on ?? '' })}\n`);
      }
      out.write(`\n${p.bold(t('ar.receipt.show.applications'))} ${p.dim(`(${nota.aplicaciones.length})`)}\n`);
      if (nota.aplicaciones.length) {
        render(
          nota.aplicaciones.map((a) => ({
            invoice: a.invoice_number,
            applied: a.amount_applied,
            date: a.applied_on,
            state: t('ar.credit_note.show.application_state', { live: a.unapplied_on === null ? 'yes' : 'no', date: a.unapplied_on ?? '' }),
          })),
          { format: 'table', numeric: ['applied'] }
        );
      }
      out.write('\n');
    })
  );

  // ---- credit-note list --------------------------------------------
  const list = describeCommand(creditNote.command('list').alias('listar'), 'help.credit_note.list.description');
  withOutput(withSelection(withTime(withContext(list))));
  optionByKey(list, '--customer <ref>', 'help.credit_note.list.option.customer');
  optionByKey(list, '--type <type>', 'help.credit_note.list.option.type', { params: { types } });
  optionByKey(list, '--open', 'help.credit_note.list.option.open');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action(
    (opts: CommonOpts & { customer?: string; type?: string; open?: boolean }) =>
      run(async () => {
        const ctx = await entityOf(opts);
        for (const state of opts.status ?? []) {
          if (!(CREDIT_NOTE_STATUSES as readonly string[]).includes(state)) {
            throw usageError({ key: 'ledger.period.status_unknown', params: { value: state, statuses: CREDIT_NOTE_STATUSES.join(', ') } });
          }
        }
        const customerId = opts.customer
          ? String((await resolveCustomer(ctx.entityId, opts.customer)).id)
          : undefined;
        const { rows, total } = await listCreditNotes(ctx.entityId, {
          customerId,
          status: opts.status?.[0],
          type: opts.type,
          open: opts.open,
          limit: opts.all ? 500 : (opts.limit ?? 50),
          offset: opts.offset,
        });
        render(
          rows.map((r) => ({
            credit_note_number: r.credit_note_number,
            credit_date: day(r.credit_date),
            customer_name: r.customer_name ?? '',
            invoice_number: r.invoice_number ?? '',
            type: r.type,
            total_amount: r.total_amount,
            amount_available: r.amount_available,
            currency_code: r.currency_code,
            status: r.status,
            id: r.id,
          })),
          {
            ...opts,
            total,
            idField: 'credit_note_number',
            numeric: MONEY,
            fields:
              opts.fields ??
              'credit_note_number,credit_date,customer_name,invoice_number,type,total_amount,amount_available,status',
          }
        );
      })
  );

  // ---- credit-note issue -------------------------------------------
  const issue = describeCommand(creditNote.command('issue').alias('emitir'), 'help.credit_note.issue.description');
  argumentByKey(issue, '<ref>', 'help.credit_note.issue.argument.ref');
  withContext(issue);
  optionByKey(issue, '--json', 'help.credit_note.issue.option.json');
  declareRisk(issue, {
    risk: 'irreversible',
    llave: { sinLlave: { key: 'ar.credit_note.retry_reissues' } },
    writes: 'journal_entries + account_balances + credit_notes.status, inventory_movements (the units the note returns)',
  });
  issue.addHelpText('after', EJEMPLOS.issue);
  issue.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await writeEntityOf(opts);
      const nota = await resolveCreditNote(ctx.entityId, ref);
      const { dryRun } = gateMutation(issue, opts as Record<string, unknown>);
      const p = deps.palette;

      if (nota.status !== 'draft') {
        const params = { number: nota.credit_note_number, status: nota.status, posted: nota.journal_entry_id ? 'yes' : 'no' };
        throw blockedByState({ key: 'ar.credit_note.issue.not_draft', params });
      }

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      if (!dryRun) {
        await confirmOrAbort(
          opts,
          t('ar.credit_note.issue.confirm', { number: nota.credit_note_number, amount: new Decimal(nota.total_amount).toFixed(2), currency: nota.currency_code })
        );
      }

      const result = await issueCreditNote(ctx.entityId, nota.id, reviewer.userId, { dryRun });
      if (result.attestation && !dryRun) {
        attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
      }

      if (opts.json) {
        render([{
          credit_note_number: result.creditNoteNumber,
          entry_number: result.journalEntry?.entry_number ?? null,
          already_posted: result.alreadyPosted,
          dry_run: result.dryRun,
          ...(result.inventory ? {
            cost_entry: result.inventory.costEntry,
            return_lines: result.inventory.lines,
            inventory_recost: { entries: result.inventory.entries, drafts: result.inventory.drafts },
          } : {}),
        }], { json: true });
        return;
      }
      const entryNumber = result.journalEntry?.entry_number;
      process.stdout.write(
        (dryRun
          ? `${p.bold(t('ar.invoice.issue.would_post', { number: result.creditNoteNumber }))} ` +
            p.dim(t('ar.invoice.issue.as_entry', { entry: entryNumber ?? t('ar.invoice.issue.no_entry') }))
          : `${p.green('✔')} ${t('ar.invoice.issue.issued', { number: p.bold(result.creditNoteNumber), entry: entryNumber ?? `(${t('ar.invoice.issue.no_entry')})` })}`) +
          p.dim(
            dryRun
              ? ` · ${t('ar.credit_note.issue.nothing_written')}\n`
              : ` · ${t('ar.credit_note.issue.now_credit', { command: 'credit-note apply' })}\n`
          )
      );
      for (const n of returnNotices(result.inventory)) process.stdout.write(`  ${n}\n`);
    })
  );

  // ---- credit-note apply -------------------------------------------
  const apply = describeCommand(creditNote.command('apply').alias('aplicar'), 'help.credit_note.apply.description');
  argumentByKey(apply, '<ref>', 'help.credit_note.apply.argument.ref');
  withContext(apply);
  optionByKey(apply, '--invoice <spec...>', 'help.credit_note.apply.option.invoice');
  optionByKey(apply, '--amount <amount>', 'help.credit_note.apply.option.amount');
  optionByKey(apply, '--date <date>', 'help.credit_note.apply.option.date');
  optionByKey(apply, '--dry-run', 'help.credit_note.apply.option.dry_run');
  optionByKey(apply, '--json', 'help.credit_note.apply.option.json');
  declareRisk(apply, {
    risk: 'escritura',
    agent: false,
    writes: 'credit_note_applications + invoices.amount_due (no new ledger entry: it posted at issue)',
  });
  apply.addHelpText('after', EJEMPLOS.apply);
  apply.action(
    (ref: string, opts: CommonOpts & { invoice?: string[]; amount?: string; date?: string }) =>
      run(async () => {
        const ctx = await writeEntityOf(opts);
        const p = deps.palette;
        const specs = opts.invoice ?? [];
        if (specs.length === 0) {
          throw usageError({ key: 'ar.credit_note.apply.invoice_missing' });
        }
        const pares = specs.map((spec) => {
          const i = spec.lastIndexOf(':');
          if (i > 0 && /^[\d.]+$/.test(spec.slice(i + 1))) {
            return { ref: spec.slice(0, i), amount: spec.slice(i + 1) };
          }
          if (specs.length > 1 || !opts.amount) {
            throw usageError({ key: 'ar.credit_note.apply.no_amount', params: { spec } });
          }
          return { ref: spec, amount: opts.amount };
        });

        const nota = await resolveCreditNote(ctx.entityId, ref);
        const aplicaciones = [];
        for (const par of pares) {
          const factura = await resolveInvoice(ctx.entityId, par.ref);
          aplicaciones.push({ invoiceId: factura.id, amount: new Decimal(par.amount).toFixed(2) });
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const previo = await applyCreditNote(ctx.entityId, nota.id, aplicaciones, reviewer.userId, { dryRun: true, date: opts.date });

        if (opts.dryRun) {
          process.stdout.write(
            `${p.bold(t('ap.payment.apply.would', { payment: nota.credit_note_number }))}: ${previo.date} · ` +
              previo.documentos.map((d) => `${d.numero} ${d.saldoAnterior} → ${d.saldoNuevo}`).join(', ') +
              p.dim(` · ${t('ar.credit_note.apply.available', { before: previo.disponibleAnterior, after: previo.disponibleNuevo })}\n`)
          );
          process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
          return;
        }

        await confirmOrAbort(
          opts,
          t('ar.credit_note.apply.confirm', {
            number: nota.credit_note_number, documents: previo.documentos.map((d) => `${d.numero} (${d.saldoAnterior} → ${d.saldoNuevo})`).join(', '), entity: ctx.entityName, date: previo.date,
          })
        );

        // The day the person saw and confirmed, even if midnight passes in between.
        const result = await applyCreditNote(ctx.entityId, nota.id, aplicaciones, reviewer.userId, { date: opts.date, rehearsedOn: previo.date });

        if (opts.json) {
          render(
            result.documentos.map((d) => ({
              credit_note_number: result.creditNoteNumber,
              invoice: d.numero,
              amount_due_before: d.saldoAnterior,
              amount_due_after: d.saldoNuevo,
              invoice_status: d.estado,
              available_after: result.disponibleNuevo,
              applied_on: result.date,
              note_status: result.notaStatus,
            })),
            { json: true }
          );
          return;
        }
        process.stdout.write(
          `${p.green('✔')} ${t('ar.credit_note.apply.applied', { number: p.bold(result.creditNoteNumber) })}: ` +
            result.documentos.map((d) => `${d.numero} ${d.saldoAnterior} → ${d.saldoNuevo} (${d.estado})`).join(', ') +
            p.dim(` · ${t('ar.credit_note.apply.applied_detail', { available: result.disponibleNuevo, status: result.notaStatus })}\n`)
        );
      })
  );

  // ---- credit-note unapply (MNE-001-1233) --------------------------
  const unapply = describeCommand(creditNote.command('unapply').alias('desaplicar'), 'help.credit_note.unapply.description');
  argumentByKey(unapply, '<ref>', 'help.credit_note.unapply.argument.ref');
  withContext(unapply);
  optionByKey(unapply, '--invoice <ref>', 'help.credit_note.unapply.option.invoice', { mandatory: true });
  optionByKey(unapply, '--reason <text>', 'help.credit_note.unapply.option.reason', { mandatory: true });
  optionByKey(unapply, '--date <date>', 'help.credit_note.unapply.option.date');
  optionByKey(unapply, '--json', 'help.credit_note.unapply.option.json');
  // As `receipt unapply`. It only writes the database and --yes answers its question, so a gateway may serve it.
  declareRisk(unapply, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('ar.credit_note.unapply.key_not_needed') },
    writes: 'credit_note_applications (closure), invoices.amount_due and status, credit_notes.amount_applied and status, audit_log',
    remote: 'server',
  });
  unapply.addHelpText('after', () => `\n${t('help.credit_note.unapply.footer')}\n`);
  unapply.action((ref: string, opts: CommonOpts & { invoice: string; reason: string; date?: string }) =>
    run(async () => {
      const { dryRun } = gateMutation(unapply, opts as unknown as Record<string, unknown>);
      const ctx = await writeEntityOf(opts);
      const note = await resolveCreditNote(ctx.entityId, ref);
      const invoice = await resolveInvoice(ctx.entityId, opts.invoice);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean, date?: string) => unapplyCreditNote(
        ctx.entityId, note.id, { invoiceId: invoice.id, reason: opts.reason, date }, reviewer.userId, { dryRun: rehearse }
      );
      const said = (r: Awaited<ReturnType<typeof act>>) => ({
        note: r.creditNoteNumber, invoice: r.invoiceNumber, amount: r.amount, date: r.date, dueBefore: r.dueBefore, dueAfter: r.dueAfter,
        availableBefore: r.availableBefore, availableAfter: r.availableAfter, invoiceStatus: r.invoiceStatus, noteStatus: r.noteStatus,
      });

      // The rehearsal is the real act, rolled back; the write takes its day, so the two agree at midnight.
      const preview = await act(true, opts.date);
      if (!dryRun) await confirmOrAbort(opts, t('ar.credit_note.unapply.confirm', said(preview)));
      const result = dryRun ? preview : await act(false, preview.date);

      const p = deps.palette;
      if (opts.json) {
        render([{
          credit_note_number: result.creditNoteNumber, invoice: result.invoiceNumber, unapplied: result.amount, date: result.date,
          due_before: result.dueBefore, due_after: result.dueAfter, invoice_status: result.invoiceStatus,
          available_before: result.availableBefore, available_after: result.availableAfter, note_status: result.noteStatus,
          dry_run: dryRun,
        }], { json: true });
      } else {
        process.stdout.write(
          `${dryRun ? '' : `${p.green('✔')} `}${t('ar.credit_note.unapply.result', { mode: dryRun ? 'dry_run' : 'done', ...said(result) })}\n`
        );
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
      if (opts.idempotencyKey) process.stderr.write(p.dim(`  ${t('ar.credit_note.unapply.key_not_needed')}\n`));
    })
  );

  // ---- credit-note refund record (MNE-001-1308) ---------------------------
  // `refund` qualifies `credit-note`, as `cause` qualifies `receipt`; `record` attests money that already left.
  const refundGroup = describeCommand(creditNote.command('refund').alias('reembolso'), 'help.credit_note.refund.description');
  const refund = describeCommand(refundGroup.command('record').alias('registrar'), 'help.credit_note.refund.record.description');
  argumentByKey(refund, '<ref>', 'help.credit_note.refund.record.argument.ref');
  withContext(refund);
  optionByKey(refund, '--amount <amount>', 'help.credit_note.refund.record.option.amount');
  optionByKey(refund, '--date <date>', 'help.credit_note.refund.record.option.date');
  optionByKey(refund, '--bank <account>', 'help.credit_note.refund.record.option.bank');
  optionByKey(refund, '--dry-run', 'help.credit_note.apply.option.dry_run');
  optionByKey(refund, '--json', 'help.credit_note.apply.option.json');
  declareRisk(refund, {
    risk: 'irreversible',
    agent: false,
    llave: { scope: 'credit-note refund record' },
    remote: 'server',
    writes: 'journal_entries (DR receivable / CR bank, source credit_note_refund), audit_log',
  });
  refund.addHelpText('after', () => `\n${t('help.credit_note.refund.record.footer')}\n`);
  refund.action((ref: string, opts: CommonOpts & { amount?: string; date?: string; bank?: string }) =>
    run(async () => {
      const { dryRun } = gateMutation(refund, opts as unknown as Record<string, unknown>);
      const ctx = await writeEntityOf(opts);
      const note = await resolveCreditNote(ctx.entityId, ref);
      const bankAccountId = opts.bank ? (await resolverCuentaBancaria(ctx.entityId, opts.bank)).id : null;
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean, date?: string, account = bankAccountId, confirmed?: CreditNoteRefundResult) =>
        refundCreditNote(ctx.entityId, note.id, { amount: opts.amount, date, bankAccountId: account }, reviewer.userId, { dryRun: rehearse, ...(confirmed && { confirmed }) });
      const said = (r: Awaited<ReturnType<typeof act>>) => ({
        note: r.creditNoteNumber, amount: r.amount, currency: note.currency_code, date: r.date, before: r.availableBefore, after: r.availableAfter,
      });

      // The key is looked at first, and hashes what was typed: a retry finds the note with nothing left.
      const key = {
        scope: 'credit-note refund record', clave: opts.idempotencyKey,
        payloadHash: hashDeCarga(note.id, cargaDelOperador(opts as unknown as Record<string, unknown>)),
      };
      const hit = dryRun ? undefined : await mirarLlave<{ refund: CreditNoteRefundResult }>({ tenantId: ctx.tenantId }, key);
      let result = hit?.refund;
      let repeated = hit !== undefined;
      if (!result) {
        // The rehearsal is the real act, rolled back; the write takes its day, so the two agree at midnight, and its accounts.
        const preview = await act(true, opts.date);
        result = preview;
        sayOwnAccount(preview, deps.palette);
        if (!dryRun) {
          await confirmOrAbort(opts, t('ar.credit_note.refund.confirm', said(preview)));
          const done = await conLlave({ tenantId: ctx.tenantId, entityId: ctx.entityId }, key, async () => ({ refund: await act(false, preview.date, preview.bankAccount?.id ?? null, preview) }));
          result = done.resultado.refund;
          repeated = done.repetido;
        }
      }
      if (repeated) process.stderr.write(deps.palette.yellow(`${t('ar.credit_note.refund.idempotency_hit', { key: opts.idempotencyKey ?? '', entry: result.entryNumber })}\n`));

      const p = deps.palette;
      if (opts.json) {
        render([{
          credit_note_number: result.creditNoteNumber, refunded: result.amount, date: result.date,
          journal_entry: dryRun ? null : result.entryNumber, available_before: result.availableBefore, available_after: result.availableAfter,
          bank_account: result.bankAccount?.name ?? null, warnings: (result.warnings ?? []).map((w) => textIn(w, getLanguage())), dry_run: dryRun,
        }], { json: true });
      } else {
        const line = t('ar.credit_note.refund.result', { mode: dryRun ? 'dry_run' : 'done', entry: result.entryNumber, ...said(result) });
        process.stdout.write(`${dryRun ? '' : `${p.green('✔')} `}${line}\n`);
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
    })
  );

  // ---- credit-note void (MNE-001-1220) -----------------------------
  const voidCmd = describeCommand(creditNote.command('void').alias('anular'), 'help.credit_note.void.description');
  argumentByKey(voidCmd, '<ref>', 'help.credit_note.void.argument.ref');
  withContext(voidCmd);
  optionByKey(voidCmd, '--date <date>', 'help.credit_note.void.option.date');
  optionByKey(voidCmd, '--json', 'help.credit_note.void.option.json');
  // An undo verb: the kernel adds --reason and gateMutation requires it. It only
  // writes the database and --yes answers its question, so a gateway may serve it.
  declareRisk(voidCmd, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('ar.credit_note.void.key_not_needed') },
    writes: 'credit_notes.status, a reversing journal_entry with the IVA it moves, inventory_movements (the units the note returned), audit_log',
    remote: 'server',
  });
  voidCmd.addHelpText('after', () => `\n${t('help.credit_note.void.footer')}\n`);
  voidCmd.action((ref: string, opts: CommonOpts & { date?: string }) =>
    run(async () => {
      const { dryRun, reason } = gateMutation(voidCmd, opts as Record<string, unknown>);
      const ctx = await writeEntityOf(opts);
      const note = await resolveCreditNote(ctx.entityId, ref);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean) =>
        voidCreditNote(ctx.entityId, note.id, { reason: reason ?? '', date: opts.date }, reviewer.userId, { dryRun: rehearse });
      const mirrorOf = (r: Awaited<ReturnType<typeof act>>) => ({
        mirror: !r.mirror ? 'none' : r.mirror.posted ? 'posted' : 'standing',
        entry: r.mirror?.entryNumber ?? '',
        date: r.mirror?.date ?? '',
      });

      // The rehearsal is the real act, rolled back: what the service refuses is refused before anyone is asked.
      const preview = await act(true);
      if (!dryRun) {
        await confirmOrAbort(opts, t('ar.credit_note.void.confirm', {
          number: note.credit_note_number, amount: new Decimal(note.total_amount).toFixed(2), currency: note.currency_code, ...mirrorOf(preview),
        }));
      }
      const result = dryRun ? preview : await act(false);

      const p = deps.palette;
      if (opts.json) {
        render([{
          credit_note_number: result.creditNoteNumber,
          status: dryRun ? note.status : 'void',
          mirror_entry: result.mirror?.entryNumber ?? null,
          mirror_date: result.mirror?.date ?? null,
          mirror_posted: result.mirror?.posted ?? false,
          also_posted: result.followUps,
          dry_run: dryRun,
        }], { json: true });
      } else {
        const line = t('ar.credit_note.void.result', { mode: dryRun ? 'dry_run' : 'done', number: p.bold(result.creditNoteNumber), ...mirrorOf(result) });
        process.stdout.write(`${dryRun ? '' : `${p.green('✔')} `}${line}\n`);
        for (const e of result.followUps) {
          process.stdout.write(`  ${t('ar.credit_note.void.also_posted', { entry: e.entryNumber, date: e.date, amount: e.amount })}\n`);
        }
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
      if (opts.idempotencyKey) process.stderr.write(p.dim(`  ${t('ar.credit_note.void.key_not_needed')}\n`));
    })
  );
}
