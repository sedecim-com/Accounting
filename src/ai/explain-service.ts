import type { ActorType } from '../services/audit/audit-log.js';
import { query } from '../database/connection.js';
import { resolveJournalEntry } from '../services/accounting/journal-entry-service.js';
import type { JournalEntry } from '../types/index.js';
import { toCalendarDate } from '../utils/calendar-date.js';
import { onlyAPersonApproves } from './approval-policy.js';
import type { AgentContext } from './context.js';
import { canonicalDraftHash, getDraft, type DraftRow } from './draft-service.js';
import type { Consulted } from './tools/observer.js';

// ============================================================
// WHY AN ENTRY, OR A DRAFT, IS THERE (MNE-001-1262, #1366)
//
// Read from what is stored and nothing else: no model is asked, and what a
// model wrote is returned as its own text for the caller to fence.
//
// An entry reaches its draft by two roads, and needs both. One approved with
// no document behind it carries the draft in `source_type`/`source_id`. One
// that posted as a bill, an invoice or a pay run names that document there,
// and only `ai_drafts.journal_entry_id` leads back to the draft.
//
// Every query is scoped to the entity, so another entity's entry or draft
// answers as one that does not exist.
// ============================================================

/** Who did something to the entry, as the audit log holds it. `email` is null when that user is gone. */
export interface AuditedAct {
  user_id: string;
  email: string | null;
  at: string;
}

/**
 * How a draft was decided. The reviewer stored for one posted by threshold is
 * a person who never saw it, so it is told apart by its note, as `ai stats` does.
 */
export type ReviewedBy = ActorType;

export interface DraftReview {
  by: ReviewedBy;
  who: string;
  at: string | null;
  notes: string | null;
}

/**
 * What the agent's tools had returned when it proposed the draft, as the program
 * recorded it. Three empty lists: none of it in that turn. `not_kept`: a draft
 * older than the record. `engine`: no agent proposed it, so there is nothing to keep.
 */
export type ConsultedAnswer = ({ kept: true } & Consulted) | { kept: false; reason: 'not_kept' | 'engine' };

export interface DraftExplanation {
  id: string;
  status: DraftRow['status'];
  created_at: string;
  description: string | null;
  cfdi_uuid: string | null;
  issuer_rfc: string | null;
  issuer_name: string | null;
  /** `engine` when code of this repository computed the draft: then `model` names it, and no model wrote the text. */
  proposed_by: 'agent' | 'engine';
  model: string;
  confidence: string;
  reasoning: string;
  review: DraftReview | null;
  /** Whether what was approved differs from what was proposed; null when it was not approved, or what is stored cannot tell. */
  corrected: boolean | null;
  approved_hash: string | null;
  consulted: ConsultedAnswer;
}

/**
 * `draft`: approved from a draft. `hand`: a person typed it. `import`: it came
 * in an imported file. `reversal`: the mirror of another entry. `system`: an
 * engine posted it from the document or process that `source_type` names.
 */
export type EntryOrigin = 'draft' | 'hand' | 'import' | 'reversal' | 'system';

export interface EntryExplanation {
  entry_number: string;
  entry_id: string;
  entry_date: string;
  status: string;
  origin: EntryOrigin;
  source_type: string | null;
  source_id: string | null;
  reverses: string | null;
  reversed_by: string | null;
  created: AuditedAct | null;
  posted: AuditedAct | null;
  draft: DraftExplanation | null;
}

type Scope = Pick<AgentContext, 'tenantId' | 'entityId'>;

const iso = (at: Date | string): string => new Date(at).toISOString();

function reviewedBy(who: string, notes: string | null): ReviewedBy {
  if (notes?.startsWith('auto-post by threshold')) return 'threshold';
  if (who.startsWith('policy:')) return 'policy';
  return /^(system:|mnemosine\/|recon:)/.test(who) ? 'system' : 'person';
}

/**
 * Whether the approval carried a correction is a datum since migration 437.
 * Before it, it is read from the hashes: the stored proposal is never rewritten, so its hash is that of what was
 * approved unless a person corrected it, and then the note says so. A sale of
 * an asset may be linked to its CFDI after it posted, which adds the origin
 * to the hash: the one without it counts too. Anything else is not known.
 */
function wasCorrected(draft: DraftRow, approvedHash: string | null, datum: boolean | null): boolean | null {
  if (datum !== null) return datum;
  if (draft.status !== 'approved' || !approvedHash) return null;
  if ([draft.origin, null].some((origin) => canonicalDraftHash(draft.payload, origin) === approvedHash)) return false;
  return draft.review_notes?.startsWith('corrected by ') ? true : null;
}

async function describeDraft(ctx: Scope, draft: DraftRow): Promise<DraftExplanation> {
  const review = (await query<{ reviewed_at: Date | null; approved_content_hash: string | null; approved_with_correction: boolean | null; consulted: Consulted | null }>(
    `SELECT reviewed_at, approved_content_hash, approved_with_correction, consulted FROM ai_drafts WHERE id = $1 AND entity_id = $2 AND tenant_id = $3`,
    [draft.id, ctx.entityId, ctx.tenantId]
  )).rows[0];
  const hash = review?.approved_content_hash ?? null;
  const proposedBy = onlyAPersonApproves(draft.ai_model) ? 'engine' : 'agent';
  return {
    id: draft.id,
    status: draft.status,
    created_at: iso(draft.created_at),
    description: draft.payload.description ?? null,
    cfdi_uuid: draft.origin?.cfdi_uuid ?? null,
    issuer_rfc: draft.origin?.issuer_rfc ?? null,
    issuer_name: draft.origin?.issuer_name ?? null,
    proposed_by: proposedBy,
    model: draft.ai_model,
    confidence: String(draft.ai_confidence),
    reasoning: draft.ai_reasoning,
    review: draft.reviewed_by
      ? {
          by: reviewedBy(draft.reviewed_by, draft.review_notes),
          who: draft.reviewed_by,
          at: review?.reviewed_at ? iso(review.reviewed_at) : null,
          notes: draft.review_notes,
        }
      : null,
    corrected: wasCorrected(draft, hash, review?.approved_with_correction ?? null),
    approved_hash: hash,
    consulted: review?.consulted
      ? { kept: true, ...review.consulted }
      : { kept: false, reason: proposedBy === 'engine' ? 'engine' : 'not_kept' },
  };
}

/** The first `create` and the first `post` of an entry in the audit log; null for one it does not hold. */
async function auditedActs(ctx: Scope, entryId: string): Promise<{ created: AuditedAct | null; posted: AuditedAct | null }> {
  const { rows } = await query<{ action: 'create' | 'post'; at: Date; user_id: string; email: string | null }>(
    `SELECT DISTINCT ON (a.action) a.action, a.timestamp AS at, a.user_id, u.email
       FROM audit_log a
       JOIN journal_entries je ON je.id = a.entity_id AND je.entity_id = $2
       LEFT JOIN users u ON u.id = a.user_id AND u.tenant_id = a.tenant_id
      WHERE a.entity_type = 'journal_entries' AND a.entity_id = $1 AND a.tenant_id = $3
        AND a.action IN ('create', 'post')
      ORDER BY a.action, a.timestamp, a.id`,
    [entryId, ctx.entityId, ctx.tenantId]
  );
  const act = (action: 'create' | 'post'): AuditedAct | null => {
    const row = rows.find((r) => r.action === action);
    return row ? { user_id: row.user_id, email: row.email, at: iso(row.at) } : null;
  };
  return { created: act('create'), posted: act('post') };
}

/** The draft an entry was approved from, by either road; the one its source names wins. */
async function draftOfEntry(ctx: AgentContext, entry: JournalEntry): Promise<DraftRow | null> {
  const sourceDraft = entry.source_type === 'ai_draft' ? entry.source_id : null;
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM ai_drafts
      WHERE entity_id = $1 AND tenant_id = $2 AND (id = $3::uuid OR journal_entry_id = $4)
      ORDER BY COALESCE(id = $3::uuid, false) DESC, created_at, id
      LIMIT 1`,
    [ctx.entityId, ctx.tenantId, sourceDraft, entry.id]
  );
  return rows[0] ? getDraft(ctx, rows[0].id) : null;
}

function originOf(entry: JournalEntry, draft: DraftRow | null): EntryOrigin {
  if (draft) return 'draft';
  if (entry.is_reversal) return 'reversal';
  if (!entry.source_type) return 'hand';
  return entry.source_type === 'import_batch' ? 'import' : 'system';
}

async function describeEntry(ctx: Scope, entry: JournalEntry, draft: DraftRow | null): Promise<EntryExplanation> {
  const linked = (await query<{ id: string; entry_number: string }>(
    'SELECT id, entry_number FROM journal_entries WHERE id = ANY($1::uuid[]) AND entity_id = $2',
    [[entry.reverses_entry_id, entry.reversed_by_entry_id].filter(Boolean), ctx.entityId]
  )).rows;
  const numberOf = (id: string | null | undefined): string | null => linked.find((l) => l.id === id)?.entry_number ?? null;
  return {
    entry_number: entry.entry_number,
    entry_id: entry.id,
    entry_date: toCalendarDate(entry.entry_date),
    status: entry.status,
    origin: originOf(entry, draft),
    source_type: entry.source_type ?? null,
    source_id: entry.source_id ?? null,
    reverses: numberOf(entry.reverses_entry_id),
    reversed_by: numberOf(entry.reversed_by_entry_id),
    ...(await auditedActs(ctx, entry.id)),
    draft: draft ? await describeDraft(ctx, draft) : null,
  };
}

/** Why an entry is in the books, by its number or id. Throws NotFoundError as every scoped read does. */
export async function explainEntry(ctx: AgentContext, ref: string): Promise<EntryExplanation> {
  const entry = await resolveJournalEntry(ctx.entityId, ref);
  return describeEntry(ctx, entry, await draftOfEntry(ctx, entry));
}

/** The same of a draft already read in this entity, with the entry it became, if any. */
export async function explainDraft(
  ctx: AgentContext,
  draft: DraftRow
): Promise<DraftExplanation & { entry: Omit<EntryExplanation, 'draft'> | null }> {
  const said = await describeDraft(ctx, draft);
  if (!draft.journal_entry_id) return { ...said, entry: null };
  const { draft: _same, ...entry } = await describeEntry(ctx, await resolveJournalEntry(ctx.entityId, draft.journal_entry_id), draft);
  return { ...said, entry };
}
