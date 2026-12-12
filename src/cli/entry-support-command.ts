import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { resolvePeriod } from '../services/accounting/fiscal-calendar-service.js';
import { resolveJournalEntry } from '../services/accounting/journal-entry-service.js';
import {
  addEntrySupport,
  listEntriesWithoutSupport,
  listEntrySupports,
} from '../services/accounting/entry-support-service.js';
import { t, type MessageParams, type TranslationKey } from '../i18n/index.js';
import type { Palette } from './palette.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  optionByKey,
  render,
  usageError,
  withContext,
  withLimit,
  withOutput,
  type ExitCodeValue,
} from './kernel/index.js';

// ============================================================
// mnemosine entry support (MNE-001-875, #1068)
//
// `add` links a CFDI this entity holds to an entry, posted or not, and the
// Anexo 24 journal file declares it as the entry's CompNal; `list` shows the
// links and, with --missing, the posted hand entries with none. The service
// (entry-support-service.ts) says what is refused and why.
//
// `add` is irreversible and not the agent's: the link goes straight to what
// the SAT file declares, not to a review queue, and no leaf removes it yet.
// Both leaves run on the server: they read and write the database only.
// ============================================================

interface Opts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  cfdi?: string;
  missing?: boolean;
  period?: string;
  entry?: string;
  format?: string;
  fields?: string | boolean;
  output?: string;
  quiet?: boolean;
  limit?: number;
}

export interface EntrySupportKernel {
  run: (fn: () => Promise<ExitCodeValue | void>) => Promise<void>;
  entityOf: (opts: Opts) => Promise<{ tenantId: string; entityId: string; entityName: string }>;
  announceTarget: (opts: Opts, ctx: { entityName: string }) => void;
  confirmOrAbort: (opts: Opts, question: { key: TranslationKey; params: MessageParams }) => Promise<void>;
  palette: Palette;
}


export function registerEntrySupportCommands(entry: Command, k: EntrySupportKernel): void {
  const support = describeCommand(entry.command('support').alias('soporte'), 'help.entry.support.description');

  // ---- entry support add ---------------------------------------------
  const add = describeCommand(support.command('add').alias('agregar'), 'help.entry.support.add.description');
  argumentByKey(add, '<entry>', 'help.entry.support.add.argument.entry');
  withContext(add);
  optionByKey(add, '--cfdi <uuid>', 'help.entry.support.add.option.cfdi');
  optionByKey(add, '--json', 'help.entry.support.add.option.json');
  declareRisk(add, {
    risk: 'irreversible',
    llave: { innecesaria: t('entry_support.key_unneeded') },
    agent: false,
    writes: 'journal_entry_supports: one row linking the entry to a CFDI this entity holds',
    remote: 'server',
  });
  add.addHelpText('after', () => `\n${t('help.entry.support.add.footer')}\n`);
  add.action((ref: string, opts: Opts) =>
    k.run(async () => {
      if ((opts.cfdi ?? '').trim() === '') throw usageError({ key: 'entry_support.cfdi_required' });
      const ctx = await k.entityOf(opts);
      k.announceTarget(opts, ctx);
      const { dryRun } = gateMutation(add, opts as unknown as Record<string, unknown>);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const cfdi = opts.cfdi as string;

      const preview = await addEntrySupport(ctx.entityId, ref, cfdi, reviewer.userId, { dryRun: true });
      const params = {
        entry: preview.entryNumber,
        uuid: preview.cfdiUuid,
        rfc: preview.counterpartyRfc,
        total: preview.total,
        currency: preview.currencyCode,
      };
      let result = preview;
      if (!dryRun && preview.added) {
        await k.confirmOrAbort(opts, { key: 'entry_support.question', params });
        result = await addEntrySupport(ctx.entityId, ref, cfdi, reviewer.userId);
      }
      if (opts.json) {
        render([{ ...result }], { json: true });
        return;
      }
      const key: TranslationKey = !result.added
        ? 'entry_support.already'
        : dryRun
          ? 'entry_support.would_add'
          : 'entry_support.added';
      process.stdout.write(`${result.added && !dryRun ? `${k.palette.green('✔')} ` : ''}${t(key, params)}\n`);
    })
  );

  // ---- entry support list --------------------------------------------
  const list = describeCommand(support.command('list').alias('listar'), 'help.entry.support.list.description');
  withLimit(withOutput(withContext(list)));
  optionByKey(list, '--missing', 'help.entry.support.list.option.missing');
  optionByKey(list, '--period <expr>', 'help.entry.support.list.option.period');
  optionByKey(list, '--entry <number>', 'help.entry.support.list.option.entry');
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.entry.support.list.footer')}\n`);
  list.action((opts: Opts) =>
    k.run(async () => {
      if (opts.missing && opts.entry !== undefined) {
        throw usageError({ key: 'entry_support.missing_with_entry' });
      }
      const capped = (rows: readonly object[]): Record<string, unknown>[] =>
        (opts.limit !== undefined ? rows.slice(0, opts.limit) : rows) as Record<string, unknown>[];
      const ctx = await k.entityOf(opts);
      const period = opts.period ? await resolvePeriod(ctx.entityId, opts.period) : undefined;
      const fiscalPeriodId = period?.id;
      if (opts.missing) {
        const rows = await listEntriesWithoutSupport(ctx.entityId, { fiscalPeriodId });
        render(capped(rows), { ...opts, total: rows.length, idField: 'entry_number', numeric: ['total_debits'] });
        return;
      }
      const entryId = opts.entry !== undefined ? (await resolveJournalEntry(ctx.entityId, opts.entry)).id : undefined;
      const rows = await listEntrySupports(ctx.entityId, { entryId, fiscalPeriodId });
      render(capped(rows), { ...opts, total: rows.length, idField: 'entry_number', numeric: ['total'] });
    })
  );
}
