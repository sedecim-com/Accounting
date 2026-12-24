import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { t, type TranslationKey } from '../i18n/index.js';
import {
  generate1099NecForUsPayer,
  list1099NecFilings,
  mark1099NecFiled,
  type Form1099NecFiling,
} from '../services/ap/form-1099-nec-filings.js';
import { resolveVendor } from '../services/ap/vendor-service.js';
import { recordVendorW9, W9_TAX_CLASSIFICATIONS, W9_TIN_TYPES } from '../services/ap/vendor-w9.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withLimit,
  withOutput,
} from './kernel/index.js';
import { readAll } from './user-command.js';
import type { VendorCommandDeps } from './vendor-command.js';

// ============================================================
// mnemosine vendor w9 record · vendor 1099 generate|list|mark-filed
// (MNE-001-991 part 2, #124)
//
// The doors of the 1099-NEC of a US payer: the W-9 its payee gave it, the
// forms of the year at or above the threshold in force, and the record that a
// person filed them. Services: vendor-w9.ts and form-1099-nec-filings.ts.
//
// SECURITY: there is no `--tin` and there never will be. argv is visible to
// every local account in `ps` and lands in shell history, and an SSN is the
// one number #96 keeps encrypted. The TIN comes from a pipe or, on a terminal,
// from the hidden prompt (the rule of `user create --password-stdin`, #326).
// Nothing here prints it: only its last four digits, masked by type.
//
// Only `vendor 1099 list` is the agent's: the other three write what a person
// answers for (a TIN, a return, the fact that it was filed).
// ============================================================

export interface VendorTaxFormIo {
  /** Hidden-echo prompt for a real terminal, writing to stderr; injectable for tests. */
  readSecret?: (prompt: string) => Promise<string | null>;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

interface Opts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  format?: string;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

/** The last four digits in the shape of their type: XXX-XX-XXXX or XX-XXXXXXX. */
export function maskedTin(type: string | null, last4: string | null): string {
  if (!last4) return '';
  return type === 'ein' ? `**-***${last4}` : `***-**-${last4}`;
}

function yearOf(raw: string): number {
  if (!/^\d{4}$/.test(raw.trim())) throw usageError({ key: 'ap.vendor.form_1099.year_not_a_year', params: { value: raw } });
  return Number(raw.trim());
}

const filingRow = (f: Form1099NecFiling): Record<string, unknown> => ({
  vendor_number: f.vendorNumber,
  company_name: f.vendorName,
  status: f.status,
  box_1a: f.box1a,
  tin: maskedTin(f.tinType, f.tinLast4),
  tin_status: f.tinStatus ?? '',
  backup_withholding: f.backupWithholding ?? '',
  filed_on: f.filedOn ?? '',
  receipt_id: f.receiptId ?? '',
  vendor_id: f.vendorId,
});

export async function readTin(io: VendorTaxFormIo, noPrompt: TranslationKey = 'ap.vendor.w9.record.tin_terminal'): Promise<string> {
  const stdin = io.stdin ?? process.stdin;
  if (stdin.isTTY) {
    // SECURITY: a terminal in cooked mode echoes what is typed; only the hidden prompt reads there.
    if (!io.readSecret) throw usageError({ key: noPrompt });
    const typed = await io.readSecret(`  ${t('ap.vendor.w9.record.tin_prompt')} `);
    if (typed === null) throw usageError({ key: 'ap.vendor.w9.record.tin_cancelled' });
    return typed;
  }
  return readAll(stdin);
}

export function registerVendorTaxFormLeaves(
  vendor: Command,
  deps: VendorCommandDeps & VendorTaxFormIo,
  run: (fn: () => Promise<void>) => Promise<void>,
  entityOf: (opts: Opts) => Promise<AgentContext>
): void {
  const explicit = async (opts: Opts): Promise<AgentContext> => {
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  // ---- vendor w9 record --------------------------------------------
  const w9 = describeCommand(vendor.command('w9'), 'help.vendor.w9.description');
  const record = describeCommand(w9.command('record').alias('registrar'), 'help.vendor.w9.record.description');
  argumentByKey(record, '<vendor>', 'help.vendor.w9.record.argument.vendor');
  withContext(record);
  optionByKey(record, '--tin-type <type>', 'help.vendor.w9.record.option.tin_type', { mandatory: true, params: { types: W9_TIN_TYPES.join(' | ') } });
  optionByKey(record, '--received-on <date>', 'help.vendor.w9.record.option.received_on', { mandatory: true });
  optionByKey(record, '--classification <class>', 'help.vendor.w9.record.option.classification', {
    mandatory: true, params: { classes: W9_TAX_CLASSIFICATIONS.join(', ') },
  });
  optionByKey(record, '--exempt-payee-code <n>', 'help.vendor.w9.record.option.exempt_payee_code');
  optionByKey(record, '--reason <text>', 'help.vendor.w9.record.option.reason');
  optionByKey(record, '--json', 'help.vendor.w9.record.option.json');
  declareRisk(record, { risk: 'escritura', agent: false, writes: 'vendors.tin_encrypted/w9_*' });
  record.addHelpText('after', () => `\n${t('help.vendor.w9.record.footer')}\n`);
  record.action(
    (ref: string, opts: Opts & { tinType: string; receivedOn: string; classification: string; exemptPayeeCode?: string; reason?: string }) =>
      run(async () => {
        const code = opts.exemptPayeeCode;
        if (code !== undefined && !/^\d{1,2}$/.test(code.trim())) {
          throw usageError({ key: 'ap.vendor.w9.record.exempt_code_not_a_number', params: { value: code } });
        }
        const ctx = await explicit(opts);
        const target = await resolveVendor(ctx.entityId, ref);
        const tin = await readTin(deps);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const { vendor: updated } = await recordVendorW9(
          target.id,
          entityScope(ctx.tenantId, ctx.entityId),
          {
            tinType: opts.tinType, tin, receivedOn: opts.receivedOn, taxClassification: opts.classification,
            exemptPayeeCode: code === undefined ? null : Number(code),
          },
          { userId: reviewer.userId, reason: opts.reason ?? null }
        );
        const type = String(updated.tax_id_type);
        const last4 = (updated.tin_last4 as string | null) ?? ((updated.tax_id as string | null) ?? '').slice(-4);
        const receipt = {
          vendor_number: updated.vendor_number, company_name: updated.company_name,
          tin_type: type, tin: maskedTin(type, last4),
          w9_received_on: opts.receivedOn.trim(), w9_tax_classification: updated.w9_tax_classification,
          w9_exempt_payee_code: updated.w9_exempt_payee_code ?? null, id: updated.id,
        };
        if (opts.json) {
          render([receipt], { json: true });
          return;
        }
        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ap.vendor.w9.record.done', {
            vendor: deps.palette.bold(`${String(updated.vendor_number)} ${String(updated.company_name)}`),
            date: receipt.w9_received_on, type: type.toUpperCase(), tin: receipt.tin,
            classification: String(updated.w9_tax_classification),
          })}\n`
        );
      })
  );

  // ---- vendor 1099 generate | list | mark-filed --------------------
  // A key segment cannot start with a digit, so the keys of `1099` are named form_1099.
  const nec = describeCommand(vendor.command('1099'), 'help.vendor.form_1099.description');

  const generate = describeCommand(nec.command('generate').alias('generar'), 'help.vendor.form_1099.generate.description');
  withOutput(withContext(generate));
  optionByKey(generate, '--year <yyyy>', 'help.vendor.form_1099.generate.option.year', { mandatory: true });
  declareRisk(generate, { risk: 'escritura', agent: false, writes: 'tax_form_filings' });
  generate.addHelpText('after', () => `\n${t('help.vendor.form_1099.generate.footer')}\n`);
  generate.action((opts: Opts & { year: string }) =>
    run(async () => {
      const year = yearOf(opts.year);
      const ctx = await explicit(opts);
      const scope = entityScope(ctx.tenantId, ctx.entityId);
      const result = await generate1099NecForUsPayer(scope, year);
      if (opts.json) {
        render([result as unknown as Record<string, unknown>], { json: true });
        return;
      }
      const rows = await list1099NecFilings(scope, year);
      render(rows.map(filingRow), { ...opts, idField: 'vendor_number' });
      const p = deps.palette;
      process.stderr.write(p.dim(`  ${t('ap.vendor.form_1099.generate.summary', {
        year: String(year),
        threshold: new Decimal(result.threshold).toFixed(2),
        ready: result.generated.filter((g) => g.status === 'ready').length,
        draft: result.generated.filter((g) => g.status === 'draft').length,
      })}\n`));
      const changed = result.locked.filter((l) => l.changed).length;
      if (changed > 0) process.stderr.write(p.yellow(`  ${t('ap.vendor.form_1099.generate.locked_changed', { count: changed })}\n`));
      if (result.withdrawn.length > 0) {
        process.stderr.write(p.yellow(`  ${t('ap.vendor.form_1099.generate.withdrawn', { count: result.withdrawn.length })}\n`));
      }
      const excluded = result.excluded.reduce((n, x) => n + x.count, 0);
      if (excluded > 0) process.stderr.write(p.yellow(`  ${t('ap.vendor.form_1099.generate.excluded', { count: excluded })}\n`));
    })
  );

  const list = describeCommand(nec.command('list').alias('listar'), 'help.vendor.form_1099.list.description');
  withOutput(withLimit(withContext(list)));
  optionByKey(list, '--year <yyyy>', 'help.vendor.form_1099.list.option.year', { mandatory: true });
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', () => `\n${t('help.vendor.form_1099.list.footer')}\n`);
  list.action((opts: Opts & { year: string; limit?: number }) =>
    run(async () => {
      const year = yearOf(opts.year);
      const ctx = await entityOf(opts);
      // One form per vendor of the year: read whole, cut here, the total always reported.
      const rows = await list1099NecFilings(entityScope(ctx.tenantId, ctx.entityId), year);
      const shown = opts.limit === undefined ? rows : rows.slice(0, opts.limit);
      render(shown.map(filingRow), { ...opts, total: rows.length, idField: 'vendor_number' });
    })
  );

  const mark = describeCommand(nec.command('mark-filed').alias('marcar-presentado'), 'help.vendor.form_1099.mark_filed.description');
  argumentByKey(mark, '[vendor]', 'help.vendor.form_1099.mark_filed.argument.vendor');
  withContext(mark);
  optionByKey(mark, '--all-ready', 'help.vendor.form_1099.mark_filed.option.all_ready');
  optionByKey(mark, '--year <yyyy>', 'help.vendor.form_1099.mark_filed.option.year', { mandatory: true });
  optionByKey(mark, '--filed-on <date>', 'help.vendor.form_1099.mark_filed.option.filed_on', { mandatory: true });
  optionByKey(mark, '--receipt-id <id>', 'help.vendor.form_1099.mark_filed.option.receipt_id');
  optionByKey(mark, '--reason <text>', 'help.vendor.form_1099.mark_filed.option.reason');
  optionByKey(mark, '--json', 'help.vendor.form_1099.mark_filed.option.json');
  declareRisk(mark, { risk: 'escritura', agent: false, writes: 'tax_form_filings.status' });
  mark.addHelpText('after', () => `\n${t('help.vendor.form_1099.mark_filed.footer')}\n`);
  mark.action(
    (ref: string | undefined, opts: Opts & { allReady?: boolean; year: string; filedOn: string; receiptId?: string; reason?: string }) =>
      run(async () => {
        if ((ref === undefined) === (opts.allReady !== true)) throw usageError({ key: 'ap.vendor.form_1099.mark_filed.one_or_all' });
        const year = yearOf(opts.year);
        const ctx = await explicit(opts);
        const vendorId = ref === undefined ? null : (await resolveVendor(ctx.entityId, ref)).id;
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const { marked, leftDraft } = await mark1099NecFiled(
          entityScope(ctx.tenantId, ctx.entityId), year, vendorId,
          { filedOn: opts.filedOn, receiptId: opts.receiptId ?? null },
          { userId: reviewer.userId, reason: opts.reason ?? null }
        );
        if (opts.json) {
          render(marked.map(filingRow), { json: true });
          return;
        }
        process.stdout.write(`${deps.palette.green('✔')} ${t('ap.vendor.form_1099.mark_filed.done', {
          count: marked.length, year: String(year), date: opts.filedOn.trim(),
        })}\n`);
        for (const f of marked) process.stdout.write(`  ${f.vendorNumber} ${f.vendorName}  ${f.box1a}\n`);
        if (leftDraft > 0) {
          process.stderr.write(deps.palette.yellow(`  ${t('ap.vendor.form_1099.mark_filed.left_draft', { count: leftDraft, year: String(year) })}\n`));
        }
      })
  );
}
