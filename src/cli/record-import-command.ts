import * as readline from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope } from '../database/scope.js';
import { t, type TranslationKey } from '../i18n/index.js';
import { tieParams } from '../services/assets/asset-reconcile.js';
import { importRecords, type ImportContext, type RecordImport, type RecordImportResult } from '../services/record-import/engine.js';
import { terminalText } from '../utils/printable-text.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import type { Palette } from './palette.js';
import {
  abortedByUser,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveFormat,
  usageError,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// MNE-001-1267 (#1327) · THE `import` LEAF OF A MASTER FILE
//
// `customer import`, `vendor import` and `asset import` are this same leaf on
// three specs of services/record-import/engine.ts: a rehearsal, a question,
// the load.
//
// The agent is closed out of the three. `entry import` lets it in because that
// one only stages a batch a person then posts; these write master data
// directly, as `customer create`, `vendor create` and `asset create` do.
// ============================================================

export interface RecordImportDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam: answers the confirmation. */
  confirm?: (question: string) => Promise<boolean>;
}

interface Opts {
  file: string;
  entity?: string;
  tenant?: string;
  user?: string;
  yes?: boolean;
  json?: boolean;
  format?: string;
}

export function addRecordImportLeaf<Input>(
  family: Command,
  deps: RecordImportDeps,
  /** A kind whose rows are judged against the entity's own data gives a function that reads it first. */
  kind: RecordImport<Input> | ((ctx: ImportContext) => Promise<RecordImport<Input>>),
  leaf: { command: string; description: TranslationKey; file: TranslationKey; footer: TranslationKey; table: string }
): void {
  const cmd = describeCommand(family.command('import').alias('importar'), leaf.description);
  withContext(cmd);
  optionByKey(cmd, '--file <path>', leaf.file, { mandatory: true });
  optionByKey(cmd, '--dry-run', 'cli.flag.dry_run');
  optionByKey(cmd, '-y, --yes', 'cli.flag.yes');
  withOutput(cmd);
  cmd.addHelpText('after', () => `\n${t(leaf.footer)}\n`);
  declareRisk(cmd, {
    risk: 'escritura', agent: false, writes: `${leaf.table} + audit_log + migration_source_files (the file, once)`,
    remote: 'server', fileInputs: ['file'], fileOutputs: ['output'],
  });
  cmd.action(async (opts: Opts, self: Command) => {
    try {
      const { dryRun } = gateMutation(self, opts as unknown as Record<string, unknown>);
      // Tenant FIRST: under RLS a connection without it sees no legal entity.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const file = readBytes(opts.file);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const context: ImportContext = {
        scope: entityScope(ctx.tenantId, ctx.entityId),
        country: ctx.country,
        userId: reviewer.userId,
      };

      const spec = typeof kind === 'function' ? await kind(context) : kind;
      let result = await importRecords(spec, file, context, { dryRun: true });
      if (!dryRun && result.created > 0) {
        if (opts.yes !== true) {
          say(result, 'record_import.preview', spec.texts?.sameName);
          await confirmOrAbort(t('record_import.confirm', { count: result.created, entity: ctx.entityName }));
        }
        result = await importRecords(spec, file, context);
      }
      print(opts, result);
      say(result, dryRun ? 'record_import.preview' : 'record_import.done', spec.texts?.sameName);
      sayTie(result);
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });

  /** What the ledger says of the register, for a kind that has control accounts; a load that adds none may find them apart. */
  const sayTie = ({ register_tie: tie }: RecordImportResult): void => {
    if (!tie) return;
    const apart = tie.rows.filter((r) => r.difference !== '0.00');
    const text = apart.length === 0
      ? [t('assets.asset.reconcile.balanced', { date: tie.as_of, count: tie.rows.length })]
      : [
          ...apart.map((r) => t('assets.asset.reconcile.differs', tieParams(r))),
          t('assets.asset.reconcile.summary', { date: tie.as_of, count: apart.length, total: tie.rows.length }),
        ];
    for (const line of text) process.stderr.write(`${apart.length === 0 ? line : deps.palette.yellow(`⚠ ${line}`)}\n`);
  };

  const say = (
    result: RecordImportResult,
    key: 'record_import.preview' | 'record_import.done',
    sameName: TranslationKey = 'record_import.same_name'
  ): void => {
    for (const r of result.records.filter((x) => x.same_name_as !== '')) {
      const text = t(sameName, { row: r.row, number: r.same_name_as, name: terminalText(r.name) });
      process.stderr.write(`${deps.palette.yellow(`⚠ ${text}`)}\n`);
    }
    process.stderr.write(
      `${t(key, { rows: result.rows, created: result.created, already: result.already_there, sha256: result.source_sha256 })}\n`
    );
  };

  /** Asks; without a terminal, it is a no. */
  const confirmOrAbort = async (question: string): Promise<void> => {
    let ok = false;
    if (deps.confirm) {
      ok = await deps.confirm(question);
    } else if (stdin.isTTY) {
      const rl = readline.createInterface({ input: stdin, output: stdout });
      try {
        const said = await confirmarConReintento(
          (p) => rl.question(p).catch(() => null),
          deps.palette.cyan(yesNoPrompt(question))
        );
        if (said.incomprendida !== undefined) {
          process.stderr.write(`${t('bank.confirm.taken_as_no', { reason: noEntendi(said.incomprendida) })}\n`);
        }
        ok = said.si;
      } finally {
        rl.close();
      }
    }
    if (!ok) {
      throw abortedByUser(
        stdin.isTTY || deps.confirm
          ? { key: 'no_changes_ledger_untouched' }
          : { key: 'no_changes_no_terminal', params: { command: leaf.command } }
      );
    }
  };
}

function readBytes(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch {
    throw usageError({ key: 'record_import.file_unreadable', params: { file } });
  }
}

/** A person and a spreadsheet get one line per row of the file; JSON gets the whole result as one document. */
function print(opts: Opts, result: RecordImportResult): void {
  const json = !legible(opts) && ['json', 'ndjson'].includes(resolveFormat(opts));
  if (json) render([result as unknown as Row], { ...opts, idField: 'source_sha256' });
  else render(result.records as unknown as Row[], { ...opts, idField: 'number' });
}
