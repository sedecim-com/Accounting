import type { Command } from 'commander';
import { Decimal } from 'decimal.js';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import { onlyAPersonApproves } from '../ai/approval-policy.js';
import {
  approveDraft,
  canonicalDraftHash,
  deriveDraftAmount,
  DraftValidationError,
  getDraft,
  listDrafts,
  rejectDraft,
  requirePending,
  resolveReviewer,
  validateDraftPayload,
  type DraftLine,
  type DraftRow,
} from '../ai/draft-service.js';
import { explainDraft } from '../ai/explain-service.js';
import { formatMoney } from '../i18n/format.js';
import { t } from '../i18n/index.js';
import { assetOfDisposalDraft } from '../services/assets/asset-disposal-link.js';
import { vendorToRegister } from '../services/xml-ingestion/pre-registration-service.js';
import { printable, terminalLines } from '../utils/printable-text.js';
import { parseDraftQuery } from './draft-query.js';
import { printDraftExplanation } from './explain-view.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  needsHuman,
  notFound,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  validationFailed,
  withContext,
  withOutput,
  withSelection,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine draft (#1456)
//
// The drafts the agent and the engines leave for a person, by id: `list` is
// the queue, `show` one of them whole, with the hash of what an approval
// would post, and `explain` why it is there: who proposed it and who decided. `drafts` stays as it was, and `review` stays the menu.
//
// `approve` posts, through approveDraft and nothing else: a person names each
// draft and the hash of what they saw. Every draft is checked before the
// first one posts; each then posts in its own transaction, so a failure
// halfway leaves the earlier ones posted, and they are printed. `reject`
// closes a draft with its reason and posts nothing.
//
// What only the menu gives stays there: the draft of an engine
// (MNE-001-1018) and the yes to registering a vendor (#318).
//
// The reasoning, the descriptions and what a CFDI says were written by a
// model or by a third party: every format prints them through `printable`, so
// none can move the cursor or forge a line. The hash is of the stored
// content, not of what is printed.
// ============================================================

export interface DraftCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  entity?: string; tenant?: string; user?: string;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
}
interface ListOpts extends CommonOpts { status?: string[]; limit?: number; offset?: number; all?: boolean }
interface ApproveOpts extends CommonOpts { hash?: string[]; query?: string; yes?: boolean; dryRun?: boolean; idempotencyKey?: string }
interface RejectOpts extends CommonOpts { reason?: string; dryRun?: boolean }

const STATUSES: ReadonlyArray<DraftRow['status']> = ['pending_review', 'approved', 'rejected'];
const DEFAULT_LIMIT = 50;
const HASH = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An amount of a line as it will post (2 decimals); a malformed one, as it was written. */
function amountOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? new Decimal(value).toDecimalPlaces(2).toFixed(2) : JSON.stringify(value);
}

/** The lines of a payload a model wrote: a malformed one has none, and must not break the reading. */
const linesOf = (draft: DraftRow): DraftLine[] => (Array.isArray(draft.payload.lines) ? draft.payload.lines : []);

/** One draft of a list, for `draft list` and `drafts`. */
export function summary(draft: DraftRow): Row {
  return {
    id: draft.id,
    status: draft.status,
    entry_date: draft.payload.entry_date,
    description: draft.payload.description,
    lines: linesOf(draft).length,
    total: deriveDraftAmount(draft.payload) ?? '',
    confidence: String(draft.ai_confidence),
    cfdi_uuid: draft.origin?.cfdi_uuid ?? '',
  };
}

/** One draft whole, for the machine formats. */
function detail(draft: DraftRow): Row {
  return {
    ...summary(draft),
    reference: draft.payload.reference ?? null,
    model: draft.ai_model,
    reasoning: draft.ai_reasoning,
    user_request: draft.user_request,
    origin: draft.origin ?? null,
    lines: linesOf(draft).map((l) => ({ ...l, debit: amountOf(l?.debit), credit: amountOf(l?.credit) })),
    created_at: new Date(draft.created_at).toISOString(),
    reviewed_by: draft.reviewed_by,
    review_notes: draft.review_notes,
    journal_entry_id: draft.journal_entry_id,
    hash: canonicalDraftHash(draft.payload, draft.origin),
  };
}

/** What an approval of a draft linked to a CFDI gives birth to; null for any other. */
function originLine(draft: DraftRow): string | null {
  const o = draft.origin;
  if (!o) return null;
  const common = { uuid: o.cfdi_uuid ?? '?', method: o.payment_method ?? '?', total: o.total ? formatMoney(o.total) : '?' };
  const customer = { ...common, customer: o.receiver_name ?? '?', rfc: o.receiver_rfc ?? '?' };
  // MNE-001-1028: the sale of an asset linked to its CFDI births no customer invoice.
  if (assetOfDisposalDraft(draft)) return t('review.draft.asset_sale_cfdi', customer);
  if (o.document_type === 'invoice') return t('review.draft.invoice_to_be_born', customer);
  return t('review.draft.bill_to_be_born', { ...common, issuer: o.issuer_name ?? '?', rfc: o.issuer_rfc ?? '?' });
}

/**
 * The card of one draft: what the menu of `review` and `draft show` print, so
 * both show the same thing. The payload is JSONB a model wrote: a malformed
 * one prints what it has. The reasoning is the one text of several lines: its
 * own breaks stay, indented so that none reads as a line of the card.
 */
export function draftCard(stored: DraftRow, c: Palette): string {
  const draft = printable(stored);
  const p = draft.payload;
  const born = originLine(draft);
  const field = (key: 'date' | 'confidence' | 'description' | 'reference' | 'reasoning') => c.dim(t(`root.review.card.${key}`));
  const [account, description, debit, credit] = (['account', 'description', 'debit', 'credit'] as const).map((k) => t(`root.review.column.${k}`));
  const row = (a: string, d: string, x: string, y: string) => `  ${a.padEnd(10)}  ${d.padEnd(40)}  ${x.padStart(11)}  ${y.padStart(11)}`;
  const sum = (side: 'debit' | 'credit') => linesOf(draft)
    .reduce((acc, l) => (typeof l?.[side] === 'number' ? acc.plus(new Decimal(l[side]).toDecimalPlaces(2)) : acc), new Decimal(0)).toFixed(2);
  return [
    `${c.dim('id:')} ${draft.id}`,
    `${field('date')} ${p.entry_date}   ${field('confidence')} ${draft.ai_confidence}`,
    `${field('description')} ${p.description}`,
    ...(p.reference ? [`${field('reference')} ${p.reference}`] : []),
    ...(born ? [c.bold(born)] : []),
    `${field('reasoning')} ${c.dim(terminalLines(stored.ai_reasoning ?? '').split(/\r?\n/).join('\n    '))}`,
    '',
    c.dim(row(account, description, debit, credit)),
    ...linesOf(draft).flatMap((l) => [
      row(String(l?.account_code ?? '??'), (l?.description ?? '').slice(0, 40), amountOf(l?.debit) ?? '', amountOf(l?.credit) ?? ''),
      // MNE-001-1025: the origin is part of what is approved (it is in the hash), so it is shown.
      ...(l?.currency != null || l?.foreign_amount != null || l?.exchange_rate != null
        ? [c.dim(`  ${''.padEnd(10)}  ${t('root.review.card.origin', {
            currency: String(l.currency ?? '?'), amount: String(l.foreign_amount ?? '?'), rate: String(l.exchange_rate ?? '?'),
          })}`)]
        : []),
    ]),
    c.dim(`  ${''.padEnd(54)}  ${sum('debit').padStart(11)}  ${sum('credit').padStart(11)}`),
  ].join('\n');
}

/** The status a person named, or a usage error that lists the ones there are. */
export function statusNamed(value: string): DraftRow['status'] {
  const status = STATUSES.find((s) => s === value.trim().toLowerCase());
  if (!status) throw usageError({ key: 'root.outbox.unknown_status', params: { status: printable(value), statuses: STATUSES.join(', ') } });
  return status;
}

/** Which statuses to list: those of --status, every one with --all, and the queue by default. */
function parseStatuses(values: string[] | undefined, all: boolean | undefined): ReadonlyArray<DraftRow['status']> {
  if (!values?.length) return all ? STATUSES : ['pending_review'];
  return values.map(statusNamed);
}

/** The draft of this entity, or «not found»: the same for another entity's id as for one that never existed. */
async function draftOf(ctx: AgentContext, id: string): Promise<DraftRow> {
  const draft = UUID.test(id) ? await getDraft(ctx, id) : null;
  if (!draft) throw notFound({ key: 'draft.not_found', params: { id: printable(id) } });
  return draft;
}

/** A draft a person may review here: pending, unchanged since `hash` was read, and not one the menu keeps. */
async function reviewable(ctx: AgentContext, id: string, hash?: string): Promise<DraftRow> {
  const draft = await draftOf(ctx, id);
  requirePending(draft, hash);
  if (onlyAPersonApproves(draft.ai_model)) {
    throw needsHuman({ key: 'draft.menu_only', params: { id: draft.id, producer: printable(draft.ai_model) } });
  }
  return draft;
}

const invalidDraft = (id: string, errors: string[]) =>
  validationFailed({ key: 'draft.approve.invalid', params: { id, errors: errors.map((e) => printable(e)).join('\n- ') } }, { id, errors });

/** A refusal of approveDraft, as this command says it. */
function refusalOf(err: unknown, id: string): unknown {
  if (err instanceof DraftValidationError) return invalidDraft(id, err.errors);
  const vendor = vendorToRegister(err);
  return vendor
    ? needsHuman({ key: 'draft.vendor_to_register', params: { id, name: printable(vendor.name), rfc: printable(vendor.rfc) } })
    : err;
}

/** Each id with the hash given for it, in the order they were typed. */
function pairs(ids: string[], hashes: string[]): Array<{ id: string; hash: string }> {
  if (ids.length === 0) throw usageError({ key: 'draft.approve.needs_ids' });
  const malformed = hashes.find((h) => !HASH.test(h.trim()));
  if (malformed !== undefined) throw usageError({ key: 'draft.approve.hash_malformed', params: { value: printable(malformed) } });
  if (hashes.length !== ids.length) {
    throw usageError({ key: 'draft.approve.hash_count', params: { ids: ids.length, hashes: hashes.length } });
  }
  return ids.map((id, i) => ({ id, hash: hashes[i].trim().toLowerCase() }));
}

export function registerDraftCommand(program: Command, deps: DraftCommandDeps): void {
  const note = (text: string): void => { process.stderr.write(deps.palette.dim(`${text}\n`)); };
  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      await deps.shutdown((await fn()) ?? ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };
  const entityOf = async (opts: CommonOpts): Promise<AgentContext> => {
    bootstrapTenant(opts.tenant);
    return (await resolveActiveEntity({ entity: opts.entity }, { home: deps.home })).ctx;
  };
  const writingEntityOf = async (opts: CommonOpts): Promise<AgentContext> => {
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  const family = describeCommand(program.command('draft').alias('borrador'), 'help.draft.description');

  // ---- draft list ----------------------------------------------------
  const list = describeCommand(family.command('list').alias('listar'), 'help.draft.list.description');
  withOutput(withSelection(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.draft.list.footer')}\n`);
  list.action((opts: ListOpts) => run(async () => {
    const statuses = parseStatuses(opts.status, opts.all);
    const ctx = await entityOf(opts);
    const drafts = statuses.length === 1
      ? await listDrafts(ctx, statuses[0])
      : (await listDrafts(ctx)).filter((d) => statuses.includes(d.status));
    const from = opts.offset ?? 0;
    const shown = drafts.slice(from, opts.all ? undefined : from + (opts.limit ?? DEFAULT_LIMIT));
    if (legible(opts)) note(t('ledger.period.active_entity', { entity: ctx.entityName }));
    render(shown.map((d) => printable(summary(d))), {
      ...opts, total: drafts.length, idField: 'id', numeric: ['lines', 'total', 'confidence'],
    });
  }));

  // ---- draft show ----------------------------------------------------
  const show = describeCommand(family.command('show').alias('ver'), 'help.draft.show.description');
  argumentByKey(show, '<id>', 'help.draft.argument.id');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.draft.show.footer')}\n`);
  show.action((id: string, opts: CommonOpts) => run(async () => {
    const draft = await draftOf(await entityOf(opts), id);
    if (!legible(opts)) {
      render([printable(detail(draft))], { ...opts, idField: 'id' });
      return;
    }
    const c = deps.palette;
    process.stdout.write(`\n${draftCard(draft, c)}\n\n${[
      `${c.dim(t('draft.show.status'))} ${draft.status}`,
      `${c.dim(t('draft.show.model'))} ${printable(draft.ai_model)}`,
      ...(draft.review_notes ? [`${c.dim(t('draft.show.notes'))} ${printable(draft.review_notes)}`] : []),
      `${c.dim(t('draft.show.hash'))} ${canonicalDraftHash(draft.payload, draft.origin)}`,
    ].join('\n')}\n`);
    if (draft.status === 'pending_review') {
      note(onlyAPersonApproves(draft.ai_model)
        ? t('draft.show.in_the_menu')
        : t('draft.show.approve_with', { id: draft.id, hash: canonicalDraftHash(draft.payload, draft.origin) }));
    }
  }));

  // ---- draft explain -------------------------------------------------
  const explain = describeCommand(family.command('explain').alias('explicar'), 'help.draft.explain.description');
  argumentByKey(explain, '<id>', 'help.draft.argument.id');
  withOutput(withContext(explain));
  declareRisk(explain, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  explain.addHelpText('after', () => `\n${t('help.draft.explain.footer')}\n`);
  explain.action((id: string, opts: CommonOpts) => run(async () => {
    const ctx = await entityOf(opts);
    printDraftExplanation(await explainDraft(ctx, await draftOf(ctx, id)), opts, deps.palette);
  }));

  // ---- draft approve -------------------------------------------------
  const approve = describeCommand(family.command('approve').alias('aprobar'), 'help.draft.approve.description');
  argumentByKey(approve, '[id...]', 'help.draft.argument.ids');
  withOutput(withContext(approve));
  optionByKey(approve, '--hash <hash>', 'help.draft.approve.option.hash', {
    parser: (value, previous) => [...((previous as string[] | undefined) ?? []), value],
  });
  optionByKey(approve, '--query <expression>', 'help.draft.approve.option.query');
  declareRisk(approve, {
    risk: 'irreversible',
    llave: { innecesaria: 'each approval is bound to the reviewed content (its hash), and the state of the draft refuses a repeat' },
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    writes:
      'journal_entries + journal_entry_lines POSTED, one entry per draft; ai_drafts.status; ' +
      'bills or invoices + pre_registrations when the draft comes from a CFDI',
  });
  approve.addHelpText('after', () => `\n${t('help.draft.approve.footer')}\n`);

  /** `--query`: the drafts it would approve, each with its hash. Never approves. */
  const listMatching = async (expression: string, opts: ApproveOpts): Promise<void> => {
    const matches = parseDraftQuery(expression);
    const found = (await listDrafts(await entityOf(opts), 'pending_review')).filter(matches);
    const here = found.filter((d) => !onlyAPersonApproves(d.ai_model));
    render(here.map((d) => printable({ ...summary(d), hash: canonicalDraftHash(d.payload, d.origin) })), {
      ...opts, idField: 'id', numeric: ['lines', 'total', 'confidence'],
    });
    const total = here.reduce((acc, d) => acc.plus(deriveDraftAmount(d.payload) ?? 0), new Decimal(0));
    note(t('draft.approve.query_total', { count: here.length, total: formatMoney(total.toFixed(2), { display: 'plain' }) }));
    if (found.length > here.length) note(t('draft.approve.query_menu_only', { count: found.length - here.length }));
  };

  approve.action((ids: string[], opts: ApproveOpts, cmd: Command) => run(async () => {
    const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
    if (opts.query !== undefined) {
      if (ids.length > 0 || opts.hash?.length || opts.yes) throw usageError({ key: 'draft.approve.query_only_lists' });
      return listMatching(opts.query, opts);
    }
    const seen = pairs(ids, opts.hash ?? []);
    if (!dryRun && !opts.yes) throw usageError({ key: 'draft.approve.needs_yes' });
    if (opts.idempotencyKey) note(t('draft.approve.key_unneeded'));
    const ctx = await writingEntityOf(opts);
    const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

    const drafts: Array<{ id: string; hash: string; total: string }> = [];
    for (const { id, hash } of seen) {
      const draft = await reviewable(ctx, id, hash);
      const { errors } = await validateDraftPayload(ctx.entityId, draft.payload, { linkedToCfdi: Boolean(draft.origin) });
      if (errors.length > 0) throw invalidDraft(draft.id, errors);
      drafts.push({ id: draft.id, hash, total: deriveDraftAmount(draft.payload) ?? '' });
    }
    if (dryRun) {
      render(drafts, { ...opts, idField: 'id', numeric: ['total'] });
      note(t('draft.approve.dry_run', { count: drafts.length }));
      return;
    }

    const posted: Row[] = [];
    let failure: { id: string; error: unknown } | undefined;
    for (const { id, hash, total } of drafts) {
      try {
        const { entryId, entryNumber } = await approveDraft(ctx, id, reviewer, undefined, hash);
        posted.push({ id, entry_number: entryNumber, entry_id: entryId, total });
      } catch (error) {
        failure = { id, error };
        break;
      }
    }
    if (posted.length > 0) {
      render(posted, { ...opts, idField: 'entry_number', numeric: ['total'] });
      note(t('draft.approve.done', { count: posted.length, email: reviewer.email }));
    }
    if (failure) {
      if (drafts.length > 1) note(t('draft.approve.stopped', { id: failure.id, posted: posted.length, count: drafts.length }));
      throw refusalOf(failure.error, failure.id);
    }
  }));

  // ---- draft reject --------------------------------------------------
  const reject = describeCommand(family.command('reject').alias('rechazar'), 'help.draft.reject.description');
  argumentByKey(reject, '<id...>', 'help.draft.argument.ids');
  withOutput(withContext(reject));
  optionByKey(reject, '--dry-run', 'cli.flag.dry_run');
  declareRisk(reject, {
    risk: 'escritura', agent: false, remote: 'server', fileOutputs: ['output'],
    writes: 'ai_drafts.status → rejected, with the reason and who rejected it',
  });
  reject.addHelpText('after', () => `\n${t('help.draft.reject.footer')}\n`);
  reject.action((ids: string[], opts: RejectOpts, cmd: Command) => run(async () => {
    const { dryRun, reason } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
    const why = reason?.trim() ?? '';
    if (!dryRun && !why) throw usageError({ key: 'cli.risk.undo_needs_reason', params: { command: 'reject' } });
    const ctx = await writingEntityOf(opts);
    const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
    const drafts: DraftRow[] = [];
    for (const id of ids) drafts.push(await reviewable(ctx, id));
    if (!dryRun) for (const draft of drafts) await rejectDraft(ctx, draft.id, reviewer, why);
    render(drafts.map((d) => ({ id: d.id, status: dryRun ? d.status : 'rejected', reason: printable(why) })), { ...opts, idField: 'id' });
    note(dryRun ? t('draft.reject.dry_run', { count: drafts.length }) : t('draft.reject.done', { count: drafts.length, email: reviewer.email }));
  }));
}
