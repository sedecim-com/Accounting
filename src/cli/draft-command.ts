import type { Command } from 'commander';
import { Decimal } from 'decimal.js';
import { bootstrapTenant, type AgentContext } from '../ai/context.js';
import {
  canonicalDraftHash,
  deriveDraftAmount,
  getDraft,
  listDrafts,
  type DraftLine,
  type DraftRow,
} from '../ai/draft-service.js';
import { formatMoney } from '../i18n/format.js';
import { t } from '../i18n/index.js';
import { assetOfDisposalDraft } from '../services/assets/asset-disposal-link.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  legible,
  notFound,
  printable,
  printableDeep,
  render,
  resolveActiveEntity,
  usageError,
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
// the queue and `show` one of them whole, with the hash of what an approval
// would post. `drafts` stays as it was, and `review` stays the menu.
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

const STATUSES: ReadonlyArray<DraftRow['status']> = ['pending_review', 'approved', 'rejected'];
const DEFAULT_LIMIT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An amount of a line as it will post (2 decimals); a malformed one, as it was written. */
function amountOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? new Decimal(value).toDecimalPlaces(2).toFixed(2) : JSON.stringify(value);
}

/** The lines of a payload a model wrote: a malformed one has none, and must not break the reading. */
const linesOf = (draft: DraftRow): DraftLine[] => (Array.isArray(draft.payload.lines) ? draft.payload.lines : []);

function summary(draft: DraftRow): Row {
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
 * one prints what it has.
 */
export function draftCard(stored: DraftRow, c: Palette): string {
  const draft = printableDeep(stored);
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
    `${field('reasoning')} ${c.dim(draft.ai_reasoning)}`,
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

/** Which statuses to list: those of --status, every one with --all, and the queue by default. */
function parseStatuses(values: string[] | undefined, all: boolean | undefined): ReadonlyArray<DraftRow['status']> {
  if (!values?.length) return all ? STATUSES : ['pending_review'];
  return values.map((value) => {
    const status = STATUSES.find((s) => s === value.trim().toLowerCase());
    if (!status) throw usageError({ key: 'root.outbox.unknown_status', params: { status: printable(value), statuses: STATUSES.join(', ') } });
    return status;
  });
}

/** The draft of this entity, or «not found»: the same for another entity's id as for one that never existed. */
async function draftOf(ctx: AgentContext, id: string): Promise<DraftRow> {
  const draft = UUID.test(id) ? await getDraft(ctx, id) : null;
  if (!draft) throw notFound({ key: 'draft.not_found', params: { id: printable(id) } });
  return draft;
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
    render(shown.map((d) => printableDeep(summary(d))), {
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
      render([printableDeep(detail(draft))], { ...opts, idField: 'id' });
      return;
    }
    const c = deps.palette;
    process.stdout.write(`\n${draftCard(draft, c)}\n\n${[
      `${c.dim(t('draft.show.status'))} ${draft.status}`,
      `${c.dim(t('draft.show.model'))} ${printable(draft.ai_model)}`,
      ...(draft.review_notes ? [`${c.dim(t('draft.show.notes'))} ${printable(draft.review_notes)}`] : []),
      `${c.dim(t('draft.show.hash'))} ${canonicalDraftHash(draft.payload, draft.origin)}`,
    ].join('\n')}\n`);
  }));
}
