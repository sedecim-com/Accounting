import * as readline from 'node:readline/promises';
import { getPolicy } from '../services/policy/policy-service.js';
import { todayFor } from '../services/policy/today.js';
import { toCalendarDate } from '../utils/calendar-date.js';
import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { JournalEntryStatus, type JournalEntry } from '../types/index.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { explainEntry } from '../ai/explain-service.js';
import {
  listJournalEntries,
  getJournalEntryDetail,
  resolveJournalEntry,
  createDraftEntry,
  checkExistingEntry,
  checkDraftDocument,
  parseEntryDocument,
  parseLineFlag,
  previewEntryPosting,
  updateDraftEntry,
  listEntriesWithLines,
  MANUAL_ENTRY_TYPES,
  ENTRY_TYPES,
  ENTRY_STATUSES,
  type DraftLineInput,
  type DraftPatch,
  type EntryCheckResult,
  type JournalEntryLineWithAccount,
} from '../services/accounting/journal-entry-service.js';
import {
  parseImportFile,
  stageEntryImport,
  IMPORT_LAYOUTS,
} from '../services/accounting/entry-import-service.js';
import { queryLedgerRows, countLedgerRows } from '../services/reporting/report-service.js';
import { resolvePeriod } from '../services/accounting/fiscal-calendar-service.js';
import { conLlave, hashDeCarga, mirarLlave } from '../services/idempotency/idempotency-store.js';
import {
  importedEntrySegregation,
  postJournalEntry,
  reverseJournalEntry,
  voidJournalEntry,
} from '../services/accounting/posting.js';
import { documentEntryRefusal, refuseStampedVatReclass } from '../services/accounting/document-entry-door.js';
import { requireUnreconciledLines } from '../services/accounting/reconciled-entry-door.js';
import type { Palette } from './palette.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  optionByKey,
  render,
  legible,
  checkExitCode,
  withContext,
  withOutput,
  withSelection,
  withTime,
  withStrict,
  resolveActiveEntity,
  requireExplicitEntity,
  usageError,
  validationFailed,
  notFound,
  blockedByState,
  abortedByUser,
  exitCodeFor,
  dateOnly as day,
  ExitCode,
  type ExitCodeValue,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { printEntryExplanation } from './explain-view.js';
import { registerEntrySupportCommands } from './entry-support-command.js';
import { isKeyValueLine, lineKeysHelp, parseKeyValueLine, SIDE_ALIASES, type LineGrammar } from './kernel/line-spec.js';
import type { KeyedList } from './kernel/exit.js';
import { AppError, textIn, type KeyedText } from '../utils/errors.js';
import { registerEntryTraceRecord } from './entry-trace-command.js';
import { getLanguage, t, type MessageParams, type TranslationKey } from '../i18n/index.js';

/** A question to confirm, by key (MNE-001-626). */
interface Question {
  readonly key: TranslationKey;
  readonly params: MessageParams;
}

// ============================================================
// mnemosine entry · poliza
// The double-entry cycle from the terminal: draft, inspect, validate,
// and — only ever by an explicit human act — post, reverse or void.
//
// THE SAFETY PROPERTY THIS FILE EXISTS TO PRESERVE:
//   `entry create` ALWAYS produces a draft. There is no --post, no
//   --auto-post, and no flag that makes it reach the ledger; the REST
//   surface's auto_post (journal-entries.ts:194) is deliberately not
//   exposed. That is what lets `create` be agent-invocable at all: the
//   agent proposes an entry, a human runs `entry post`.
//
// `post`, `reverse` and `void` are irreversible and are never agent
// invocable — declareRisk throws at startup if anyone tries.
//
// Semantics that come from the engine (posting.ts) and are not
// re-decided here:
//   - a POSTED entry is never mutated and never flips to 'void';
//     `reverse` creates a linked, posted mirror in the same transaction;
//   - `void` marks an unposted draft 'void'; asked to void a posted
//     entry it produces that same mirror, because the alternative
//     (flipping the status) makes the materialised trial balance
//     disagree with account_balances;
//   - one reversal per entry, ever.
// ============================================================

export interface EntryCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam for the confirmation prompt. */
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
  dryRun?: boolean;
  yes?: boolean;
  reason?: string;
}

const LIST_COLUMNS = [
  'entry_number', 'entry_date', 'entry_type', 'status',
  'description', 'reference', 'total_debits', 'source_type',
] as const;

/**
 * Domain error codes that mean "the ledger's state forbids this", mapped to
 * the exit contract's BLOCKED (5). They arrive as AccountingError, whose 422
 * would otherwise read as "your input is invalid" — it is not: the input was
 * fine and the entry had already moved on.
 */
const BLOCKED_CODES = new Set([
  'ALREADY_POSTED', 'ENTRY_VOID', 'ENTRY_NOT_POSTED', 'ALREADY_REVERSED',
  'ALREADY_VOID', 'PERIOD_CLOSED', 'PERIOD_NOT_FUTURE', 'PERIOD_ALREADY_OPEN',
  // F01: una pending_approval/approved no se edita — ya salió de las manos
  // de su autor; el estado lo prohíbe, no la entrada del usuario.
  'ENTRY_NOT_EDITABLE',
  // MNE-001-099: the lines and date of an opening draft are locked.
  'OPENING_DRAFT_LOCKED',
  // F01 · maker-checker: la política del panel prohíbe que quien creó
  // postee. No es entrada inválida: es el estado del control interno.
  'SOD_QUIEN_CREA_NO_POSTEA',
  // MNE-001-645: `year carry-forward run` is refused by the state of a period,
  // the one it carries from (not sealed) or the one it writes (sealed).
  'CARRY_SOURCE_NOT_SEALED', 'CARRY_TARGET_SEALED',
  // MNE-001-952: a document's entry is corrected by its document's command.
  'DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
  // MNE-001-1047: the match of its bank line is undone first, or said to stand.
  'ENTRY_LINE_RECONCILED',
]);

/**
 * MNE-001-952 · `entry reverse` and `entry void` refuse a document's entry
 * (an invoice's, a bill's, a receipt's, a payment's) and name the document's
 * command, by the service's own key and exit code: NIF B-1, the reversal of a
 * document's entry is the document's.
 */
function refuseDocumentEntry(target: { entry_number: string; source_type: string | null }): void {
  const refusal = documentEntryRefusal(target);
  if (refusal) throw translateDomainError(refusal);
}

/**
 * MNE-001-1186 · With segregation of duties enforced, whoever imported a batch
 * does not undo its entries one by one: refused before the rehearsal and the
 * question, by the lock the service asks again. The policy is read first so
 * that a preview under any other value still needs no user.
 */
async function refuseImporterUndo(
  ctx: { tenantId: string; entityId: string },
  target: JournalEntry,
  user: string | undefined
): Promise<void> {
  if (target.source_type !== 'import_batch') return;
  if ((await getPolicy(ctx, 'segregacion_de_funciones')).value !== 'exigir') return;
  const { userId } = await resolveReviewer(ctx.tenantId, user);
  await importedEntrySegregation(null, ctx.tenantId, target, userId);
}

/** What the key of `entry reverse` and that of `entry void` keep of the act. */
type ReversedEntry = { entry_number: string; reversal_of: string };
type VoidedEntry = { entry_number: string; status: string };

/** The lists of a domain message whose items are all plain keys, as the holes of a `CliError`; any other stays as its English text. */
function keyedLists(text: KeyedText): Record<string, KeyedList> {
  const out: Record<string, KeyedList> = {};
  for (const [name, { join, items }] of Object.entries(text.lists ?? {})) {
    const keyed = items.filter((i): i is KeyedText => typeof i !== 'string' && i.lists === undefined);
    if (keyed.length === items.length) out[name] = { join, items: keyed.map(({ key, params }) => ({ key, params })) };
  }
  return out;
}

export function translateDomainError(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (typeof code !== 'string') return err;
  // I9 · THE KEY TRAVELS THROUGH THE TRANSLATION, NOT JUST THE TEXT.
  //
  // An `AppError` written by catalog key keeps an ENGLISH `message` on purpose,
  // so handing that string to the `CliError` would have printed English to an
  // accountant working in Spanish — measured on `period reopen`, which always
  // comes through here (`makeRunner`, period-command.ts). Passing the key lets
  // `CliError.localized()` render it in the active language, exactly as it does
  // for the kernel's own errors. An error written as prose still travels as the
  // prose it was written with.
  // Its lists travel as lists (MNE-001-1047), so their items are read in that language too.
  const shown =
    err instanceof AppError && err.messageKey !== undefined
      ? { key: err.messageKey.key, params: { ...err.messageKey.params, ...keyedLists(err.messageKey) } }
      : message;
  if (BLOCKED_CODES.has(code)) return blockedByState(shown, { code });
  if (code === 'ENTRY_NOT_FOUND') return notFound(shown, { code });
  return err;
}

// La regla de fecha vive en el kernel; el alias se conserva porque
// period-command la importa de aqui.
export { dateOnly as day } from './kernel/index.js';

function summarize(row: Record<string, unknown>): Record<string, unknown> {
  return {
    entry_number: row.entry_number,
    entry_date: day(row.entry_date),
    entry_type: row.entry_type,
    status: row.status,
    description: row.description,
    reference: row.reference,
    // Money stays a decimal STRING all the way out (output contract).
    total_debits: row.total_debits,
    total_credits: row.total_credits,
    source_type: row.source_type,
    id: row.id,
  };
}

function lineRow(line: JournalEntryLineWithAccount): Record<string, unknown> {
  return {
    line: line.line_number,
    account: line.account_code,
    name: line.account_name,
    debit: line.debit_amount ?? '',
    credit: line.credit_amount ?? '',
    description: line.description ?? '',
    // MNE-001-864: the origin of a line in another currency, as the ledger holds it.
    currency: line.currency_code ?? '',
    foreign_amount: line.foreign_debit ?? line.foreign_credit ?? '',
    exchange_rate: line.exchange_rate ?? '',
  };
}

/** The columns of `lineRow` a table shows: the three of the origin only when some line carries one. */
function lineColumns(lines: JournalEntryLineWithAccount[]): string[] {
  const all = ['line', 'account', 'name', 'debit', 'credit', 'description', 'currency', 'foreign_amount', 'exchange_rate'];
  return lines.some((line) => line.currency_code) ? all : all.slice(0, 6);
}

const ENTRY_LINE_GRAMMAR: LineGrammar = {
  known: ['account', 'debit', 'credit', 'description', 'currency', 'foreign-amount', 'exchange-rate'],
  aliases: SIDE_ALIASES,
};

/** The key block of `entry create --help`, built when the help is shown (its heading is keyed). */
const entryLineKeysHelp = (): string => lineKeysHelp([
  ['account', 'chart account CODE the line is posted to (required)'],
  ['debit', 'amount charged to the account; cargo= is the same key'],
  ['credit', 'amount credited to the account; abono= is the same key'],
  ['description', "the line's own text"],
  ['currency', t('help.entry.line_keys.currency')],
  ['foreign-amount', t('help.entry.line_keys.foreign_amount')],
  ['exchange-rate', t('help.entry.line_keys.exchange_rate')],
]) + `Shortcut, still accepted: <account>:<side>:<amount>[:description], where <side> takes the names of the two amount keys above.
`;

/**
 * One entry `--line`: the canonical `account=6120;debit=45000.00;description=…`
 * (#327), or the positional shortcut `6120:debit:45000.00[:text]`. Exactly one
 * side per line, as in the positional form.
 */
export function parseEntryLine(spec: string): DraftLineInput {
  if (!isKeyValueLine(spec)) return parseLineFlag(spec);
  const { fields } = parseKeyValueLine(spec, { grammar: ENTRY_LINE_GRAMMAR });
  if (!fields.account) throw usageError({ key: 'ledger.entry.line.no_account', params: { spec } });
  if ((fields.debit === undefined) === (fields.credit === undefined)) {
    throw usageError({ key: 'ledger.entry.line.one_side', params: { spec } });
  }
  return {
    account: fields.account, debit: fields.debit, credit: fields.credit, description: fields.description,
    currency: fields.currency, foreign_amount: fields['foreign-amount'], exchange_rate: fields['exchange-rate'],
  };
}

// ============================================================
// EJEMPLOS · lo que `--help` no decía
//
// `entry create --help` enumeraba doce banderas y ni una póliza escrita: el
// usuario salía sin saber si <account> es el código, el nombre o un uuid, si
// el importe lleva coma de millares, ni cuál de standard|adjusting|correction
// es una póliza de ajuste. Cada bloque de abajo es COPIABLE tal cual: las
// cuentas son códigos del catálogo base real (chart-seed.ts), los importes
// van en pesos sin separador de millares —AMOUNT_RE no lo admite— y las
// fechas en ISO.
//
// La prosa va en inglés porque el nodo que la aloja habla inglés (§5.1 del
// plan maestro sigue abierta); los DATOS son mexicanos.
//
// Las líneas que empiezan con # son comentarios de shell: el bloque entero se
// puede pegar en una terminal sin editar nada.
// ============================================================
const EJEMPLOS = {
  list: `
Examples:
  # Every posted entry that touched payables (2110) in July 2026.
  mnemosine entry list --period 2026-07 --account 2110 --status posted
  # July's bill postings over 50,000 MXN, as CSV for the auditor.
  mnemosine entry list --source bill --period 2026-07 --min-amount 50000 --format csv
`,
  show: `
Examples:
  # The entry with its lines, totals and period.
  mnemosine entry show JE-2026-00042
  # Header only, as JSON, for a script.
  mnemosine entry show JE-2026-00042 --no-lines --json
`,
  create: `
Examples:
  # Accrue July office rent: 45,000.00 charged to 6120, owed on 2110.
  # Each --line is key=value pairs separated by ";" — account= is the CODE
  # from the chart of accounts, and the amount carries no thousands separator.
  mnemosine entry create --date 2026-07-31 --type adjusting --description "Renta de oficina julio 2026" --line "account=6120;debit=45000.00" --line "account=2110;credit=45000.00"
  # Reclassify a misposted expense; cargo=/abono= are the same keys as debit=/credit=.
  mnemosine entry create --type correction --description "Reclasificacion de energia electrica" --line "account=6130;cargo=8700.50;description=CFE julio" --line "account=6100;abono=8700.50;description=Sale de gastos de administracion"
  # See exactly what would be drafted, writing nothing.
  mnemosine entry create --description "Honorarios cobrados en efectivo" --line "account=1110;debit=12000.00" --line "account=4200;credit=12000.00" --dry-run
  # Shortcut, still accepted: <account>:<debit|credit>:<amount>[:description].
  mnemosine entry create --description "Honorarios cobrados en efectivo" --line "1110:debit:12000.00" --line "4200:credit:12000.00" --dry-run
`,
  check: `
Examples:
  # Run the seven NIF rules over a draft that already exists.
  mnemosine entry check --entry JE-2026-00042
  # Validate a document that has not been created yet; warnings block (exit 4).
  mnemosine entry check --file ./polizas/ajuste-julio.json --strict
`,
  lineList: `
Examples:
  # Every posted line on the peso bank account during July 2026.
  # This leaf filters by DATE RANGE; --period is not the flag it reads.
  mnemosine entry line list 1111 --since 2026-07-01 --until 2026-07-31
  # The receivables control account over a quarter, newest 50 rows.
  mnemosine entry line list 1120 --since 2026-07-01 --until 2026-09-30 --limit 50
`,
  preview: `
Examples:
  # The exact account_balances delta this draft would produce, before posting.
  mnemosine entry preview JE-2026-00042
  # The same, as JSON, to diff two candidate drafts in a script.
  mnemosine entry preview JE-2026-00042 --json
`,
  edit: `
Examples:
  # Correct the description and the external reference of a draft.
  mnemosine entry edit JE-2026-00042 --description "Renta de oficina julio 2026" --reference "Contrato ARR-2024-11"
  # Replace ALL the lines: what you pass IS the entry, not an addition to it.
  mnemosine entry edit JE-2026-00042 --line "account=6120;debit=46500.00" --line "account=2110;credit=46500.00"
`,
  export: `
Examples:
  # Every entry of July 2026 with its lines, flat, for the auditor.
  mnemosine entry export --period 2026-07 --format csv --output polizas-2026-07.csv
  # A date range as NDJSON, one line per row, to pipe into another tool.
  mnemosine entry export --since 2026-07-01 --until 2026-07-31 --format ndjson
`,
  import: `
Examples:
  # Read the file and report what it holds; stage nothing.
  mnemosine entry import ./polizas-julio.csv --dry-run
  # Stage it into a batch. Replaying the same key and file returns that batch.
  mnemosine entry import ./polizas-julio.csv --layout csv --idempotency-key cierre-julio-2026
`,
  post: `
Examples:
  # Post one draft to the ledger, after the confirmation prompt.
  mnemosine entry post JE-2026-00042
  # Validate and show the effect without moving a balance.
  mnemosine entry post JE-2026-00042 --dry-run
  # Unattended, replay-safe: the same key returns the first run's result.
  mnemosine entry post JE-2026-00042 --yes --idempotency-key cierre-julio-2026-je42
`,
  reverse: `
Examples:
  # NIF B-1: correct a posted entry by its mirror, dated today. --reason is required.
  mnemosine entry reverse JE-2026-00042 --reason "Cuenta de gasto equivocada"
  # Date the mirror into the period being closed instead of today.
  mnemosine entry reverse JE-2026-00042 --date 2026-07-31 --reason "Reclasificacion del cierre de julio"
`,
  void: `
Examples:
  # A DRAFT is simply marked void.
  mnemosine entry void JE-2026-00043 --reason "Capturada por duplicado"
  # A POSTED one gets its linked mirror instead; --dry-run says which of the two happens.
  mnemosine entry void JE-2026-00042 --dry-run
  # The mirror takes the entity's today; --date gives it another day, as in entry reverse.
  mnemosine entry void JE-2026-00042 --date 2026-01-31 --reason "Capturada por duplicado"
`,
} as const;

export function registerEntryCommand(program: Command, deps: EntryCommandDeps): void {
  const entry = describeCommand(
    program
      .command('entry')
      .alias('poliza')
      // Second Spanish spelling, following the `memory teach|enseña|ensena`
      // precedent: an accountant types whichever word their firm uses.
      .alias('asiento'),
    'help.entry.description'
  );

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? ExitCode.OK);
    } catch (err) {
      const mapped = translateDomainError(err);
      deps.reportError(mapped);
      await deps.shutdown(exitCodeFor(mapped));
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

  /**
   * Says out loud which company is about to be written to when the entity was
   * not named on the command line. The active-entity pin is a convenience for
   * reads; for a write it is the difference between drafting in the client you
   * are looking at and drafting in the one you looked at yesterday.
   */
  const announceTarget = (opts: CommonOpts, ctx: { entityName: string }): void => {
    if (opts.entity) return;
    process.stderr.write(
      deps.palette.dim(`  ${t('ledger.period.active_entity', { entity: ctx.entityName })}\n`)
    );
  };

  /**
   * An irreversible act needs a human yes. Without a terminal there is nobody
   * to ask, so the command refuses instead of assuming consent — the opposite
   * default is how an unattended script posts a month it never meant to.
   */
  /**
   * What the key of an undo already recorded, looked at BEFORE the state of the
   * entry: the first run changed it, so the state would answer «already
   * reversed» to the retry the key exists for. Who may undo it is asked first.
   * CONTRACT (MNE-001-1047): the same command again answers what it answered,
   * exit 0, and the same key with other options, or another reason, is a conflict, exit 6.
   */
  const recordedUndo = async <T extends Record<string, unknown>>(
    ctx: { tenantId: string; entityId: string },
    target: JournalEntry,
    opts: CommonOpts,
    key: Parameters<typeof mirarLlave>[1]
  ): Promise<T | undefined> => {
    if (!key.clave) return undefined;
    await resolveReviewer(ctx.tenantId, opts.user);
    await refuseImporterUndo(ctx, target, opts.user);
    return mirarLlave<T>(ctx, key);
  };

  /**
   * The kernel gives every irreversible command an --idempotency-key, and
   * since migration 039 it is real: on success the key is stored with a hash
   * of the act, a retry with the same key returns the recorded result (exit
   * 0), and reusing the key with a different act is a conflict (exit 6). The
   * entry's own state remains the backstop for a process that died mid-act.
   */
  const repeatNotice = (opts: { idempotencyKey?: string }, summary: string): void => {
    // A note, not data: stderr, so a --json pipe stays clean (output contract).
    process.stderr.write(
      `${t('ledger.entry.idempotency_hit', { key: opts.idempotencyKey ?? '', what: summary })}\n`
    );
  };

  /**
   * The question rides as a key: rendered in the active language for the
   * prompt, and nested in the no-terminal refusal, whose `message` stays
   * English for the --json envelope.
   */
  const confirmOrAbort = async (opts: CommonOpts, question: Question): Promise<void> => {
    if (opts.yes) return;
    const asked = t(question.key, question.params);
    if (deps.confirm) {
      if (await deps.confirm(asked)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) {
      throw abortedByUser({ key: 'ap.payment.confirm.no_terminal', params: { question } });
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        yesNoPrompt(asked)
      );
      if (veredicto.si) return;
      throw abortedByUser(
        veredicto.incomprendida !== undefined
          ? { key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(veredicto.incomprendida) } }
          : undefined
      );
    } finally {
      rl.close();
    }
  };

  // ---- entry list --------------------------------------------------
  const list = describeCommand(entry.command('list').alias('listar'), 'help.entry.list.description');
  argumentByKey(list, '[search]', 'help.entry.list.argument.search');
  withOutput(withSelection(withTime(withContext(list))));
  optionByKey(list, '--type <type...>', 'help.entry.list.option.type');
  optionByKey(list, '--source <name>', 'help.entry.list.option.source');
  optionByKey(list, '--account <code>', 'help.entry.list.option.account');
  optionByKey(list, '--min-amount <amount>', 'help.entry.list.option.min_amount');
  optionByKey(list, '--max-amount <amount>', 'help.entry.list.option.max_amount');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action((
    search: string | undefined,
    opts: CommonOpts & {
      period?: string; since?: string; until?: string; asOf?: string; dateBasis?: string;
      type?: string[]; source?: string; account?: string; minAmount?: string; maxAmount?: string;
    }
  ) =>
    run(async () => {
      const ctx = await entityOf(opts);

      // Two axes the tables cannot answer, refused rather than silently
      // answered with a different one: posted_date is not filterable and
      // there is no document/value date column (catalog: --date-basis is
      // withdrawn for this command).
      if (opts.asOf) {
        throw usageError({ key: 'ledger.entry.list.as_of_unsupported' });
      }
      if (opts.dateBasis && opts.dateBasis !== 'posting') {
        throw usageError({ key: 'ledger.entry.list.date_basis_unavailable', params: { value: opts.dateBasis } });
      }
      for (const state of opts.status ?? []) {
        if (!(ENTRY_STATUSES as readonly string[]).includes(state)) {
          throw usageError({ key: 'ledger.period.status_unknown', params: { value: state, statuses: ENTRY_STATUSES.join(', ') } });
        }
      }
      for (const type of opts.type ?? []) {
        if (!(ENTRY_TYPES as readonly string[]).includes(type)) {
          throw usageError({ key: 'ledger.account.type_unknown', params: { value: type, types: ENTRY_TYPES.join(', ') } });
        }
      }

      const period = opts.period ? await resolvePeriod(ctx.entityId, opts.period) : undefined;

      const { rows, total } = await listJournalEntries(ctx.entityId, {
        search,
        fiscalPeriodId: period?.id,
        status: opts.status?.length ? opts.status : undefined,
        entryType: opts.type?.length ? opts.type : undefined,
        startDate: opts.since,
        endDate: opts.until,
        sourceType: opts.source,
        accountCode: opts.account,
        minAmount: opts.minAmount,
        maxAmount: opts.maxAmount,
        limit: opts.all ? undefined : (opts.limit ?? 50),
        offset: opts.offset,
      });

      render(
        (rows as unknown as Record<string, unknown>[]).map(summarize),
        {
          ...opts,
          total,
          idField: 'entry_number',
          // With no rows there are no columns to name: an explicit --fields
          // list would be rejected as unknown.
          fields: opts.fields ?? (rows.length ? LIST_COLUMNS.join(',') : undefined),
          numeric: ['total_debits', 'total_credits'],
        }
      );
    })
  );

  // ---- entry show --------------------------------------------------
  const show = describeCommand(entry.command('show').alias('ver'), 'help.entry.show.description');
  argumentByKey(show, '<number>', 'help.entry.show.argument.number');
  withOutput(withContext(show));
  optionByKey(show, '--no-lines', 'help.entry.show.option.no_lines');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((number: string, opts: CommonOpts & { lines?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const detail = await getJournalEntryDetail(ctx.entityId, number);
      const header = {
        ...summarize(detail),
        // posted_date es TIMESTAMPTZ (001_core_schema.sql): un instante de bitacora, no
        // una fecha contable — se conserva como instante, a diferencia de entry_date.
        posted_date: detail.posted_date ? new Date(detail.posted_date).toISOString() : '',
        is_reversal: detail.is_reversal,
        reverses: detail.reverses_entry_number ?? '',
        reversed_by: detail.reversed_by_entry_number ?? '',
        notes: detail.notes ?? '',
      };

      // Machine formats get one object with the lines nested; a terminal gets
      // a header block and then the lines as a table, which is how an
      // accountant reads a póliza.
      //
      // Y `-o` CUENTA COMO PEDIR OTRA FORMA. Era la única guarda de esta
      // familia que no lo consultaba —las otras diez pasan por un `legible()`
      // que sí—, y le faltaba justo esa condición: con `-o` la ficha escrita a
      // mano se iba por la terminal y al archivo llegaban sólo los renglones,
      // sin número de póliza, sin fecha, sin estatus y sin totales. El archivo
      // existía, y por eso el defecto no se veía: mentía por lo que le faltaba.
      // Ahora pregunta al predicado canónico, en el kernel, en vez de a una
      // copia a mano de tres cláusulas de las cinco.
      if (!legible(opts)) {
        render([{ ...header, lines: opts.lines === false ? undefined : detail.lines.map(lineRow) }], {
          ...opts,
          idField: 'entry_number',
        });
        return;
      }

      const p = deps.palette;
      const out = process.stdout;
      out.write(
        `\n${p.bold(String(detail.entry_number))}  ${p.dim(
          `${day(detail.entry_date)} · ${detail.entry_type} · ${detail.status}`
        )}\n`
      );
      if (detail.description) out.write(`  ${detail.description}\n`);
      if (detail.reference) {
        out.write(p.dim(`  ${t('ledger.entry.show.reference', { reference: detail.reference })}\n`));
      }
      if (detail.reverses_entry_number) {
        out.write(p.dim(`  ${t('ledger.entry.show.reverses', { number: detail.reverses_entry_number })}\n`));
      }
      if (detail.reversed_by_entry_number) {
        out.write(
          p.yellow(`  ${t('ledger.entry.show.reversed_by', { number: detail.reversed_by_entry_number })}\n`)
        );
      }
      out.write(
        p.dim(`  ${t('ledger.entry.show.totals', { debits: detail.total_debits, credits: detail.total_credits })}\n\n`)
      );
      if (opts.lines !== false) {
        render(detail.lines.map(lineRow), {
          ...opts,
          format: 'table',
          fields: lineColumns(detail.lines).join(','),
          numeric: ['debit', 'credit'],
        });
        out.write('\n');
      }
    })
  );

  // ---- entry explain (MNE-001-1262) --------------------------------
  const explain = describeCommand(entry.command('explain').alias('explicar'), 'help.entry.explain.description');
  argumentByKey(explain, '<number>', 'help.entry.explain.argument.number');
  withOutput(withContext(explain));
  declareRisk(explain, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  explain.addHelpText('after', () => `\n${t('help.entry.explain.footer')}\n`);
  explain.action((number: string, opts: CommonOpts) =>
    run(async () => printEntryExplanation(await explainEntry(await entityOf(opts), number), opts, deps.palette))
  );

  // ---- entry create ------------------------------------------------
  const create = describeCommand(entry.command('create').alias('crear'), 'help.entry.create.description');
  withContext(create);
  optionByKey(create, '--line <spec...>', 'help.entry.create.option.line');
  optionByKey(create, '--file <path>', 'help.entry.create.option.file');
  optionByKey(create, '--date <date>', 'help.entry.create.option.date');
  optionByKey(create, '--type <type>', 'help.entry.create.option.type', {
    params: { types: MANUAL_ENTRY_TYPES.join(', ') },
  });
  optionByKey(create, '--description <text>', 'help.entry.create.option.description');
  optionByKey(create, '--reference <text>', 'help.entry.create.option.reference');
  optionByKey(create, '--dry-run', 'help.entry.create.option.dry_run');
  optionByKey(create, '--json', 'help.entry.create.option.json');
  // agent: true is safe here ONLY because every path through this command
  // produces status='draft'. The draft IS the review queue: it does not move
  // a single balance until a human runs `entry post`.
  declareRisk(create, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    writes: 'journal_entries (draft) + journal_entry_lines',
  });
  create.addHelpText('after', entryLineKeysHelp);
  create.addHelpText('after', EJEMPLOS.create);
  create.action((
    opts: CommonOpts & {
      line?: string[]; file?: string; date?: string; type?: string;
      description?: string; reference?: string;
    }
  ) =>
    run(async () => {
      // Tenant FIRST: resolving the entity is itself a query, and under RLS a
      // connection with no app.current_tenant sees zero rows in legal_entities.
      // With this the other way round every write in this family died with
      // "No active entity matches …" even when --tenant/--entity were correct.
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      announceTarget(opts, ctx);

      if (opts.line?.length && opts.file) {
        throw usageError({ key: 'ledger.entry.lines_or_file' });
      }
      let lines: DraftLineInput[];
      let date = opts.date;
      let type = opts.type;
      let description = opts.description;
      let reference = opts.reference;

      if (opts.file) {
        const doc = parseEntryDocument(readFileSync(opts.file, 'utf-8'));
        lines = doc.lines;
        date = opts.date ?? doc.date;
        type = opts.type ?? doc.type;
        description = opts.description ?? doc.description;
        reference = opts.reference ?? doc.reference;
      } else if (opts.line?.length) {
        lines = opts.line.map(parseEntryLine);
      } else {
        throw usageError({ key: 'ledger.entry.create.nothing_to_record' });
      }

      const entryDate = date ?? (await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId }));
      const input = {
        entityId: ctx.entityId,
        createdBy: (await resolveReviewer(ctx.tenantId, opts.user)).userId,
        date: entryDate,
        type,
        description,
        reference,
        lines,
      };

      if (opts.dryRun) {
        // The dry run is the real check: same rules, same period resolution,
        // nothing written.
        const check = await checkDraftDocument(input, { language: getLanguage() });
        printCheck(check, deps.palette, opts, 'ledger.entry.verdict.would_draft');
        return check.isValid ? ExitCode.OK : ExitCode.VALIDATION;
      }

      const created = await createDraftEntry(input);

      if (opts.json) {
        render([summarize(created as unknown as Record<string, unknown>)], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(
        `${p.green('✔')} ${t('ledger.entry.create.drafted', { number: p.bold(created.entry_number) })} ` +
          `${p.dim(t('ledger.entry.create.drafted_detail', {
            count: lines.length,
            debits: created.total_debits,
            credits: created.total_credits,
          }))}\n` +
          p.dim(`  ${t('ledger.entry.create.not_posted', { number: created.entry_number })}\n`)
      );
    })
  );

  // ---- entry check -------------------------------------------------
  const check = describeCommand(entry.command('check').alias('verificar'), 'help.entry.check.description');
  withOutput(withContext(check));
  withStrict(check);
  optionByKey(check, '--entry <number>', 'help.entry.check.option.entry');
  optionByKey(check, '--file <path>', 'help.entry.check.option.file');
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', EJEMPLOS.check);
  check.action((opts: CommonOpts & { entry?: string; file?: string; strict?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      if (!opts.entry && !opts.file) {
        throw usageError({ key: 'ledger.entry.check.nothing_to_check' });
      }
      if (opts.entry && opts.file) {
        throw usageError({ key: 'ledger.entry.check.one_at_a_time' });
      }

      const result = opts.entry
        ? await checkExistingEntry(ctx.entityId, opts.entry, { language: getLanguage() })
        : await checkDraftDocument({
            ...parseEntryDocument(readFileSync(opts.file as string, 'utf-8')),
            entityId: ctx.entityId,
            createdBy: '',
          }, { language: getLanguage() });

      printCheck(result, deps.palette, opts, 'ledger.entry.verdict.checked');
      // A check that FOUND something exits 4 so it can gate a pipeline; a
      // check that could not run threw long before this line.
      return checkExitCode(
        { blocking: result.errors.length, warning: result.warnings.length },
        { strict: opts.strict }
      );
    })
  );

  // ---- entry line list (F01) ---------------------------------------
  const line = describeCommand(entry.command('line').alias('renglon'), 'help.entry.line.description');
  const lineList = describeCommand(line.command('list').alias('listar'), 'help.entry.line.list.description');
  argumentByKey(lineList, '<code>', 'help.entry.line.list.argument.code');
  withOutput(withSelection(withTime(withContext(lineList))));
  declareRisk(lineList, { risk: 'lectura', agent: true });
  lineList.addHelpText('after', EJEMPLOS.lineList);
  lineList.action((code: string, opts: CommonOpts & { since?: string; until?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const filtros = { accountCode: code, startDate: opts.since, endDate: opts.until };
      const total = await countLedgerRows(ctx.entityId, filtros);
      const rows = await queryLedgerRows(ctx.entityId, {
        ...filtros,
        limit: opts.all ? total : (opts.limit ?? 50),
        offset: opts.offset,
        withOrigin: true,
      });
      const shown = rows.map((r) => ({
        entry_number: r.entry_number,
        entry_date: r.entry_date,
        line_number: r.line_number,
        debit_amount: r.debit_amount,
        credit_amount: r.credit_amount,
        line_description: r.line_description,
        entry_description: r.entry_description,
        // MNE-001-1025: the line's foreign origin, its amount on the line's own side.
        currency: r.currency_code ?? null,
        foreign_amount: r.foreign_debit ?? r.foreign_credit ?? null,
        exchange_rate: r.exchange_rate ?? null,
      }));
      // As `entry show`: a terminal sees the three columns only when a line on the page has an origin.
      const fields = legible(opts) && shown.length > 0 && !rows.some((r) => r.currency_code)
        ? Object.keys(shown[0]).slice(0, 7).join(',')
        : opts.fields;
      render(shown, { ...opts, fields, total, idField: 'entry_number' });
    })
  );

  // ---- entry preview (F01) -----------------------------------------
  const preview = describeCommand(entry.command('preview').alias('previsualizar'), 'help.entry.preview.description');
  argumentByKey(preview, '<number>', 'help.entry.preview.argument.number');
  withOutput(withContext(preview));
  declareRisk(preview, { risk: 'lectura', agent: true });
  preview.addHelpText('after', EJEMPLOS.preview);
  preview.action((ref: string, opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const p = await previewEntryPosting(ctx.entityId, ref);
      process.stderr.write(deps.palette.dim(
        `${t('ledger.entry.preview.heading', {
          number: p.entry_number,
          status: p.status,
          period: p.period_name ?? t('ledger.entry.preview.no_period'),
        })}\n`
      ));
      render(p.deltas as unknown as Record<string, unknown>[], { ...opts, idField: 'account_code' });
      for (const a of p.advertencias) process.stderr.write(deps.palette.yellow(`  ⚠ ${t(a.key, a.params)}\n`));
    })
  );

  // ---- entry edit (F01) --------------------------------------------
  const edit = describeCommand(entry.command('edit').alias('editar'), 'help.entry.edit.description');
  argumentByKey(edit, '<number>', 'help.entry.edit.argument.number');
  withContext(edit);
  optionByKey(edit, '--description <text>', 'help.entry.edit.option.description');
  optionByKey(edit, '--reference <text>', 'help.entry.edit.option.reference');
  optionByKey(edit, '--note <text>', 'help.entry.edit.option.note');
  optionByKey(edit, '--date <date>', 'help.entry.edit.option.date');
  optionByKey(edit, '--line <spec...>', 'help.entry.edit.option.line');
  optionByKey(edit, '--file <path>', 'help.entry.edit.option.file');
  // draft-only, igual que create: la edición jamás alcanza una póliza que ya
  // salió del borrador — el servicio lo garantiza bajo FOR UPDATE.
  declareRisk(edit, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    writes: 'journal_entries (draft) + journal_entry_lines',
  });
  edit.addHelpText('after', EJEMPLOS.edit);
  edit.action((
    ref: string,
    opts: CommonOpts & {
      description?: string; reference?: string; note?: string; date?: string;
      line?: string[]; file?: string;
    }
  ) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      announceTarget(opts, ctx);
      if (opts.line?.length && opts.file) {
        throw usageError({ key: 'ledger.entry.lines_or_file' });
      }
      const patch: DraftPatch = {};
      if (opts.file) {
        const doc = parseEntryDocument(readFileSync(opts.file, 'utf-8'));
        patch.lines = doc.lines;
        patch.date = opts.date ?? doc.date;
        patch.description = opts.description ?? doc.description;
        patch.reference = opts.reference ?? doc.reference;
      } else {
        if (opts.line?.length) patch.lines = opts.line.map(parseEntryLine);
        if (opts.description !== undefined) patch.description = opts.description;
        if (opts.reference !== undefined) patch.reference = opts.reference;
        if (opts.date !== undefined) patch.date = opts.date;
      }
      if (opts.note !== undefined) patch.notes = opts.note;

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const updated = await updateDraftEntry(ctx.entityId, ref, patch, reviewer.userId);
      process.stdout.write(
        `${deps.palette.green('✔')} ${t('ledger.entry.edit.done', { number: updated.entry_number })}\n`
      );
    })
  );

  // ---- entry export (F01) ------------------------------------------
  const exportar = describeCommand(entry.command('export').alias('exportar'), 'help.entry.export.description');
  // withTime ya aporta --period/--since/--until: no se re-declaran.
  withOutput(withTime(withContext(exportar)));
  declareRisk(exportar, { risk: 'lectura', agent: true });
  exportar.addHelpText('after', EJEMPLOS.export);
  exportar.action((opts: CommonOpts & { since?: string; until?: string; period?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      let fiscalPeriodId: string | undefined;
      if (opts.period) {
        fiscalPeriodId = (await resolvePeriod(ctx.entityId, opts.period)).id;
      }
      const rows = await listEntriesWithLines(ctx.entityId, {
        since: opts.since,
        until: opts.until,
        fiscalPeriodId,
      });
      render(rows as unknown as Record<string, unknown>[], {
        ...opts,
        total: rows.length,
        idField: 'entry_number',
      });
      process.stderr.write(deps.palette.dim(
        `${t('ledger.entry.export.done', { count: rows.length })}\n`
      ));
    })
  );

  // ---- entry import (F01: staging, jamás el mayor) ------------------
  const importar = describeCommand(entry.command('import').alias('importar'), 'help.entry.import.description');
  argumentByKey(importar, '<file>', 'help.entry.import.argument.file');
  withContext(importar);
  optionByKey(importar, '--layout <name>', 'help.entry.import.option.layout', {
    params: { layouts: IMPORT_LAYOUTS.join(', ') },
    defaultValue: 'csv',
  });
  optionByKey(importar, '--dry-run', 'help.entry.import.option.dry_run');
  optionByKey(importar, '--idempotency-key <key>', 'help.entry.import.option.idempotency_key');
  // agent: true SOLO porque escribe staging: el lote no crea ni un borrador —
  // aplicarlo será un acto humano de la familia batch, con sus compuertas.
  declareRisk(importar, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    llave: { scope: 'entry import' },
    writes: 'journal_entry_import_batches + journal_entry_import_rows (staging; never the ledger)',
  });
  importar.addHelpText('after', EJEMPLOS.import);
  importar.action((file: string, opts: CommonOpts & { layout: string; dryRun?: boolean; idempotencyKey?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      announceTarget(opts, ctx);
      const contenido = readFileSync(file, 'utf-8');
      const lote = parseImportFile(opts.layout, contenido);

      if (opts.dryRun) {
        process.stdout.write(
          `${t('ledger.entry.import.dry_run', { valid: lote.validas, invalid: lote.invalidas })}\n`
        );
        for (const f of lote.filas.filter((x) => x.parse_error).slice(0, 10)) {
          const defect = f.parseErrorText ? textIn(f.parseErrorText, getLanguage()) : f.parse_error;
          process.stderr.write(deps.palette.yellow(`  · ${t('ledger.batch.row', { row: f.row_number })}: ${defect}\n`));
        }
        return lote.invalidas > 0 ? ExitCode.VALIDATION : ExitCode.OK;
      }

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const { repetido, resultado } = await conLlave(
        ctx,
        { scope: 'entry import', clave: opts.idempotencyKey, payloadHash: hashDeCarga(opts.layout, contenido) },
        async () =>
          (await stageEntryImport(
            ctx,
            { layout: opts.layout, fileName: file, fileHash: hashDeCarga(contenido), lote },
            // The user id, not the e-mail: `batch post` compares the importer
            // with whoever posts, and it knows people by id (#592).
            reviewer.userId
          )) as unknown as Record<string, unknown>
      );
      process.stdout.write(
        `${deps.palette.green('✔')} ` +
          t('ledger.entry.import.done', {
            id: deps.palette.bold(String(resultado.batchId)),
            valid: Number(resultado.validas),
            invalid: Number(resultado.invalidas),
          }) +
          (repetido ? deps.palette.dim(t('ledger.entry.import.repeated')) : '') +
          '\n'
      );
      process.stderr.write(deps.palette.dim(`${t('ledger.entry.import.not_in_ledger')}\n`));
    })
  );

  // ---- entry post --------------------------------------------------
  const post = describeCommand(entry.command('post').alias('contabilizar'), 'help.entry.post.description');
  argumentByKey(post, '<number>', 'help.entry.post.argument.number');
  withContext(post);
  optionByKey(post, '--json', 'help.entry.post.option.json');
  // Irreversible: declareRisk adds --dry-run, --yes and --idempotency-key,
  // and refuses to let the agent anywhere near this command.
  declareRisk(post, {
    risk: 'irreversible',
    llave: { scope: 'entry post' },
    writes: 'journal_entries.status + account_balances',
  });
  post.addHelpText('after', EJEMPLOS.post);
  post.action((number: string, opts: CommonOpts & { idempotencyKey?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      announceTarget(opts, ctx);
      const target = await resolveJournalEntry(ctx.entityId, number);
      const { dryRun } = gateMutation(post, opts as Record<string, unknown>);

      if (target.status === JournalEntryStatus.POSTED) {
        throw blockedByState({
          key: 'ledger.entry.post.already_posted',
          params: { number: target.entry_number, date: day(target.posted_date) },
        });
      }
      if (target.status === JournalEntryStatus.VOID) {
        throw blockedByState({ key: 'ledger.entry.post.void', params: { number: target.entry_number } });
      }

      const verdict = await checkExistingEntry(ctx.entityId, target.entry_number, { language: getLanguage() });
      if (dryRun) {
        printCheck(verdict, deps.palette, opts, 'ledger.entry.verdict.would_post');
        return verdict.isValid ? ExitCode.OK : ExitCode.VALIDATION;
      }
      if (!verdict.isValid) {
        printCheck(verdict, deps.palette, opts, 'ledger.entry.verdict.cannot_post');
        throw validationFailed(
          { key: 'ledger.entry.post.invalid', params: { number: target.entry_number } },
          { errors: verdict.errors }
        );
      }

      await confirmOrAbort(opts, {
        key: 'ledger.entry.post.question',
        params: { number: target.entry_number, total: target.total_debits },
      });

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const acto = await conLlave(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { scope: 'entry post', clave: opts.idempotencyKey, payloadHash: hashDeCarga(target.id, 'post') },
        async () => summarize((await postJournalEntry(target.id, reviewer.userId)) as unknown as Record<string, unknown>)
      );
      if (acto.repetido) {
        repeatNotice(opts, t('ledger.entry.post.recorded', {
          number: String(acto.resultado.entry_number),
          amounts: `(${String(acto.resultado.total_debits)})`,
        }));
        if (opts.json) render([acto.resultado], { json: true });
        return;
      }

      if (opts.json) {
        render([acto.resultado], { json: true });
        return;
      }
      process.stdout.write(
        `${deps.palette.green('✔')} ${t('ledger.entry.post.recorded', {
          number: deps.palette.bold(String(acto.resultado.entry_number)),
          amounts: deps.palette.dim(`(${String(acto.resultado.total_debits)} / ${String(acto.resultado.total_credits)})`),
        })}\n`
      );
    })
  );

  // ---- entry reverse -----------------------------------------------
  const reverse = describeCommand(entry.command('reverse').alias('reversar'), 'help.entry.reverse.description');
  argumentByKey(reverse, '<number>', 'help.entry.reverse.argument.number');
  withContext(reverse);
  optionByKey(reverse, '--date <date>', 'help.entry.reverse.option.date');
  optionByKey(reverse, '--keep-match', 'help.entry.reverse.option.keep_match');
  // declareRisk adds --reason for an undo verb, and gateMutation requires it.
  declareRisk(reverse, {
    risk: 'irreversible',
    llave: { scope: 'entry reverse' },
    writes: 'a new posted journal_entry + account_balances',
  });
  reverse.addHelpText('after', EJEMPLOS.reverse);
  reverse.action((number: string, opts: CommonOpts & { date?: string; keepMatch?: boolean; idempotencyKey?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      announceTarget(opts, ctx);
      const target = await resolveJournalEntry(ctx.entityId, number);
      const { dryRun, reason } = gateMutation(reverse, opts as Record<string, unknown>);
      // MNE-001-952: before the rehearsal and the question, as the service would refuse it.
      refuseDocumentEntry(target);

      const key = {
        scope: 'entry reverse',
        clave: opts.idempotencyKey,
        // The mirror's date is part of the act: the same key with another
        // date is a different reversal, and must surface as a conflict.
        // So are a match left in place and the reason, which the audit row keeps as the first run gave it.
        payloadHash: hashDeCarga(target.id, 'reverse', opts.date, opts.keepMatch ? 'keep-match' : '', 'reason', reason),
        // A key recorded before the reason counted, and before a match could stay.
        earlierHash: opts.keepMatch ? undefined : hashDeCarga(target.id, 'reverse', opts.date),
      };
      const sayRepeated = (r: ReversedEntry): void =>
        repeatNotice(opts, t('ledger.entry.reverse.recorded', { number: r.entry_number, original: r.reversal_of }));
      const recorded = dryRun ? undefined : await recordedUndo<ReversedEntry>(ctx, target, opts, key);
      if (recorded) return sayRepeated(recorded);

      if (target.status !== JournalEntryStatus.POSTED) {
        throw blockedByState({
          key: 'ledger.entry.reverse.not_posted',
          params: { number: target.entry_number, status: target.status },
        });
      }
      if (target.reversed_by_entry_id) {
        throw blockedByState({ key: 'ledger.entry.reverse.already_reversed', params: { number: target.entry_number } });
      }
      await refuseImporterUndo(ctx, target, opts.user);
      // MNE-001-1047: likewise, over the pool; the service asks both again under its locks.
      await refuseStampedVatReclass(null, ctx, target);
      await requireUnreconciledLines(null, ctx, [target], 'reverse', opts.keepMatch);

      const detail = await getJournalEntryDetail(ctx.entityId, target.entry_number);
      if (dryRun) {
        const p = deps.palette;
        process.stdout.write(
          `\n${p.bold(t('ledger.entry.reverse.would_mirror', { number: target.entry_number }))} ` +
            `${p.dim(t('ledger.entry.reverse.would_mirror_detail', {
              date: opts.date ?? (await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId })),
            }))}\n\n`
        );
        render(
          detail.lines.map((line) => ({
            account: line.account_code,
            name: line.account_name,
            debit: line.credit_amount ?? '',
            credit: line.debit_amount ?? '',
          })),
          { ...opts, format: 'table', numeric: ['debit', 'credit'] }
        );
        process.stdout.write(
          p.dim(`\n  ${t('ledger.entry.reverse.stays_posted', { number: target.entry_number })}\n`)
        );
        return;
      }

      await confirmOrAbort(opts, {
        key: 'ledger.entry.reverse.question',
        params: { number: target.entry_number, total: target.total_debits },
      });

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const acto = await conLlave(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        key,
        async (): Promise<ReversedEntry> => {
          const mirror = await reverseJournalEntry(target.id, reviewer.userId, {
            reason,
            // Local midnight: see createDraftEntry — a UTC midnight Date lands in
            // the DATE column as the previous day west of Greenwich.
            reversalDate: opts.date ? new Date(`${opts.date}T00:00:00`) : undefined,
            keepMatch: opts.keepMatch,
          });
          return { entry_number: mirror.entry_number, reversal_of: target.entry_number };
        }
      );
      if (acto.repetido) return sayRepeated(acto.resultado);

      process.stdout.write(
        `${deps.palette.green('✔')} ${t('ledger.entry.reverse.recorded', {
          number: deps.palette.bold(String(acto.resultado.entry_number)),
          original: target.entry_number,
        })}.\n` +
          deps.palette.dim(`  ${t('ledger.entry.reverse.linked', { number: target.entry_number })}\n`)
      );
    })
  );

  // ---- entry void --------------------------------------------------
  const voidCmd = describeCommand(entry.command('void').alias('anular'), 'help.entry.void.description');
  argumentByKey(voidCmd, '<number>', 'help.entry.void.argument.number');
  withContext(voidCmd);
  optionByKey(voidCmd, '--date <date>', 'help.entry.void.option.date');
  declareRisk(voidCmd, {
    risk: 'irreversible',
    llave: { scope: 'entry void' },
    writes: 'journal_entries.status or a mirror entry',
  });
  voidCmd.addHelpText('after', EJEMPLOS.void);
  voidCmd.action((number: string, opts: CommonOpts & { date?: string; idempotencyKey?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      announceTarget(opts, ctx);
      const target = await resolveJournalEntry(ctx.entityId, number);
      const { dryRun, reason } = gateMutation(voidCmd, opts as Record<string, unknown>);
      refuseDocumentEntry(target);
      // Read before anything is asked: an unreadable or impossible day is refused here, not after the question.
      const mirrorDate = opts.date === undefined ? undefined : toCalendarDate(opts.date);

      const key = {
        scope: 'entry void',
        clave: opts.idempotencyKey,
        // As in `entry reverse`, the mirror's date and the reason are part of the act.
        payloadHash: hashDeCarga(target.id, 'void', mirrorDate, 'reason', reason),
        // A key recorded before the reason counted; without --date, before that option existed too.
        earlierHash: mirrorDate ? hashDeCarga(target.id, 'void', mirrorDate) : hashDeCarga(target.id, 'void'),
      };
      const sayRepeated = (r: VoidedEntry): void =>
        repeatNotice(opts, t('ledger.entry.void.recorded', {
          number: r.entry_number,
          state: t('ledger.entry.void.state', { status: r.status }),
        }));
      const recorded = dryRun ? undefined : await recordedUndo<VoidedEntry>(ctx, target, opts, key);
      if (recorded) return sayRepeated(recorded);

      if (target.status === JournalEntryStatus.VOID) {
        throw blockedByState({ key: 'ledger.entry.void.already_void', params: { number: target.entry_number } });
      }
      const posted = target.status === JournalEntryStatus.POSTED;
      if (posted && target.reversed_by_entry_id) {
        throw blockedByState({ key: 'ledger.entry.void.already_reversed', params: { number: target.entry_number } });
      }
      await refuseImporterUndo(ctx, target, opts.user);
      await refuseStampedVatReclass(null, ctx, target);
      await requireUnreconciledLines(null, ctx, [target], 'void');

      const effect = posted
        ? t('ledger.entry.void.effect_posted', { number: target.entry_number })
        : t('ledger.entry.void.effect_draft', { number: target.entry_number, status: target.status });

      if (dryRun) {
        process.stdout.write(
          `\n${deps.palette.bold(t('ledger.entry.void.would_void', { number: target.entry_number }))}\n  ${effect}\n\n`
        );
        if (posted) {
          const date = mirrorDate ?? (await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId }));
          process.stdout.write(deps.palette.dim(`  ${t('ledger.entry.void.mirror_dated', { date })}\n\n`));
        }
        return;
      }

      await confirmOrAbort(opts, {
        key: 'ledger.entry.void.question',
        params: { number: target.entry_number, total: target.total_debits },
      });

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const acto = await conLlave(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        key,
        async (): Promise<VoidedEntry> => {
          // The day as text: a `Date` would be read in the process's zone (#211).
          const result = await voidJournalEntry(target.id, reviewer.userId, reason as string, { mirrorDate });
          return { entry_number: result.entry_number, status: result.status };
        }
      );
      if (acto.repetido) return sayRepeated(acto.resultado);

      const p = deps.palette;
      process.stdout.write(
        `${p.green('✔')} ${t('ledger.entry.void.recorded', {
          number: p.bold(String(acto.resultado.entry_number)),
          state: p.dim(t('ledger.entry.void.state', { status: acto.resultado.status })),
        })}\n` +
          p.dim(`  ${effect}\n`)
      );
    })
  );

  // ---- entry trace record (MNE-001-595) ------------------------------
  registerEntryTraceRecord(entry, {
    run: (fn) => run(fn),
    writeEntityOf: async (opts: CommonOpts) => {
      bootstrapTenant(opts.tenant);
      return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
    },
    confirmOrAbort,
    palette: deps.palette,
  });

  // ---- entry support add|list (MNE-001-875) ---------------------------
  registerEntrySupportCommands(entry, { run, entityOf, announceTarget, confirmOrAbort, palette: deps.palette });
}

/** One rendering of a validation verdict, shared by check, create and post. */
function printCheck(
  result: EntryCheckResult,
  p: Palette,
  opts: { json?: boolean; format?: string; quiet?: boolean; fields?: string | boolean; output?: string },
  headline: TranslationKey
): void {
  if (opts.json || (opts.format && opts.format !== 'table')) {
    render(
      [
        {
          entry_number: result.entry_number,
          entry_date: result.entry_date,
          period_name: result.period_name,
          period_status: result.period_status,
          line_count: result.line_count,
          valid: result.isValid,
          errors: result.errors,
          warnings: result.warnings,
        },
      ],
      { ...opts, idField: 'entry_number' }
    );
    return;
  }

  const out = process.stdout;
  const label = result.entry_number ?? t('ledger.entry.verdict.new_entry');
  out.write(
    `\n${p.bold(`${t(headline)}: ${label}`)}  ` +
      `${p.dim(t('ledger.entry.verdict.context', {
        date: result.entry_date,
        period: result.period_name,
        status: result.period_status,
        count: result.line_count,
      }))}\n\n`
  );
  for (const error of result.errors) out.write(`  ${p.red('✘')} ${error}\n`);
  for (const warning of result.warnings) out.write(`  ${p.yellow('!')} ${warning}\n`);
  if (result.isValid && result.warnings.length === 0) {
    out.write(`  ${p.green('✔')} ${t('ledger.entry.verdict.all_rules_pass')}\n`);
  } else if (result.isValid) {
    out.write(`  ${p.green('✔')} ${t('ledger.entry.verdict.no_blocking')}\n`);
  }
  out.write('\n');
}
