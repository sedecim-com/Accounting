import type { AuditedAct, ConsultedAnswer, DraftExplanation, EntryExplanation } from '../ai/explain-service.js';
import { fenceText } from '../ai/untrusted.js';
import { t, type TranslationKey } from '../i18n/index.js';
import { printable } from '../utils/printable-text.js';
import { legible, render, type RenderOptions } from './kernel/index.js';
import type { Palette } from './palette.js';

// ============================================================
// WHAT `entry explain` AND `draft explain` PRINT (MNE-001-1262, #1366)
//
// One view for both, so an entry and its draft say the same thing. The words
// a model or a third party wrote (the reasoning, the description, the issuer's
// name, the notes, which quote the lines) come between the UNTRUSTED markers
// in every format, because the agent may run these leaves too; every other
// stored text passes through `printable`.
// ============================================================

type EntryPart = Omit<EntryExplanation, 'draft'>;

const fenced = (text: string | null): string | null => (text ? fenceText(text) : null);

function fencedDraft(d: DraftExplanation): DraftExplanation {
  return {
    ...printable(d),
    description: fenced(d.description),
    issuer_name: fenced(d.issuer_name),
    reasoning: fenceText(d.reasoning),
    review: d.review && { ...printable(d.review), notes: fenced(d.review.notes) },
  };
}

function act(stored: AuditedAct | null): string {
  return stored
    ? t('explain.by_at', { who: stored.email ?? t('explain.user_gone', { id: stored.user_id }), at: stored.at })
    : t('explain.not_in_log');
}

/** Prints label and value pairs, one per line; a value of null has no line. */
function section(c: Palette, title: string, rows: Array<[TranslationKey, string | null]>): string {
  const lines = rows.flatMap(([key, value]) => (value === null ? [] : [`    ${c.dim(t(key))} ${value}`.trimEnd()]));
  return `\n  ${c.bold(title)}\n${lines.join('\n')}\n`;
}

function entryText(e: EntryPart, c: Palette): string {
  const source = { type: e.source_type ?? '', id: e.source_id ?? '', number: e.reverses ?? '?' };
  return `\n${c.bold(e.entry_number)}  ${c.dim(`${e.entry_date} · ${e.status}`)}\n  ${t('explain.origin', { origin: e.origin, ...source })}\n`
    + (e.reversed_by ? `  ${c.yellow(t('ledger.entry.show.reversed_by', { number: e.reversed_by }))}\n` : '')
    + section(c, t('explain.log'), [['explain.created', act(e.created)], ['explain.posted', act(e.posted)]]);
}

/** Ids and key names, which the program recorded: nobody else's words, so no fence. */
function consultedRows(read: ConsultedAnswer): Array<[TranslationKey, string | null]> {
  if (!read.kept) return [['explain.draft.consulted', t('explain.draft.not_kept', { reason: read.reason })]];
  const { precedents, policy_keys: keys, policy_keys_listed: listed } = read;
  if (precedents.length + keys.length + listed.length === 0) return [['explain.draft.consulted', t('explain.draft.consulted_nothing')]];
  const names = (values: string[], of: 'precedents' | 'keys'): string => values.join(', ') || t('explain.draft.none', { of });
  return [
    ['explain.draft.precedents', names(precedents, 'precedents')],
    ['explain.draft.policy_keys', names(keys, 'keys')],
    ['explain.draft.policy_keys_listed', listed.length === 0 ? null : t('explain.draft.listed_count', { count: listed.length })],
  ];
}

function draftText(d: DraftExplanation, c: Palette): string {
  const { review } = d;
  return section(c, t('explain.draft', { by: d.proposed_by }), [
    ['explain.draft.id', `${d.id} (${d.status})`],
    ['explain.draft.cfdi', d.cfdi_uuid],
    ['explain.draft.issuer', d.issuer_name && `${d.issuer_name} ${d.issuer_rfc ?? ''}`.trim()],
    ['explain.draft.description', d.description],
    [d.proposed_by === 'agent' ? 'explain.draft.model' : 'explain.draft.engine', t('explain.draft.confidence', { model: d.model, confidence: d.confidence })],
    [d.proposed_by === 'agent' ? 'explain.draft.reasoning' : 'explain.draft.engine_reasoning', d.reasoning],
    ...consultedRows(d.consulted),
  ]) + section(c, t('explain.review'), review === null
    ? [['explain.review.nobody', '']]
    : [
        ['explain.review.outcome', t('explain.review.how', { status: d.status, by: review.by })],
        [review.by === 'person' ? 'explain.review.who' : 'explain.review.on_behalf', t('explain.by_at', { who: review.who, at: review.at ?? '?' })],
        ['explain.review.corrected', d.status === 'approved'
          ? t('explain.review.was_corrected', { corrected: d.corrected === null ? 'unknown' : String(d.corrected) })
          : null],
        ['explain.review.notes', review.notes],
        ['explain.review.hash', d.status === 'approved' ? d.approved_hash ?? t('explain.review.no_hash') : null],
      ]);
}

export function printEntryExplanation(e: EntryExplanation, opts: RenderOptions, c: Palette): void {
  const { draft, ...stored } = e;
  const entry = printable(stored);
  const said = draft && fencedDraft(draft);
  if (!legible(opts)) return render([{ ...entry, draft: said }], { ...opts, idField: 'entry_number' });
  process.stdout.write(`${entryText(entry, c)}${said ? draftText(said, c) : ''}\n`);
}

export function printDraftExplanation(d: DraftExplanation & { entry: EntryPart | null }, opts: RenderOptions, c: Palette): void {
  const { entry: stored, ...draft } = d;
  const entry = stored && printable(stored);
  const said = fencedDraft(draft);
  if (!legible(opts)) return render([{ ...said, entry }], { ...opts, idField: 'id' });
  process.stdout.write(`${draftText(said, c)}${entry ? entryText(entry, c) : ''}\n`);
}
